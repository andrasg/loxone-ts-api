import { mkdir } from 'node:fs/promises';

import type { AnsiLogger } from 'node-ansi-logger';
import { NodeStorageManager, type NodeStorage } from 'node-persist-manager';

import type { LoxoneTokenType } from '../LoxoneClient/LoxoneClientOptions.js';
import { normalizeMacAddress } from '../Network/AddressResolver.js';
import { describeError } from '../Utils/ErrorFormatter.js';

interface PersistedToken {
  token: string;
  // seconds since 2009-01-01 UTC, as returned by the Miniserver
  validUntil: string;
}

/**
 * Persists tokens on disk using node-persist-manager, keyed by Miniserver serial number, username and token type, so
 * every address of a Miniserver shares the token. Nothing is loaded or persisted until the serial number is known.
 * Storage failures are logged and never propagated, so persistence can't break authentication.
 */
class TokenStore {
  private storage: Promise<NodeStorage> | undefined;
  private key: string | undefined;

  constructor(
    private readonly log: AnsiLogger,
    private readonly path: string,
    private readonly username: string,
    private readonly tokenType: LoxoneTokenType,
  ) {}

  /**
   * Keys the token by the serial number of the Miniserver
   * @param {string} serialNr the serial number reported by the Miniserver
   */
  identify(serialNr: string): void {
    this.key = JSON.stringify({ serialNr: normalizeMacAddress(serialNr), username: this.username, tokenType: this.tokenType });
  }

  async load(): Promise<PersistedToken | undefined> {
    if (this.key === undefined) return undefined;
    try {
      const storage = await this.getStorage();
      const value = await storage.get<PersistedToken | undefined>(this.key);
      if (typeof value?.token !== 'string' || typeof value.validUntil !== 'string') {
        return undefined;
      }
      return value;
    } catch (error: unknown) {
      this.log.warn(`Could not load persisted token: ${describeError(error)}`);
      return undefined;
    }
  }

  async save(token: string, validUntil: string): Promise<void> {
    if (this.key === undefined) return;
    try {
      const storage = await this.getStorage();
      await storage.set<PersistedToken>(this.key, { token, validUntil });
      this.log.debug(`Persisted token to ${this.path}`);
    } catch (error: unknown) {
      this.log.warn(`Could not persist token: ${describeError(error)}`);
    }
  }

  async remove(): Promise<void> {
    if (this.key === undefined) return;
    try {
      const storage = await this.getStorage();
      await storage.remove(this.key);
    } catch (error: unknown) {
      this.log.warn(`Could not remove persisted token: ${describeError(error)}`);
    }
  }

  private async getStorage(): Promise<NodeStorage> {
    if (!this.storage) {
      const storage = (async (): Promise<NodeStorage> => {
        // tokens are credentials, keep the folder private to the current user
        await mkdir(this.path, { recursive: true, mode: 0o700 });
        return new NodeStorageManager({ dir: this.path }).createStorage('tokens');
      })();
      // allow a retry on the next call if initialization failed
      storage.catch(() => {
        if (this.storage === storage) this.storage = undefined;
      });
      this.storage = storage;
    }
    return await this.storage;
  }
}

export default TokenStore;
export type { PersistedToken };
