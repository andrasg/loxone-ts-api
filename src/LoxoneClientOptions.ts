import path from 'node:path';

import { LogLevel } from 'node-ansi-logger';

import type { LoxoneMfaCodeProvider } from './LoxoneMfaCodeProvider.js';
import { type NetworkAdapter, NodeNetworkAdapter } from './Services/NetworkAdapter.js';

/**
 * Type of token to request from the Miniserver.
 * - "web": short lived token (permission 2), intended for web interfaces
 * - "app": long lived token (permission 4), intended for apps
 */
type LoxoneTokenType = 'web' | 'app';

/**
 * Options for configuring the LoxoneClient
 */
class LoxoneClientOptions {
  /** Whether to enable automatic reconnection */
  public autoReconnectEnabled: boolean;
  /** Whether to enable keep-alive */
  public keepAliveEnabled: boolean;
  /** Whether to enable message logging */
  public messageLogEnabled: boolean;
  /** Whether to log all events even when using a UUID watch list */
  public logAllEvents: boolean;
  /** The logging level for the LoxoneClient */
  public logLevel: LogLevel;
  /** Whether to maintain the latest event for each state */
  public maintainLatestEvents: boolean;
  /** The UUID of the client, defaults to '11fecda8-c89a-48fb-8209-45ed851e81c7' */
  public clientUuid: string;
  /** The type of token to request, "web" (short lived) or "app" (long lived), defaults to "web" */
  public tokenType: LoxoneTokenType;
  /** Whether to persist the token on disk and reuse it across connections, defaults to false */
  public tokenPersistenceEnabled: boolean;
  /** Directory used for token persistence, defaults to '.loxone-ts-api' in the current working directory */
  public tokenPersistencePath: string;
  /**
   * Supplies the Multi-Factor Authentication login code sent by email, e.g. fileMfaCodeProvider(path) or consoleMfaCodeProvider().
   * When omitted, users requiring a login code can only authenticate with an existing token
   */
  public mfaCodeProvider: LoxoneMfaCodeProvider | undefined;
  /**
   * Whether to switch to the Miniserver's local address after connecting remotely, e.g. via Remote Connect, defaults
   * to false, which only uses the supplied address
   */
  public preferLocalConnection: boolean;
  /**
   * Network adapter all DNS lookups, http(s) requests and websocket connections go through, defaults to a
   * NodeNetworkAdapter using Node.js DNS, fetch and the ws package. Replaced in tests to simulate the network
   * @internal
   */
  public networkAdapter: NetworkAdapter;

  constructor(options: Partial<LoxoneClientOptions> = {}) {
    this.logLevel = options.logLevel ?? LogLevel.INFO;
    this.autoReconnectEnabled = options.autoReconnectEnabled ?? true;
    this.keepAliveEnabled = options.keepAliveEnabled ?? true;
    this.messageLogEnabled = options.messageLogEnabled ?? true;
    this.logAllEvents = options.logAllEvents ?? false;
    this.maintainLatestEvents = options.maintainLatestEvents ?? true;
    this.clientUuid = options.clientUuid ?? '11fecda8-c89a-48fb-8209-45ed851e81c7';
    this.tokenType = options.tokenType ?? 'web';
    if (this.tokenType !== 'web' && this.tokenType !== 'app') {
      throw new Error(`Invalid tokenType '${String(this.tokenType)}', expected 'web' or 'app'`);
    }
    this.tokenPersistenceEnabled = options.tokenPersistenceEnabled ?? false;
    this.tokenPersistencePath = options.tokenPersistencePath ?? path.join(process.cwd(), '.loxone-ts-api');
    this.mfaCodeProvider = options.mfaCodeProvider;
    this.preferLocalConnection = options.preferLocalConnection ?? false;
    this.networkAdapter = options.networkAdapter ?? new NodeNetworkAdapter();
  }
}

export { LoxoneClientOptions };
export type { LoxoneTokenType };
