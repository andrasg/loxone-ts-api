import type { AnsiLogger } from 'node-ansi-logger';

import { type Token, tokenExpiry } from './TokenCommands.js';
import type TokenStore from './TokenStore.js';

/** A cached token, its expiry is unknown for a token supplied to connect() until it is authenticated with */
export interface CachedToken {
  token: string;
  /** Seconds since 2009-01-01 UTC */
  validUntil: number | undefined;
}

/**
 * The token of the user, kept in memory and in the optional token store, so every connection attempt of the client
 * can reuse the token acquired by a previous one
 */
class TokenCache {
  private cachedToken: CachedToken | undefined;
  private supplied = false;

  constructor(
    private readonly log: AnsiLogger,
    private readonly store: TokenStore | undefined,
  ) {}

  /**
   * The cached token
   * @returns {CachedToken | undefined} the token, undefined if none was acquired or found yet
   */
  get current(): CachedToken | undefined {
    return this.cachedToken;
  }

  /**
   * Whether the cached token was supplied by the user, rather than acquired or renewed by the client
   * @returns {boolean} true if the cached token is the one passed to use()
   */
  get isSupplied(): boolean {
    return this.supplied;
  }

  /**
   * Keys the persisted token by the serial number of the Miniserver, see TokenStore.identify()
   * @param {string} serialNr the serial number reported by the Miniserver
   */
  identify(serialNr: string): void {
    this.store?.identify(serialNr);
  }

  /**
   * Finds a token that has not expired yet, in memory first, then in the token store. Expired tokens are discarded.
   * @returns {Promise<string | undefined>} the token, undefined if there is none
   */
  async find(): Promise<string | undefined> {
    if (this.cachedToken && (this.cachedToken.validUntil === undefined || !this.isExpired(this.cachedToken.validUntil))) return this.cachedToken.token;
    this.cachedToken = undefined;
    this.supplied = false;
    const persisted = await this.store?.load();
    if (!persisted) return undefined;
    if (this.isExpired(persisted.validUntil)) {
      this.log.info('Persisted token expired, acquiring a new one');
      await this.store?.remove();
      return undefined;
    }
    return persisted.token;
  }

  /**
   * Uses a token supplied by the user, its expiry is unknown until it is authenticated with
   * @param {string} token The token
   */
  use(token: string): void {
    this.cachedToken = { token, validUntil: undefined };
    this.supplied = true;
  }

  /**
   * Caches and persists a token
   * @param {Token} token The token
   * @param {boolean} [renewed] (optional) whether the token was renewed, which makes it the client's even if it was
   * supplied by the user
   * @param {boolean} [preserveSupplied] (optional) whether an explicit renewal preserves caller ownership
   */
  async save(token: Token, renewed = false, preserveSupplied = false): Promise<void> {
    if (!preserveSupplied) this.supplied &&= !renewed && this.cachedToken?.token === token.token;
    this.cachedToken = token;
    await this.store?.save(token.token, String(token.validUntil));
  }

  /**
   * Discards the cached and the persisted token, e.g. after it was rejected or killed
   */
  async discard(): Promise<void> {
    this.cachedToken = undefined;
    this.supplied = false;
    await this.store?.remove();
  }

  private isExpired(validUntil: string | number): boolean {
    return tokenExpiry(validUntil).getTime() <= Date.now();
  }
}

export default TokenCache;
