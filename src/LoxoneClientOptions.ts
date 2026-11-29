import path from "node:path";
import { LogLevel } from "node-ansi-logger";

/**
 * Type of token to request from the Miniserver.
 * - "web": short lived token (permission 2), intended for web interfaces
 * - "app": long lived token (permission 4), intended for apps
 */
type LoxoneTokenType = "web" | "app";

/**
 * Options for configuring the LoxoneClient
 * @param autoReconnectEnabled Whether to enable automatic reconnection
 * @param keepAliveEnabled Whether to enable keep-alive
 * @param messageLogEnabled Whether to enable message logging
 * @param logAllEvents Whether to log all events even when using a UUID watch list
 * @param logLevel The logging level for the LoxoneClient
 * @param maintainLatestEvents Whether to maintain the latest event for each state
 * @param clientUuid The UUID of the client, defaults to '11fecda8-c89a-48fb-8209-45ed851e81c7'
 * @param tokenType The type of token to request, "web" (short lived) or "app" (long lived), defaults to "web"
 * @param tokenPersistenceEnabled Whether to persist the token on disk and reuse it across connections, defaults to false
 * @param tokenPersistencePath Directory used for token persistence, defaults to '.loxone-ts-api' in the current working directory
 */
class LoxoneClientOptions {
  public autoReconnectEnabled: boolean;
  public keepAliveEnabled: boolean;
  public messageLogEnabled: boolean;
  public logAllEvents: boolean;
  public logLevel: LogLevel;
  public maintainLatestEvents: boolean;
  public clientUuid: string;
  public tokenType: LoxoneTokenType;
  public tokenPersistenceEnabled: boolean;
  public tokenPersistencePath: string;

  constructor(options: Partial<LoxoneClientOptions> = {}) {
    this.logLevel = options.logLevel ?? LogLevel.INFO;
    this.autoReconnectEnabled = options.autoReconnectEnabled ?? true;
    this.keepAliveEnabled = options.keepAliveEnabled ?? true;
    this.messageLogEnabled = options.messageLogEnabled ?? true;
    this.logAllEvents = options.logAllEvents ?? false;
    this.maintainLatestEvents = options.maintainLatestEvents ?? true;
    this.clientUuid = options.clientUuid ?? "11fecda8-c89a-48fb-8209-45ed851e81c7";
    this.tokenType = options.tokenType ?? "web";
    if (this.tokenType !== "web" && this.tokenType !== "app") {
      throw new Error(`Invalid tokenType '${String(this.tokenType)}', expected 'web' or 'app'`);
    }
    this.tokenPersistenceEnabled = options.tokenPersistenceEnabled ?? false;
    this.tokenPersistencePath =
      options.tokenPersistencePath ?? path.join(process.cwd(), ".loxone-ts-api");
  }
}

export { LoxoneClientOptions };
export type { LoxoneTokenType };
