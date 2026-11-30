import type { AnsiLogger } from 'node-ansi-logger';

import { LoginCodeRequestAborted } from '../Errors/LoginCodeRequestAborted.js';
import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import { isValidCode, type LoxoneMfaCodeProvider } from '../LoxoneMfaCodeProvider.js';
import { describeError } from '../Utils/ErrorFormatter.js';

// login codes are valid for 10 minutes, used when the Miniserver does not tell the expiry
const DEFAULT_LOGIN_CODE_VALIDITY_MS = 10 * 60 * 1000;

/** A login code entered for Multi-Factor Authentication, with the details of the code that was sent */
export interface LoginCode {
  otpCode: string;
  to?: string;
  length?: number;
  codeExpiresAt: Date;
}

// settles with the promise, or rejects as soon as the signal is aborted
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return Promise.race([promise, aborted]);
}

function numberOf(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

/**
 * Requests the Multi-Factor Authentication login codes from the mfaCodeProvider option, when the Miniserver asks for one
 */
class MfaLoginFlow {
  private readonly provider: LoxoneMfaCodeProvider | undefined;
  private readonly log: AnsiLogger;
  private readonly address: string;
  private readonly username: string;
  // aborts a pending login code request, e.g. on disconnect
  private pending: AbortController | undefined;

  constructor(provider: LoxoneMfaCodeProvider | undefined, log: AnsiLogger, address: string, username: string) {
    this.provider = provider;
    this.log = log;
    this.address = address;
    this.username = username;
  }

  /**
   * Requests the login code if the Miniserver waits for one. Rethrows the error otherwise, explaining how to supply
   * codes if no mfaCodeProvider is configured.
   * @param {unknown} error The error of the failed authentication
   * @param {LoginCode | undefined} previous The previously entered login code
   * @param {() => void} onWaiting Called before waiting for the code, e.g. to close the connection the Miniserver closes
   * @returns {Promise<LoginCode>} The login code with the details of its request
   * @throws {LoginCodeRequestAborted} If abort() was called while waiting for the code
   */
  async requestCode(error: unknown, previous: LoginCode | undefined, onWaiting: () => void): Promise<LoginCode> {
    const provider = this.provider;
    if (!(error instanceof LoxoneAuthError)) throw error;
    const hint = 'no mfaCodeProvider is configured to supply the login code, set one e.g. consoleMfaCodeProvider() or fileMfaCodeProvider(path)';
    if (!provider) throw error.kind === 'mfaRequired' ? new LoxoneAuthError(`${error.message}: ${hint}`, error.kind, error.response, { cause: error }) : error;

    // pass the error through if it is not about requesting a login code
    if (!error.awaitsLoginCode) throw error;

    onWaiting();

    const otp = error.otp ?? {};
    // a wrong code (463) only tells the attempts left, the code was sent to the same address with the same length
    const to = typeof otp.to === 'string' ? otp.to : previous?.to;
    const length = numberOf(otp.length) ?? previous?.length;
    const attemptsLeft = numberOf(otp.attemptsLeft);
    const expiresIn = numberOf(otp.expiresIn);
    // a wrong code (463) keeps the expiry of the code, the other responses refer to a newly sent code
    let codeExpiresAt = new Date(Date.now() + DEFAULT_LOGIN_CODE_VALIDITY_MS);
    if (expiresIn !== undefined) codeExpiresAt = new Date(Date.now() + expiresIn * 1000);
    else if (error.code === 463 && previous) codeExpiresAt = previous.codeExpiresAt;

    const recipient = to ?? "the user's email address";
    const reasons: Record<number, string> = {
      460: `a login code was ${otp.mail === 'alreadySent' ? 'already ' : ''}sent to ${recipient}`,
      463: `the login code was wrong, ${attemptsLeft ?? 'some'} attempts left`,
      464: `the login code expired, a new one was sent to ${recipient}`,
      465: 'the login code was replaced by a newer one, use the latest email',
    };
    this.log.info(`Multi-Factor Authentication: ${reasons[error.code ?? 460]}, waiting for the code until ${codeExpiresAt.toLocaleString()}`);

    const disconnect = new AbortController();
    const expiry = new AbortController();
    this.pending = disconnect;
    const expiryTimer = setTimeout(() => {
      expiry.abort(new Error('Login code expired'));
    }, codeExpiresAt.getTime() - Date.now());
    const signal = AbortSignal.any([disconnect.signal, expiry.signal]);
    try {
      const code: unknown = await untilAborted(
        provider({
          address: this.address,
          username: this.username,
          to,
          length,
          expiresAt: codeExpiresAt,
          attemptsLeft,
          error,
          signal,
          log: (message) => this.log.info(message),
        }),
        signal,
      );
      const otpCode = typeof code === 'string' ? code.trim() : '';
      if (!isValidCode(otpCode, length)) {
        throw new LoxoneAuthError(
          `Multi-Factor Authentication failed: the login code provider returned an invalid code, expected ${length ?? 'only'} digits`,
          'mfaRequired',
          error.response,
        );
      }
      return { otpCode, to, length, codeExpiresAt };
    } catch (providerError: unknown) {
      if (disconnect.signal.aborted) throw new LoginCodeRequestAborted();
      if (providerError instanceof LoxoneAuthError) throw providerError;
      const detail = expiry.signal.aborted
        ? `no login code was supplied until it expired at ${codeExpiresAt.toLocaleString()}`
        : `the login code provider failed: ${describeError(providerError)}`;
      throw new LoxoneAuthError(`Multi-Factor Authentication failed: ${detail}`, 'mfaRequired', error.response, { cause: providerError });
    } finally {
      clearTimeout(expiryTimer);
      this.pending = undefined;
    }
  }

  /**
   * Stops waiting for a pending login code
   * @param {string} reason The reason
   */
  abort(reason: string): void {
    this.pending?.abort(new Error(reason));
  }
}

export default MfaLoginFlow;
