import type { AnsiLogger } from 'node-ansi-logger';

import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import type { ResolvedLoxoneClientOptions } from '../LoxoneClient/LoxoneClientOptions.js';
import type WebSocketConnection from '../Services/WebSocketConnection.js';
import { describeError } from '../Utils/ErrorFormatter.js';
import { hash, hmacHash } from '../Utils/Hasher.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import type TokenStore from './TokenStore.js';

// token permissions as documented in "Communicating with the Miniserver" - List of permission bit-flags
const TOKEN_PERMISSIONS = { web: 2, app: 4 } as const;
// the documentation asks to allow at least 15 seconds for getjwt, as it may send a login code email
const GETJWT_TIMEOUT_MS = 30_000;

/** The user specific key, salt and hash algorithm returned by jdev/sys/getkey2 */
export interface UserKey {
  key: Buffer;
  salt: string;
  hashAlg: string;
}

class TokenHandler {
  token: string | undefined;
  private readonly getUserKey: () => Promise<UserKey>;
  username: string;
  connection: WebSocketConnection;
  // the Miniserver returns validUntil as a number, seconds since 2009-01-01 UTC
  validUntil: string | number | undefined;
  validUntilDateUTC: Date | undefined;
  password: string;
  // timer that will attempt to refresh the token before it expires
  private refreshTimer: NodeJS.Timeout | undefined;
  // buffer (ms) before actual expiry when we attempt to refresh
  private refreshBufferMs = 2 * 3600 * 1000; // 2 hours
  // retry/backoff settings when refresh fails
  private refreshRetryMs = 5 * 60 * 1000; // 5 minutes
  private refreshMaxRetries = 5;
  private refreshRetries = 0;
  // incremented by clearScheduledRefresh(), a refresh already running when it is called must not schedule a retry
  private refreshCancellations = 0;
  log: AnsiLogger;
  private options: ResolvedLoxoneClientOptions;
  private tokenStore: TokenStore | undefined;

  constructor(
    getUserKey: () => Promise<UserKey>,
    log: AnsiLogger,
    connection: WebSocketConnection,
    username: string,
    password: string,
    options: ResolvedLoxoneClientOptions,
    tokenStore?: TokenStore,
  ) {
    this.log = log;
    this.getUserKey = getUserKey;
    this.connection = connection;
    this.username = username;
    this.password = password;
    this.options = options;
    this.tokenStore = tokenStore;
  }

  async refreshToken(): Promise<void> {
    if (!this.token || !this.validUntilDateUTC) {
      throw new Error('No token to refresh');
    }

    const msUntilExpiry = this.validUntilDateUTC.getTime() - Date.now();

    if (msUntilExpiry < 0) {
      this.log.warn('Token cannot be refreshed any more as it expired. Trying to acquire a new one');
      await this.acquireToken();
      return;
    }

    // 1. Acquire new “key”, “salt” & “hashAlg” at once using “jdev/sys/getkey2/{user}”
    const userKey = await this.getUserKey();

    // 2. hash token
    const tokenHash = hmacHash(this.token, userKey.key);

    // 3. Request a JSON Web Token “jdev/sys/refreshjwt/{tokenHash}/{this.username}”
    const refreshTokenCommand = `jdev/sys/refreshjwt/${tokenHash}/${this.username}`;
    const refreshTokenResponse = await this.connection.sendEncryptedTextCommand(refreshTokenCommand);

    // 4. Store response
    if (refreshTokenResponse.code !== 200) {
      throw LoxoneAuthError.fromResponse('Refreshing token', refreshTokenResponse, 'token');
    }
    this.token = refreshTokenResponse.value.token;
    this.processTokenResponse(refreshTokenResponse);
    await this.persistToken();
  }

  /**
   * Acquires a new token with the password
   * @param {string} otpCode (optional) Multi-Factor Authentication login code, needs a new connection after the
   * Miniserver answered 460-465
   */
  async acquireToken(otpCode?: string): Promise<void> {
    // 1. Acquire the “key”, “salt” & “hashAlg” at once using “jdev/sys/getkey2/{user}”
    const userKey = await this.getUserKey();

    // 2. Hash the password including the user specific salt
    const pwdHashPayload = `${this.password}:${userKey.salt}`;
    const pwdHash = hash(pwdHashPayload, userKey.hashAlg).toUpperCase();

    // 3. Create the hmac hash that includes the user name
    const userHashPayload = `${this.username}:${pwdHash}`;
    const userHash = hmacHash(userHashPayload, userKey.key);

    // 4. Request a JSON Web Token “jdev/sys/getjwt/{hash}/{user}/{permission}/{uuid}/{info}”
    const permission = TOKEN_PERMISSIONS[this.options.tokenType];
    const uuid = this.options.clientUuid;
    const info = `loxone-ts-api-${this.username}`;
    // the login code is always hashed with SHA256, also if the password hash uses SHA1
    const otp = otpCode ? `?otp=${hmacHash(otpCode, userKey.key, 'sha256')}` : '';
    const jwtUrl = `jdev/sys/getjwt/${userHash}/${this.username}/${permission}/${uuid}/${info}${otp}`;
    const jwtResponse = await this.connection.sendEncryptedTextCommand(jwtUrl, GETJWT_TIMEOUT_MS);

    // 5. Store the response, it contains info on the lifespan, the permissions granted with that token and the JSON Web Token itself.
    if (jwtResponse.code !== 200) {
      throw LoxoneAuthError.fromResponse('Acquiring token', jwtResponse, 'password');
    }
    if (!jwtResponse.value) {
      throw new Error(`jwtResponse.value is undefined`);
    }

    this.log.info(`Acquired ${this.options.tokenType} token`);

    this.token = jwtResponse.value.token;
    this.processTokenResponse(jwtResponse);
    await this.persistToken();
  }

  async checkToken(token?: string): Promise<void> {
    const tokenTocheck = token ?? this.token;
    if (!tokenTocheck) return;

    const userKey = await this.getUserKey();
    const tokenHash = hmacHash(tokenTocheck, userKey.key);

    const checkTokenCommand = `jdev/sys/checktoken/${tokenHash}/${this.username}`;
    const checkTokenResponse = await this.connection.sendEncryptedTextCommand(checkTokenCommand);
    if (checkTokenResponse.code !== 200) {
      this.log.info(`Token is not valid: ${checkTokenResponse.code}`);
      return;
    }
    this.log.info(`Token is valid: ${checkTokenResponse.code}`);
  }

  async authenticateWithToken(token: string): Promise<void> {
    if (!token) return;

    const userKey = await this.getUserKey();
    const tokenHash = hmacHash(token, userKey.key);

    const authWithTokenCommand = `authwithtoken/${tokenHash}/${this.username}`;
    const authWithTokenResponse = await this.connection.sendEncryptedTextCommand(authWithTokenCommand);
    if (authWithTokenResponse.code !== 200) {
      throw LoxoneAuthError.fromResponse('Authenticating with token', authWithTokenResponse, 'token');
    }
    this.log.info(`Authenticated with existing token`);

    this.token = token;
    this.processTokenResponse(authWithTokenResponse);
    await this.persistToken();
  }

  /**
   * Authenticates with the persisted token, if token persistence is enabled and a usable token is stored.
   * Expired or rejected tokens are removed from the store.
   * @returns {Promise<boolean>} true when authenticated, false when a new token needs to be acquired
   */
  async authenticateWithPersistedToken(): Promise<boolean> {
    if (!this.tokenStore) return false;

    const persisted = await this.tokenStore.load();
    if (!persisted) return false;

    if (this.toDateUTC(persisted.validUntil).getTime() <= Date.now()) {
      this.log.info('Persisted token expired, acquiring a new one');
      await this.tokenStore.remove();
      return false;
    }

    try {
      await this.authenticateWithToken(persisted.token);
      return true;
    } catch (error: unknown) {
      await this.tokenStore.remove();
      // acquiring a new token with the password would fail the same way
      if (error instanceof LoxoneAuthError && error.kind === 'passwordChangeRequired') throw error;
      this.log.warn(`Could not authenticate with persisted token, acquiring a new one: ${describeError(error)}`);
      return false;
    }
  }

  async killToken(): Promise<void> {
    if (this.token) {
      const userKey = await this.getUserKey();

      const tokenHash = hmacHash(this.token, userKey.key);
      const killTokenCommand = `jdev/sys/killtoken/${tokenHash}/${this.username}`;
      try {
        await this.connection.sendEncryptedTextCommand(killTokenCommand);
        // loxone will disconnect the websocket
      } catch {
        /* ignore any exceptions */
      }
      this.clearScheduledRefresh();
      this.token = undefined;
      this.validUntil = undefined;
      this.validUntilDateUTC = undefined;
      await this.tokenStore?.remove();
      this.log.info(`Token killed`);
    }
  }

  private processTokenResponse(tokenResponse: TextMessage): void {
    this.validUntil = tokenResponse.value.validUntil;
    if (!this.validUntil) throw new Error('Token validUntil is missing');
    this.validUntilDateUTC = this.toDateUTC(this.validUntil);

    this.log.info(`Token valid until: ${this.validUntilDateUTC.toLocaleString()}`);

    // Schedule automatic refresh
    this.refreshRetries = 0;
    this.scheduleRefresh();
  }

  // validUntil is expressed in seconds since 2009-01-01 UTC
  private toDateUTC(validUntil: string | number): Date {
    const seconds = Number.parseInt(String(validUntil));
    const baseMs = Date.UTC(2009, 0, 1, 0, 0, 0);
    return new Date(baseMs + seconds * 1000);
  }

  private async persistToken(): Promise<void> {
    if (this.tokenStore && this.token && this.validUntil) {
      await this.tokenStore.save(this.token, String(this.validUntil));
    }
  }

  // Clear any pending refresh timer and cancel the retries of a refresh already running
  clearScheduledRefresh(): void {
    this.refreshCancellations++;
    this.clearRefreshTimer();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  // Schedule a refresh attempt some time before validUntilDate.
  // If the computed time is already past, attempt immediate refresh.
  private scheduleRefresh(): void {
    this.clearRefreshTimer();

    if (!this.token || !this.validUntilDateUTC) throw new Error('No token to schedule refresh for');

    const msUntilExpiry = this.validUntilDateUTC.getTime() - Date.now();
    const msUntilRefresh = msUntilExpiry - this.refreshBufferMs;

    const scheduleMs = msUntilRefresh > 0 ? msUntilRefresh : 0;

    // cap schedule to a reasonable maximum (1 week) to avoid overflow
    const maxMs = 7 * 24 * 60 * 60 * 1000;
    const finalMs = Math.min(scheduleMs, maxMs);

    const refreshDate = new Date(Date.now() + finalMs);

    this.log.info(`Scheduling token refresh at ${refreshDate.toLocaleString()}`);

    this.refreshTimer = setTimeout(() => {
      void this.runScheduledRefresh(msUntilExpiry);
    }, finalMs);
  }

  // Executes the scheduled refresh, retrying with backoff on failure.
  private async runScheduledRefresh(msUntilExpiry: number): Promise<void> {
    const cancellations = this.refreshCancellations;
    try {
      this.log.info(`Reached scheduled token refresh time`);
      if (msUntilExpiry < 0) {
        this.log.info('Token already expired, acquiring a new one');
        await this.acquireToken();
      } else {
        this.log.info('Attempting refresh of existing token');
        await this.refreshToken();
      }
    } catch (err) {
      if (cancellations !== this.refreshCancellations) {
        this.log.debug(`Token refresh failed after it was cancelled, not retrying: ${describeError(err)}`);
        return;
      }
      if (err instanceof LoxoneAuthError && !err.retryable) {
        this.log.error(`Token refresh failed, not retrying: ${err.message}`);
        return;
      }
      // on failure, retry with backoff until max retries
      this.refreshRetries = (this.refreshRetries || 0) + 1;
      this.log.error(`Token refresh failed (attempt ${this.refreshRetries}):`, err);
      if (this.refreshRetries <= this.refreshMaxRetries) {
        this.refreshTimer = setTimeout(() => this.scheduleRefresh(), this.refreshRetryMs * this.refreshRetries);
      } else {
        this.log.error('Max token refresh retries reached, giving up');
      }
    }
  }
}

export default TokenHandler;
