import type Auth from './Auth.js';
import type WebSocketConnection from './WebSocketConnection.js';

/**
 * A websocket connection together with the Auth authenticating it. Replaced as a whole, e.g. when switching from the
 * remote to the local address.
 */
class Session {
  readonly connection: WebSocketConnection;
  readonly auth: Auth;
  // the base URL the websocket was opened to
  url: URL | undefined;

  constructor(connection: WebSocketConnection, auth: Auth) {
    this.connection = connection;
    this.auth = auth;
  }

  /**
   * The token the session is authenticated with
   * @returns {string | undefined} the token, undefined until authenticated
   */
  get token(): string | undefined {
    return this.auth.tokenHandler.token;
  }

  /**
   * Opens the websocket
   * @param {URL} url Base URL of the Miniserver
   * @param {number} [handshakeTimeout] (optional) time in milliseconds the websocket has to open in
   */
  async connect(url: URL, handshakeTimeout?: number): Promise<void> {
    this.url = url;
    await this.connection.connect(url, handshakeTimeout);
  }

  /**
   * Authenticates the opened websocket
   * @param {string} [existingToken] (optional) token to authenticate with
   * @param {string} [otpCode] (optional) Multi-Factor Authentication login code
   */
  async authenticate(existingToken?: string, otpCode?: string): Promise<void> {
    if (!this.url) throw new Error('Session is not connected, cannot authenticate');
    await this.auth.authenticate(this.url, existingToken, otpCode);
  }

  /**
   * Stops the token refresh and closes the websocket without emitting any further events
   * @param {string} reason The reason pending commands are rejected with
   */
  dispose(reason: string): void {
    this.auth.tokenHandler.clearScheduledRefresh();
    this.connection.removeAllListeners();
    this.connection.close(reason);
  }
}

export type SessionFactory = () => Session;

export default Session;
