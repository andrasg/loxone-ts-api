import { EventEmitter } from 'node:events';

import type { AnsiLogger } from 'node-ansi-logger';

import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import type { StateResolver } from '../Events/LoxoneStateEvent.js';
import type { ResolvedLoxoneClientOptions } from '../LoxoneClient/LoxoneClientOptions.js';
import { resolveBaseUrl } from '../Network/AddressResolver.js';
import { describeError } from '../Utils/ErrorFormatter.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import { abortable } from './Backoff.js';
import KeyExchange from './KeyExchange.js';
import type MfaLoginFlow from './MfaLoginFlow.js';
import type { LoginCode } from './MfaLoginFlow.js';
import { fetchMiniserverInfo, type MiniserverInfo } from './MiniserverInfo.js';
import type TokenCache from './TokenCache.js';
import TokenCommands, { type Token, tokenExpiry } from './TokenCommands.js';
import TokenRefresher from './TokenRefresher.js';
import WebSocketTransport, { type MessageEvents } from './WebSocketTransport.js';

/** The progress of establishing a connection */
export type ConnectionPhase = 'connecting' | 'connected' | 'authenticating' | 'waitingForMfaCode' | 'authenticated';

export interface ConnectionEvents extends MessageEvents {
  /** Emitted while establishing the connection */
  phase: [phase: ConnectionPhase];
  /** Emitted once, when the connection is closed, also if establishing it failed */
  close: [reason: string];
  /** Emitted when a token supplied by the user would be refreshed, it is not refreshed automatically */
  tokenExpiring: [expiresAt: Date];
  /** Emitted when the current token expires */
  tokenExpired: [expiredAt: Date];
}

/** What a connection is established to: an address to resolve and check, or an already checked URL */
export type ConnectionTarget = { address: string } | { url: URL; info: MiniserverInfo };

export interface EstablishOptions {
  /** Cancels establishing the connection */
  signal: AbortSignal;
  /** Fails instead of logging in with the password, when there is no token or it is rejected */
  tokenOnly?: boolean;
  /** Time in milliseconds the websocket has to open in */
  handshakeTimeout?: number;
}

/** The dependencies shared by the connections of a client */
export interface ConnectionDependencies {
  log: AnsiLogger;
  options: ResolvedLoxoneClientOptions;
  username: string;
  password: string;
  tokens: TokenCache;
  mfa: MfaLoginFlow;
  resolveState?: StateResolver;
}

/**
 * An authenticated connection to the Miniserver, established once. Owns its websocket, key exchange and token
 * refresh, and cleans them up when it fails or closes. A new connection is needed to connect again.
 */
class Connection extends EventEmitter<ConnectionEvents> {
  private transport: WebSocketTransport | undefined;
  private refresher: TokenRefresher | undefined;
  private renewal: Promise<Token> | undefined;
  private started = false;
  private established = false;
  private _isClosed = false;
  private _url: URL | undefined;
  private _info: MiniserverInfo | undefined;
  private readonly closedResolvers = Promise.withResolvers<string>();
  private readonly log: AnsiLogger;

  constructor(private readonly deps: ConnectionDependencies) {
    super();
    this.log = deps.log;
  }

  /**
   * The base URL the connection was established to
   * @returns {URL | undefined} the URL, undefined until resolved
   */
  get url(): URL | undefined {
    return this._url;
  }

  /**
   * The details the Miniserver reported
   * @returns {MiniserverInfo | undefined} the details, undefined until fetched
   */
  get info(): MiniserverInfo | undefined {
    return this._info;
  }

  /**
   * Whether the Miniserver is a Gen.2, which does not need commands to be encrypted
   * @returns {boolean} true for a Gen.2
   */
  get isGen2(): boolean {
    return this._info?.isGen2 ?? false;
  }

  /**
   * Whether the connection was closed
   * @returns {boolean} true once closed
   */
  get isClosed(): boolean {
    return this._isClosed;
  }

  /**
   * Resolves with the reason when the connection is closed
   * @returns {Promise<string>} the reason
   */
  get closed(): Promise<string> {
    return this.closedResolvers.promise;
  }

  /**
   * Connects and authenticates. Authenticates with the token found in the token cache, otherwise with the password,
   * repeated on a new websocket with a login code if Multi-Factor Authentication requires one. The connection is closed
   * if it fails or the signal is aborted.
   * @param {ConnectionTarget} target The address or URL to connect to
   * @param {EstablishOptions} options The abort signal and authentication options
   */
  async establish(target: ConnectionTarget, options: EstablishOptions): Promise<void> {
    const { signal } = options;
    if (this.started || this._isClosed) throw new Error('A connection can only be established once');
    this.started = true;
    // closing rejects the pending commands, so authenticating stops right away
    const onAbort = (): void => this.close('Connecting aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      signal.throwIfAborted();
      this.emit('phase', 'connecting');
      if ('address' in target) {
        this._url = await abortable(resolveBaseUrl(target.address, this.deps.options.networkAdapter), signal);
        if (target.address !== this._url.origin) this.log.info(`Resolved address '${target.address}' to ${this._url.origin}`);
        this._info = await fetchMiniserverInfo(this._url, this.deps.options.networkAdapter, this.log, signal);
      } else {
        this._url = target.url;
        this._info = target.info;
      }
      await this.authenticate(this._url, this._info.serialNr, options);
      if (this._isClosed || this.transport?.isClosed !== false) throw new Error('The websocket was closed while authenticating');
      this.established = true;
      this.log.info('Authenticated');
      this.emit('phase', 'authenticated');
    } catch (error: unknown) {
      this.close(signal.aborted ? 'Connecting aborted' : `Connecting failed: ${describeError(error)}`);
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  // authenticates in rounds, each one on a new websocket, as the Miniserver closes it after a token is rejected or a
  // login code is requested
  private async authenticate(url: URL, serialNr: string, { signal, tokenOnly, handshakeTimeout }: EstablishOptions): Promise<void> {
    const { tokens, mfa, options } = this.deps;
    const keyExchange = new KeyExchange(this.log, options.networkAdapter, url);
    tokens.identify(serialNr);
    let token = await tokens.find();
    let loginCode: LoginCode | undefined;
    let purpose: string | undefined;
    for (;;) {
      const transport = await this.openTransport(url, signal, handshakeTimeout);
      if (purpose === undefined) {
        this.log.info('Connected');
        this.emit('phase', 'connected');
      } else {
        this.log.info(`Connected to ${purpose}`);
      }
      this.emit('phase', 'authenticating');
      try {
        await keyExchange.exchange(transport, signal);
        const commands = new TokenCommands(this.log, transport, this.deps.username);
        if (token && !loginCode) {
          if (await this.authenticateWithToken(commands, token, tokenOnly === true)) return;
          token = undefined;
          transport.close('Token rejected');
          purpose = 'acquire a new token';
          continue;
        }
        if (tokenOnly) throw new Error('No token to authenticate with');
        await this.saveToken(await commands.acquireToken(this.deps.password, options.tokenType, options.clientUuid, loginCode?.otpCode));
        return;
      } catch (error: unknown) {
        if (!(error instanceof LoxoneAuthError) || !error.awaitsLoginCode || signal.aborted) throw error;
        if (!mfa.hasProvider()) {
          const hint = 'no mfaCodeProvider is configured to supply the login code, set one e.g. consoleMfaCodeProvider() or fileMfaCodeProvider(path)';
          throw new LoxoneAuthError(`${error.message}: ${hint}`, error.kind, error.response, { cause: error });
        }
        transport.close('Multi-Factor Authentication login code required');
        purpose = 'send the login code';
        this.emit('phase', 'waitingForMfaCode');
        loginCode = await mfa.requestCode(error, loginCode, signal);
      }
    }
  }

  // returns false if the token was rejected and the password can be used instead
  private async authenticateWithToken(commands: TokenCommands, tokenString: string, tokenOnly: boolean): Promise<boolean> {
    try {
      const token = await commands.authenticateWithToken(tokenString);
      await this.saveToken(token);
      return true;
    } catch (error: unknown) {
      if (!(error instanceof LoxoneAuthError)) throw error;
      if (error.kind !== 'invalidCredentials' && error.kind !== 'passwordChangeRequired') throw error;
      // a local connection authenticates with the token of the remote one, which must not be discarded
      if (tokenOnly) throw error;
      await this.deps.tokens.discard();
      // acquiring a new token with the password would fail the same way
      if (error.kind === 'passwordChangeRequired') throw error;
      this.log.warn(`Could not authenticate with token, acquiring a new one: ${describeError(error)}`);
      return false;
    }
  }

  private async saveToken(token: Token, renewed = false): Promise<void> {
    // a connection closed meanwhile must not overwrite the token of the client
    if (!this._isClosed) await this.deps.tokens.save(token, renewed);
  }

  private async openTransport(url: URL, signal: AbortSignal, handshakeTimeout: number | undefined): Promise<WebSocketTransport> {
    if (this._isClosed) throw new Error('The connection was closed');
    signal.throwIfAborted();
    const { options, resolveState } = this.deps;
    this.transport?.close('Replaced by a new websocket');
    const transport = new WebSocketTransport(this.log, options.commandTimeout, options.messageLogEnabled, options.networkAdapter, resolveState);
    this.transport = transport;
    transport.on('close', (reason) => {
      if (this.established && this.transport === transport) this.close(reason);
    });
    transport.on('textMessage', (message) => this.emit('textMessage', message));
    transport.on('fileMessage', (message) => this.emit('fileMessage', message));
    transport.on('valueEvents', (events) => this.emit('valueEvents', events));
    transport.on('textEvents', (events) => this.emit('textEvents', events));
    transport.on('dayTimerEvents', (events) => this.emit('dayTimerEvents', events));
    transport.on('weatherEvents', (events) => this.emit('weatherEvents', events));
    await transport.open(url, { handshakeTimeout, signal });
    return transport;
  }

  /** Starts the keepalive and the token refresh, once the connection is used by the client */
  activate(): void {
    const transport = this.requireTransport();
    if (this.deps.options.keepAliveEnabled) transport.startKeepAlive();
    this.refresher ??= new TokenRefresher(
      this.log,
      () => {
        const validUntil = this.deps.tokens.current?.validUntil;
        return validUntil === undefined ? undefined : tokenExpiry(validUntil);
      },
      async () => {
        await this.renewToken();
      },
      {
        isSupplied: (): boolean => this.deps.tokens.isSupplied,
        expiring: (expiresAt): boolean => this.emit('tokenExpiring', expiresAt),
        expired: (expiredAt): boolean => this.emit('tokenExpired', expiredAt),
      },
    );
    this.refresher.start();
  }

  /**
   * Refreshes the token and reschedules the automatic refresh. An expired token can't be refreshed, connecting again
   * acquires a new one.
   * @returns {Promise<string>} the new token
   */
  async refreshToken(): Promise<string> {
    const newToken = await this.renewToken();
    this.refresher?.start();
    return newToken.token;
  }

  // the automatic and an explicit refresh share the renewal in progress, so the token is refreshed only once
  private async renewToken(): Promise<Token> {
    this.renewal ??= this.performRenewal().finally(() => {
      this.renewal = undefined;
    });
    return this.renewal;
  }

  private async performRenewal(): Promise<Token> {
    const currentToken = this.deps.tokens.current;
    if (!currentToken) throw new Error('No token to refresh');
    if (currentToken.validUntil !== undefined && tokenExpiry(currentToken.validUntil).getTime() <= Date.now()) {
      throw new Error('The token expired and cannot be refreshed, connect again to acquire a new one');
    }
    this.log.info('Attempting refresh of existing token');
    const newToken = await new TokenCommands(this.log, this.requireTransport(), this.deps.username).refreshToken(currentToken.token);
    // the token was killed meanwhile, the refreshed one must not replace it
    if (this.refresher?.isStopped) throw new Error('Token refresh stopped');
    await this.saveToken(newToken, true);
    return newToken;
  }

  /**
   * Checks and logs whether a token is valid
   * @param {string} [token] (optional) the token, defaults to the current one
   */
  async checkToken(token?: string): Promise<void> {
    const tokenToCheck = token ?? this.deps.tokens.current?.token;
    if (!tokenToCheck) return;
    await new TokenCommands(this.log, this.requireTransport(), this.deps.username).checkToken(tokenToCheck);
  }

  /**
   * Invalidates the current token, the Miniserver closes the connection afterwards
   */
  async killToken(): Promise<void> {
    const token = this.deps.tokens.current?.token;
    if (!token) return;
    this.refresher?.stop();
    await new TokenCommands(this.log, this.requireTransport(), this.deps.username).killToken(token);
  }

  async sendCommand<T extends FileMessage | TextMessage>(command: string, encrypt: boolean, timeoutMs: number): Promise<T> {
    return this.requireTransport().sendCommand<T>(command, encrypt, timeoutMs);
  }

  async sendUnencryptedTextCommand(command: string, timeoutMs?: number): Promise<TextMessage> {
    return this.requireTransport().sendUnencryptedTextCommand(command, timeoutMs);
  }

  async sendUnencryptedFileCommand(filename: string, timeoutMs?: number): Promise<FileMessage> {
    return this.requireTransport().sendUnencryptedFileCommand(filename, timeoutMs);
  }

  /**
   * Stops the token refresh and closes the websocket. Emits "close" the first time it is called.
   * @param {string} reason The reason, pending commands are rejected with
   */
  close(reason: string): void {
    if (this._isClosed) return;
    this._isClosed = true;
    this.refresher?.stop();
    this.transport?.close(reason);
    this.closedResolvers.resolve(reason);
    this.emit('close', reason);
  }

  private requireTransport(): WebSocketTransport {
    if (!this.transport || !this.established) throw new Error('The connection is not established');
    return this.transport;
  }
}

export default Connection;
