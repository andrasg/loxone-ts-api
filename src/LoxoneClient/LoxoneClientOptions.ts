import path from 'node:path';

import { type AnsiLogger, LogLevel } from 'node-ansi-logger';

import { type NetworkAdapter, NodeNetworkAdapter } from '../Network/NetworkAdapter.js';
import type { LoxoneMfaCodeProvider } from '../Services/LoxoneMfaCodeProvider.js';

/**
 * Type of token to request from the Miniserver.
 * - "web": short lived token (permission 2), intended for web interfaces
 * - "app": long lived token (permission 4), intended for apps
 */
type LoxoneTokenType = 'web' | 'app';

/** Name of a log level, accepted besides the LogLevel enum of node-ansi-logger */
type LogLevelName = 'none' | 'fatal' | 'error' | 'warn' | 'notice' | 'info' | 'debug';

const logLevels: Record<string, LogLevel> = {
  'none': LogLevel.NONE,
  '': LogLevel.NONE,
  'fatal': LogLevel.FATAL,
  'error': LogLevel.ERROR,
  'warn': LogLevel.WARN,
  'notice': LogLevel.NOTICE,
  'info': LogLevel.INFO,
  'debug': LogLevel.DEBUG,
};

/**
 * Converts a log level name or LogLevel to a LogLevel
 * @param {LogLevel | LogLevelName} level the log level or its name, case-insensitive
 * @returns {LogLevel} the log level
 * @throws {Error} when the level is not known
 */
function toLogLevel(level: LogLevel | LogLevelName): LogLevel {
  const logLevel = typeof level === 'string' ? logLevels[level.trim().toLowerCase()] : undefined;
  if (logLevel === undefined) throw new Error(`Invalid log level: ${level}`);
  return logLevel;
}

/**
 * Options for configuring the LoxoneClient, all of them are optional
 */
interface LoxoneClientOptions {
  /** Whether to enable automatic reconnection, defaults to true */
  autoReconnectEnabled?: boolean;
  /** Whether to enable keep-alive, defaults to true */
  keepAliveEnabled?: boolean;
  /** Whether to enable message logging, defaults to true */
  messageLogEnabled?: boolean;
  /** Whether to log all events even when using a UUID watch list, defaults to false */
  logAllEvents?: boolean;
  /** The logging level for the LoxoneClient, a LogLevel or its name, e.g. 'debug', defaults to 'info' */
  logLevel?: LogLevel | LogLevelName;
  /**
   * Logger to log to instead of creating one, e.g. to share it with the application. Its log level is only changed if
   * logLevel is set
   */
  logger?: AnsiLogger;
  /** Whether to maintain the latest event for each state, defaults to true */
  maintainLatestEvents?: boolean;
  /** The UUID of the client, defaults to '11fecda8-c89a-48fb-8209-45ed851e81c7' */
  clientUuid?: string;
  /** The type of token to request, "web" (short lived) or "app" (long lived), defaults to "web" */
  tokenType?: LoxoneTokenType;
  /** Whether to persist the token on disk and reuse it across connections, defaults to false */
  tokenPersistenceEnabled?: boolean;
  /** Directory used for token persistence, defaults to '.loxone-ts-api' in the current working directory */
  tokenPersistencePath?: string;
  /**
   * Supplies the Multi-Factor Authentication login code sent by email, e.g. fileMfaCodeProvider(path) or consoleMfaCodeProvider().
   * When omitted, users requiring a login code can only authenticate with an existing token
   */
  mfaCodeProvider?: LoxoneMfaCodeProvider;
  /**
   * Whether to switch to the Miniserver's local address after connecting remotely, e.g. via Remote Connect, defaults
   * to false, which only uses the supplied address
   */
  preferLocalConnection?: boolean;
  /** Time in milliseconds to wait for the response to a command, defaults to 15000 */
  commandTimeout?: number;
  /**
   * Network adapter all DNS lookups, http(s) requests and websocket connections go through, defaults to a
   * NodeNetworkAdapter using Node.js DNS, fetch and the ws package. Replaced in tests to simulate the network
   * @internal
   */
  networkAdapter?: NetworkAdapter;
}

/**
 * The client options with the defaults applied
 */
type ResolvedLoxoneClientOptions = Required<Omit<LoxoneClientOptions, 'logger' | 'logLevel' | 'mfaCodeProvider'>> &
  Pick<LoxoneClientOptions, 'mfaCodeProvider'> & {
    /** The logging level for the LoxoneClient */
    logLevel: LogLevel;
  };

/**
 * Applies the defaults to the client options and validates them
 * @param {LoxoneClientOptions} options the options supplied to the client
 * @returns {ResolvedLoxoneClientOptions} the options with the defaults applied
 */
function resolveOptions(options: LoxoneClientOptions = {}): ResolvedLoxoneClientOptions {
  const tokenType = options.tokenType ?? 'web';
  if (tokenType !== 'web' && tokenType !== 'app') {
    throw new Error(`Invalid tokenType '${String(tokenType)}', expected 'web' or 'app'`);
  }
  const commandTimeout = options.commandTimeout ?? 15000;
  if (!Number.isFinite(commandTimeout) || commandTimeout <= 0) {
    throw new Error(`Invalid commandTimeout '${String(commandTimeout)}', expected a positive number of milliseconds`);
  }
  return {
    logLevel: options.logLevel === undefined ? (options.logger?.logLevel ?? LogLevel.INFO) : toLogLevel(options.logLevel),
    autoReconnectEnabled: options.autoReconnectEnabled ?? true,
    keepAliveEnabled: options.keepAliveEnabled ?? true,
    messageLogEnabled: options.messageLogEnabled ?? true,
    logAllEvents: options.logAllEvents ?? false,
    maintainLatestEvents: options.maintainLatestEvents ?? true,
    clientUuid: options.clientUuid ?? '11fecda8-c89a-48fb-8209-45ed851e81c7',
    tokenType,
    tokenPersistenceEnabled: options.tokenPersistenceEnabled ?? false,
    tokenPersistencePath: options.tokenPersistencePath ?? path.join(process.cwd(), '.loxone-ts-api'),
    mfaCodeProvider: options.mfaCodeProvider,
    preferLocalConnection: options.preferLocalConnection ?? false,
    commandTimeout,
    networkAdapter: options.networkAdapter ?? new NodeNetworkAdapter(),
  };
}

export { resolveOptions, toLogLevel };
export type { LogLevelName, LoxoneClientOptions, LoxoneTokenType, ResolvedLoxoneClientOptions };
