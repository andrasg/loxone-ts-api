import type TextMessage from "./WebSocketMessages/TextMessage.js";

/**
 * Category of an authentication failure.
 * - "invalidCredentials": wrong username/password, or the token is invalid
 * - "passwordChangeRequired": the user has to set a new password first (since Config 17.3)
 * - "mfaRequired": the user requires a Multi-Factor Authentication login code (since Config 17.2)
 * - "passwordLoginRefused": password-only logins are refused, a token is needed (since Config 17.2)
 * - "failed": any other failure, e.g. the Miniserver is starting
 */
type LoxoneAuthErrorKind =
  | "invalidCredentials"
  | "passwordChangeRequired"
  | "mfaRequired"
  | "passwordLoginRefused"
  | "failed";

type LoxoneCredential = "password" | "token";

function otpOf(response: TextMessage | undefined): Record<string, unknown> | undefined {
  const otp: unknown = response?.value?.otp;
  return typeof otp === "object" && otp !== null
    ? Object.fromEntries(Object.entries(otp))
    : undefined;
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

const MFA_HINT =
  "supply login codes with the mfaCodeProvider option, or authenticate with an existing token";

// responses after which the Miniserver accepts a login code on a new connection
const CODE_REQUESTING_RESPONSES = new Set([460, 463, 464, 465]);

/**
 * Thrown and emitted (via the "authentication_failed" event) when the Miniserver rejects authentication.
 * Errors that are not retryable stop auto-reconnect, as retrying would not help and repeated failed logins may get the
 * user blocked.
 */
class LoxoneAuthError extends Error {
  /** Response code returned by the Miniserver */
  readonly code: number | undefined;
  /** Reason returned by the Miniserver, e.g. "pwdChangeRequired" */
  readonly reason: string | undefined;
  /** Multi-Factor Authentication details returned with codes 460-466, e.g. { mail: "sent", to: "a***@example.com" } */
  readonly otp: Record<string, unknown> | undefined;

  constructor(
    message: string,
    readonly kind: LoxoneAuthErrorKind,
    readonly response?: TextMessage,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LoxoneAuthError";
    this.code = response?.code;
    this.reason = response?.reason;
    this.otp = otpOf(response);
  }

  /**
   * Whether retrying the same authentication may succeed
   * @returns {boolean} true for transient failures
   */
  get retryable(): boolean {
    return this.kind === "failed";
  }

  /**
   * Whether the Miniserver waits for a Multi-Factor Authentication login code, i.e. a code was sent, or a wrong code
   * was entered and attempts are left
   * @returns {boolean} true if acquiring the token can be repeated with a login code
   */
  get awaitsLoginCode(): boolean {
    return (
      this.code !== undefined &&
      CODE_REQUESTING_RESPONSES.has(this.code) &&
      this.otp?.attemptsLeft !== 0
    );
  }

  static fromResponse(
    action: string,
    response: TextMessage,
    credential: LoxoneCredential,
  ): LoxoneAuthError {
    const { kind, detail } = LoxoneAuthError.describe(response, credential);
    const reason = response.reason ? `, reason ${response.reason}` : "";
    return new LoxoneAuthError(
      `${action} failed: ${detail} (code ${response.code}${reason})`,
      kind,
      response,
    );
  }

  private static describe(
    response: TextMessage,
    credential: LoxoneCredential,
  ): { kind: LoxoneAuthErrorKind; detail: string } {
    const otp = otpOf(response) ?? {};
    switch (response.code) {
      case 401:
        if (response.reason === "pwdChangeRequired") {
          return {
            kind: "passwordChangeRequired",
            detail: "the user has to set a new password first, e.g. in the Loxone App",
          };
        }
        return {
          kind: "invalidCredentials",
          detail:
            credential === "token"
              ? "the token is invalid or expired"
              : "wrong username or password",
        };
      case 460:
        return {
          kind: "mfaRequired",
          detail: `Multi-Factor Authentication required, a login code was ${otp.mail === "alreadySent" ? "already " : ""}sent to ${textOf(otp.to, "the user's email address")}, ${MFA_HINT}`,
        };
      case 461:
        return {
          kind: "mfaRequired",
          detail: `Multi-Factor Authentication required, but the login code email could not be sent (${textOf(otp.reason, "unknown reason")}), ${MFA_HINT}`,
        };
      case 462:
        return {
          kind: "mfaRequired",
          detail: `Multi-Factor Authentication required, but the user has no usable email address, ${MFA_HINT}`,
        };
      case 463:
      case 464:
      case 465:
        return {
          kind: "mfaRequired",
          detail: `Multi-Factor Authentication login code was not accepted, ${MFA_HINT}`,
        };
      case 466:
        return {
          kind: "mfaRequired",
          detail: `Multi-Factor Authentication login code entry is locked, retry after ${textOf(otp.retryAfter, "some")} seconds`,
        };
      case 467:
        return {
          kind: "passwordLoginRefused",
          detail: "password-only login refused, a token is needed",
        };
      case 478:
        return {
          kind: "invalidCredentials",
          detail: "the token was invalidated because Multi-Factor Authentication was enabled",
        };
      default:
        return { kind: "failed", detail: `unexpected response` };
    }
  }
}

export { LoxoneAuthError };
export type { LoxoneAuthErrorKind };
