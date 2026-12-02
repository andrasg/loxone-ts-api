import type { AnsiLogger } from 'node-ansi-logger';

import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import type { LoxoneTokenType } from '../LoxoneClient/LoxoneClientOptions.js';
import { hash, hmacHash } from '../Utils/Hasher.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import type WebSocketTransport from './WebSocketTransport.js';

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

/** A token with its expiry, as returned by the Miniserver */
export interface Token {
  token: string;
  /** Seconds since 2009-01-01 UTC */
  validUntil: number;
}

/**
 * Converts the validUntil of a token to a date
 * @param {string | number} validUntil Seconds since 2009-01-01 UTC
 * @returns {Date} the expiry date
 */
export function tokenExpiry(validUntil: string | number): Date {
  const seconds = Number.parseInt(String(validUntil));
  return new Date(Date.UTC(2009, 0, 1) + seconds * 1000);
}

/**
 * The token commands of a user, sent over an authenticated (key exchanged) websocket. Stateless.
 */
class TokenCommands {
  constructor(
    private readonly log: AnsiLogger,
    private readonly transport: WebSocketTransport,
    private readonly username: string,
  ) {}

  /**
   * Gets the user specific key, salt and hash algorithm, valid for one hash
   * @returns {Promise<UserKey>} the user key
   */
  async getUserKey(): Promise<UserKey> {
    const response = await this.transport.sendEncryptedTextCommand(`jdev/sys/getkey2/${this.username}`);
    if (response.code !== 200) throw new Error(`Failed to getkey2: ${response.code}`);
    if (!response.value) throw new Error('getkey2 response value is undefined');
    // the key is returned hex-encoded
    const { key, salt, hashAlg } = response.value;
    return { key: Buffer.from(String(key), 'hex'), salt: String(salt), hashAlg: String(hashAlg) };
  }

  /**
   * Acquires a new token with the password
   * @param {string} password The password of the user
   * @param {LoxoneTokenType} tokenType The type of the token
   * @param {string} clientUuid The uuid identifying the client
   * @param {string} [otpCode] (optional) Multi-Factor Authentication login code
   * @returns {Promise<Token>} the token
   */
  async acquireToken(password: string, tokenType: LoxoneTokenType, clientUuid: string, otpCode?: string): Promise<Token> {
    const userKey = await this.getUserKey();
    const pwdHash = hash(`${password}:${userKey.salt}`, userKey.hashAlg).toUpperCase();
    const userHash = hmacHash(`${this.username}:${pwdHash}`, userKey.key);
    const permission = TOKEN_PERMISSIONS[tokenType];
    const info = `loxone-ts-api-${this.username}`;
    // the login code is always hashed with SHA256, also if the password hash uses SHA1
    const otp = otpCode ? `?otp=${hmacHash(otpCode, userKey.key, 'sha256')}` : '';
    const command = `jdev/sys/getjwt/${userHash}/${this.username}/${permission}/${clientUuid}/${info}${otp}`;
    const response = await this.transport.sendEncryptedTextCommand(command, GETJWT_TIMEOUT_MS);
    if (response.code !== 200) throw LoxoneAuthError.fromResponse('Acquiring token', response, 'password');
    this.log.info(`Acquired ${tokenType} token`);
    return this.tokenOf(response, response.value?.token);
  }

  /**
   * Authenticates the websocket with a token
   * @param {string} token The token
   * @returns {Promise<Token>} the token with its expiry
   */
  async authenticateWithToken(token: string): Promise<Token> {
    const tokenHash = await this.getTokenHash(token);
    const response = await this.transport.sendEncryptedTextCommand(`authwithtoken/${tokenHash}/${this.username}`);
    if (response.code !== 200) throw LoxoneAuthError.fromResponse('Authenticating with token', response, 'token');
    this.log.info('Authenticated with existing token');
    return this.tokenOf(response, token);
  }

  /**
   * Refreshes a token, the refreshed token replaces it
   * @param {string} token The token
   * @returns {Promise<Token>} the refreshed token
   */
  async refreshToken(token: string): Promise<Token> {
    const tokenHash = await this.getTokenHash(token);
    const response = await this.transport.sendEncryptedTextCommand(`jdev/sys/refreshjwt/${tokenHash}/${this.username}`);
    if (response.code !== 200) throw LoxoneAuthError.fromResponse('Refreshing token', response, 'token');
    return this.tokenOf(response, response.value?.token);
  }

  /**
   * Checks and logs whether a token is valid
   * @param {string} token The token
   */
  async checkToken(token: string): Promise<void> {
    const tokenHash = await this.getTokenHash(token);
    const response = await this.transport.sendEncryptedTextCommand(`jdev/sys/checktoken/${tokenHash}/${this.username}`);
    if (response.code !== 200) {
      this.log.info(`Token is not valid: ${response.code}`);
      return;
    }
    this.log.info(`Token is valid: ${response.code}`);
  }

  /**
   * Invalidates a token. The Miniserver closes the websocket instead of answering.
   * @param {string} token The token
   */
  async killToken(token: string): Promise<void> {
    const tokenHash = await this.getTokenHash(token);
    try {
      await this.transport.sendEncryptedTextCommand(`jdev/sys/killtoken/${tokenHash}/${this.username}`);
    } catch {
      // the websocket is closed instead of an answer
    }
    this.log.info('Token killed');
  }

  private async getTokenHash(token: string): Promise<string> {
    const userKey = await this.getUserKey();
    return hmacHash(token, userKey.key);
  }

  private tokenOf(response: TextMessage, token: unknown): Token {
    const validUntil = Number.parseInt(String(response.value?.validUntil));
    if (typeof token !== 'string' || !token) throw new Error('Token is missing from the response');
    if (!Number.isFinite(validUntil)) throw new Error('Token validUntil is missing from the response');
    this.log.info(`Token valid until: ${tokenExpiry(validUntil).toLocaleString()}`);
    return { token, validUntil };
  }
}

export default TokenCommands;
