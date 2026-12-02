import { EventEmitter } from 'node:events';

import { AnsiLogger, type LogLevel, TimestampFormat } from 'node-ansi-logger';

import { LoxoneAbortError } from '../Errors/LoxoneAbortError.js';
import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import { LoxoneControlError } from '../Errors/LoxoneControlError.js';
import { LoxoneError } from '../Errors/LoxoneError.js';
import { UnsupportedFirmwareError } from '../Errors/UnsupportedFirmwareError.js';
import EventDispatcher from '../Events/EventDispatcher.js';
import type LoxoneClientEvents from '../LoxoneClient/LoxoneClientEvents.js';
import { type LogLevelName, type LoxoneClientOptions, type ResolvedLoxoneClientOptions, resolveOptions, toLogLevel } from '../LoxoneClient/LoxoneClientOptions.js';
import LoxoneClientState from '../LoxoneClient/LoxoneClientState.js';
import Backoff, { abortable, sleep } from '../Services/Backoff.js';
import ClientStateMachine from '../Services/ClientStateMachine.js';
import Connection, { type ConnectionDependencies, type ConnectionPhase } from '../Services/Connection.js';
import MfaLoginFlow from '../Services/MfaLoginFlow.js';
import TokenCache from '../Services/TokenCache.js';
import { tokenExpiry } from '../Services/TokenCommands.js';
import TokenStore from '../Services/TokenStore.js';
import type Control from '../Structure/Control.js';
import ControlCommand from '../Structure/ControlCommand.js';
import LoxoneStructure, { type ControlDescription, type LoxoneFindResult } from '../Structure/LoxoneStructure.js';
import type Room from '../Structure/Room.js';
import type State from '../Structure/State.js';
import type { StructureFile } from '../Structure/StructureFile.js';
import UUID from '../Structure/UUID.js';
import { describeError } from '../Utils/ErrorFormatter.js';
import { buildLocalUrl, isLocalUrl } from '../Utils/LocalAddress.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';

// time the local connection has to open in, before staying on the remote one
const LOCAL_CONNECT_TIMEOUT_MS = 5000;

const S = LoxoneClientState;

/** Options of LoxoneClient.connect() */
export interface ConnectOptions {
  /**
   * A previously issued token to authenticate with, instead of the cached or persisted one. Its lifetime is managed by
   * the caller: it is not refreshed automatically and tokenExpiring is emitted before expiry, while tokenExpired is
   * emitted for all tokens. Explicit refreshToken() preserves caller ownership, and disconnect() does not kill the
   * supplied token by default.
   */
  token?: string;
  /** Cancels connecting, until the client is ready */
  signal?: AbortSignal;
}

/** Options of LoxoneClient.disconnect() */
export interface DisconnectOptions {
  /**
   * Whether to kill (invalidate) the token and remove it from the token store, defaults to false when token
   * persistence is enabled or the token in use was supplied to connect(), and true otherwise
   */
  killToken?: boolean;
}

type EventArgs = { [K in keyof LoxoneClientEvents]: Parameters<LoxoneClientEvents[K]> };

type LoopPhase = 'connecting' | 'reconnecting' | 'connected';

// the connection loop started by connect(), until it fails, is cancelled or the connection drops without auto-reconnect
interface ConnectLoop {
  // cancels the loop
  controller: AbortController;
  // settled when the client gets ready, or connecting fails or is cancelled
  ready: PromiseWithResolvers<void>;
  // settled when the loop ends
  done: Promise<void>;
}

function createWaiter(): PromiseWithResolvers<void> {
  const waiter: PromiseWithResolvers<void> = Promise.withResolvers();
  // the waiter may have no listener, e.g. when reconnecting after the connection dropped
  waiter.promise.catch(() => {
    /* handled by connect() */
  });
  return waiter;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof UnsupportedFirmwareError) return false;
  if (error instanceof LoxoneAuthError) return error.retryable;
  return true;
}

const PHASE_STATES: Record<ConnectionPhase, LoxoneClientState> = {
  connecting: S.connecting,
  connected: S.connected,
  authenticating: S.authenticating,
  waitingForMfaCode: S.waitingForMfaCode,
  authenticated: S.authenticated,
};

class LoxoneClient extends EventEmitter<EventArgs> {
  private readonly address: string;
  private readonly log: AnsiLogger;
  private readonly stateMachine: ClientStateMachine;
  private readonly structure = new LoxoneStructure();
  private readonly events: EventDispatcher;
  private readonly username: string;
  private readonly password: string;
  private readonly tokenCache: TokenCache;
  private readonly mfa: MfaLoginFlow;
  // the connection commands are sent over, once authenticated
  private connection: Connection | undefined;
  private baseUrl: URL | undefined;
  private loop: ConnectLoop | undefined;
  private enableUpdatesRequested = false;
  private disconnecting: Promise<void> | undefined;

  /** The structure file (LoxAPP3.json), set by getStructureFile() or assigned to parse a cached copy */
  public structureFile: StructureFile | undefined = undefined;
  public readonly options: ResolvedLoxoneClientOptions;

  /**
   * Gets the current state of the Loxone client
   * @returns {LoxoneClientState} The current state of the Loxone client
   */
  public get state(): LoxoneClientState {
    return this.stateMachine.current;
  }
  /**
   * The token in use, e.g. to persist it elsewhere
   * @returns {string | undefined} the token, undefined if the client did not acquire one
   */
  public get token(): string | undefined {
    return this.tokenCache.current?.token;
  }
  /**
   * The time the token in use expires at
   * @returns {Date | undefined} the expiry, undefined if the client did not acquire a token
   */
  public get tokenValidUntil(): Date | undefined {
    const validUntil = this.tokenCache.current?.validUntil;
    return validUntil === undefined ? undefined : tokenExpiry(validUntil);
  }
  // Gen.2 Miniservers support https, commands do not need to be encrypted
  private get isGen2(): boolean {
    return this.connection?.isGen2 ?? false;
  }
  /**
   * A mapping of control UUIDs to Controls, filled by parseStructureFile()
   * @returns {Map<string, Control>} the controls
   */
  public get controls(): Map<string, Control> {
    return this.structure.controls;
  }
  /**
   * A mapping of state UUIDs to States, filled by parseStructureFile()
   * @returns {Map<string, State>} the states
   */
  public get states(): Map<string, State> {
    return this.structure.states;
  }
  /**
   * A mapping of room UUIDs to Rooms, filled by parseStructureFile()
   * @returns {Map<string, Room>} the rooms
   */
  public get rooms(): Map<string, Room> {
    return this.structure.rooms;
  }

  /**
   * A wrapper class for communicating with and controlling a Loxone Miniserver
   * @param {string} address Miniserver serial number (MAC address), IP address, hostname or base URL.
   * A serial number is resolved via Remote Connect, everything else without a scheme defaults to "http://".
   * @param {string} username Username to be used
   * @param {string} password Password for the user
   * @param {LoxoneClientOptions} clientOptions (optional) client options for configuring the Loxone client
   */
  constructor(address: string, username: string, password: string, clientOptions: LoxoneClientOptions = {}) {
    super();
    const options = resolveOptions(clientOptions);
    this.log =
      clientOptions.logger ??
      new AnsiLogger({
        logName: LoxoneClient.name,
        logTimestampFormat: TimestampFormat.TIME_MILLIS,
        logLevel: options.logLevel,
      });
    if (clientOptions.logger && clientOptions.logLevel !== undefined) this.log.logLevel = options.logLevel;
    this.stateMachine = new ClientStateMachine(this.log, (_from, to) => this.onTransition(to));
    this.address = address;
    this.options = options;
    this.events = new EventDispatcher(this.structure, this.log, options);
    const tokenStore = options.tokenPersistenceEnabled ? new TokenStore(this.log, options.tokenPersistencePath, username, options.tokenType) : undefined;
    this.tokenCache = new TokenCache(this.log, tokenStore);
    this.username = username;
    this.password = password;
    this.mfa = new MfaLoginFlow(options.mfaCodeProvider, this.log, address, username);
  }

  /**
   * Connects and authenticates, resolving once the client is ready. Failures that may be transient, e.g. the
   * Miniserver being unreachable, are retried with an increasing delay when auto-reconnect is enabled, also after the
   * connection drops later on. Calling it while connecting returns the same pending result.
   * @param {ConnectOptions} [options] (optional) token to authenticate with and signal cancelling connecting. Without a
   * token, the token acquired by a previous connection or the persisted one is used if still valid, otherwise a new one
   * is acquired with the password.
   * @throws {LoxoneAuthError} If the Miniserver rejects authentication and retrying would fail, e.g. wrong credentials
   * @throws {UnsupportedFirmwareError} If the Miniserver firmware is older than 11.2
   * @throws {LoxoneAbortError} If connecting is cancelled by the signal or disconnect()
   * @throws {Error} If connecting fails while auto-reconnect is disabled
   * @returns {Promise<void>} resolves once the client is ready
   */
  async connect(options: ConnectOptions = {}): Promise<void> {
    const { token, signal } = options;
    if (this.stateMachine.is(S.ready)) return;
    if (this.disconnecting) await this.disconnecting;
    const loop = this.loop ?? this.startLoop(token);
    const ready = loop.ready.promise;
    if (!signal) return ready;
    // the signal only cancels this loop while it is connecting
    const onAbort = (): void => {
      if (this.loop === loop && !this.stateMachine.is(S.ready)) loop.controller.abort(signal.reason);
    };
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await ready;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private startLoop(token: string | undefined): ConnectLoop {
    if (token) this.tokenCache.use(token);
    this.stateMachine.transition(S.connecting);
    const loop: ConnectLoop = { controller: new AbortController(), ready: createWaiter(), done: Promise.resolve() };
    this.loop = loop;
    loop.done = this.supervise(loop);
    return loop;
  }

  /**
   * Connects, waits for the connection to drop and reconnects, iteratively, until it fails, the connection drops
   * without auto-reconnect, or the signal is aborted
   * @param {ConnectLoop} loop The loop, cancelled by its controller
   */
  private async supervise(loop: ConnectLoop): Promise<void> {
    const { signal } = loop.controller;
    const backoff = new Backoff();
    // what cancelling the loop interrupts
    let phase: LoopPhase = 'connecting';
    try {
      while (!signal.aborted) {
        let connection: Connection;
        try {
          phase = 'connecting';
          connection = await this.attemptConnection(loop);
        } catch (error: unknown) {
          if (signal.aborted) break;
          this.log.error(`Could not connect: ${describeError(error)}`, error);
          if (error instanceof LoxoneAuthError) this.emit('authenticationFailed', error);
          if (!isRetryable(error) || !this.options.autoReconnectEnabled) {
            if (!isRetryable(error)) this.log.error('Not reconnecting automatically, as retrying would fail the same way');
            this.stateMachine.transition(S.error);
            loop.ready.reject(error);
            return;
          }
          this.stateMachine.transition(S.reconnecting);
          phase = 'reconnecting';
          await this.waitBeforeReconnecting(backoff, signal);
          continue;
        }
        backoff.reset();
        phase = 'connected';
        await abortable(connection.closed, signal).catch(() => {
          /* aborted */
        });
        if (signal.aborted) break;
        if (!this.options.autoReconnectEnabled) {
          this.stateMachine.transition(S.disconnected);
          return;
        }
        this.stateMachine.transition(S.reconnecting);
        phase = 'reconnecting';
        await this.waitBeforeReconnecting(backoff, signal);
      }
      this.cancelled(loop, phase);
    } catch (error: unknown) {
      // a bug, e.g. an illegal state transition, must not leave connect() pending
      this.log.error(`Connection loop failed: ${describeError(error)}`, error);
      this.connection?.close('Connection loop failed');
      if (this.stateMachine.canTransition(S.error)) this.stateMachine.transition(S.error);
      loop.ready.reject(error);
    } finally {
      if (this.loop === loop) this.loop = undefined;
    }
  }

  // cleans up after the loop was cancelled, by disconnect() or the signal of connect()
  private cancelled(loop: ConnectLoop, phase: LoopPhase): void {
    const reason: unknown = loop.controller.signal.reason;
    // closing the connection logs the disconnect
    if (phase === 'connecting') this.log.info(`Connecting cancelled: ${describeError(reason)}`);
    if (phase === 'reconnecting') this.log.info(`Reconnecting cancelled: ${describeError(reason)}`);
    // disconnect() cleans up itself, e.g. killing the token first
    if (!this.stateMachine.is(S.disconnecting)) {
      this.connection?.close('Connecting aborted');
      this.stateMachine.transition(S.disconnected);
    }
    loop.ready.reject(new LoxoneAbortError(`Connecting was cancelled: ${describeError(reason)}`, { cause: reason }));
  }

  private async waitBeforeReconnecting(backoff: Backoff, signal: AbortSignal): Promise<void> {
    const delay = backoff.next();
    this.log.info(`Waiting ${delay / 1000} seconds before reconnecting`);
    try {
      await sleep(delay, signal);
    } catch {
      // aborted, the loop ends
    }
  }

  // the dependencies outlive the connection, e.g. the token is reused by the next one
  private createConnection(): Connection {
    const deps: ConnectionDependencies = {
      log: this.log,
      options: this.options,
      username: this.username,
      password: this.password,
      tokens: this.tokenCache,
      mfa: this.mfa,
      resolveState: (uuid): State | undefined => this.structure.states.get(uuid),
    };
    return new Connection(deps);
  }

  /**
   * Establishes a connection, switches to the local address if preferred, and gets the client ready
   * @param {ConnectLoop} loop The loop the attempt belongs to, cancelled by its controller
   * @returns {Promise<Connection>} the connection commands are sent over, once ready
   */
  private async attemptConnection(loop: ConnectLoop): Promise<Connection> {
    const { signal } = loop.controller;
    const connection = this.createConnection();
    const onPhase = (phase: ConnectionPhase): void => {
      // a retry stays reconnecting until connected
      if (phase !== 'connecting') this.stateMachine.transition(PHASE_STATES[phase]);
    };
    connection.on('phase', onPhase);
    try {
      // try establishing the connection
      await connection.establish({ address: this.address }, { signal });
    } finally {
      connection.off('phase', onPhase);
    }

    // connection successfully established, set it as the current one
    this.switchToConnection(connection);

    // upgrade to local connection if preferred
    if (this.options.preferLocalConnection) await this.upgradeToLocal(connection, signal);
    signal.throwIfAborted();
    if (!this.connection) throw new Error('Not connected');
    const current = this.requireConnection();
    current.activate();
    this.stateMachine.transition(S.ready);
    this.log.info('LoxoneClient is ready to receive commands');
    loop.ready.resolve();
    if (this.enableUpdatesRequested) {
      this.log.info('Re-enabling binary updates after reconnect');
      // logged by enableUpdates(), closing the connection makes the loop reconnect and try again
      await this.enableUpdates().catch(() => {
        current.close('Could not re-enable updates');
      });
    }
    return current;
  }

  /**
   * Makes a connection the one commands are sent over and events are received from
   * @param {Connection} connection The established connection
   */
  private switchToConnection(connection: Connection): void {
    this.connection = connection;
    this.baseUrl = connection.url;
    const isCurrent = (): boolean => this.connection === connection;
    connection.on('close', (reason) => {
      // a replaced connection is closed silently
      if (!isCurrent()) return;
      this.log.warn(`Disconnected: ${reason}`);
      this.emit('disconnected', reason);
    });
    connection.on('textMessage', (message) => isCurrent() && this.emit('textMessage', message));
    connection.on('fileMessage', (message) => isCurrent() && this.emit('fileMessage', message));
    connection.on('valueEvents', (events) => isCurrent() && this.events.dispatch(events, (event) => this.emit('valueEvent', event)));
    connection.on('textEvents', (events) => isCurrent() && this.events.dispatch(events, (event) => this.emit('textEvent', event)));
    connection.on('dayTimerEvents', (events) => isCurrent() && this.events.dispatch(events, (event) => this.emit('dayTimerEvent', event)));
    connection.on('weatherEvents', (events) => isCurrent() && this.events.dispatch(events, (event) => this.emit('weatherEvent', event)));
    connection.on('tokenExpiring', (expiresAt) => isCurrent() && this.emit('tokenExpiring', expiresAt));
    connection.on('tokenExpired', (expiredAt) => isCurrent() && this.emit('tokenExpired', expiredAt));
  }

  private requireConnection(): Connection {
    if (!this.connection) throw new Error('Not connected');
    return this.connection;
  }

  /**
   * Replaces a remote connection with one to the local address in the structure file's msInfo.localUrl, authenticated
   * with the token of the remote one. Stays on the remote connection if the local one cannot be established.
   * The connection is local when the Miniserver reports the client in its subnet (local in jdev/cfg/apiKey), as
   * "local": false is also reported for private addresses reached from another subnet. Otherwise it is remote when the
   * base URL does not point to a private IP address.
   * @param {Connection} existingConnection The established connection
   * @param {AbortSignal} signal Cancels connecting
   */
  private async upgradeToLocal(existingConnection: Connection, signal: AbortSignal): Promise<void> {
    const remoteUrl = existingConnection.url;
    const info = existingConnection.info;
    if (!remoteUrl || !info) return;
    this.log.info('Discovering if local connection is available');
    if (info.isLocal === true || (await isLocalUrl(remoteUrl, this.options.networkAdapter))) {
      this.log.info(`Connection is already local, staying on ${remoteUrl.origin}`);
      return;
    }

    // try to get the local URL from the structure file
    let localUrl: URL | undefined;
    try {
      const { msInfo } = await this.getStructureFile();
      if (msInfo?.localUrl) localUrl = buildLocalUrl(msInfo.localUrl, existingConnection.isGen2, msInfo.serialNr ?? info.serialNr);
    } catch (error: unknown) {
      this.log.warn(`Could not get the local address, staying on ${remoteUrl.origin}: ${describeError(error)}`);
      return;
    }
    if (!localUrl || localUrl.origin === remoteUrl.origin) {
      this.log.info(`No local address available, staying on ${remoteUrl.origin}`);
      return;
    }

    this.log.info(`Discovered local address ${localUrl.origin}`);
    this.log.info('  Trying to connect locally...');
    const local = this.createConnection();
    try {
      await local.establish({ url: localUrl, info }, { signal, tokenOnly: true, handshakeTimeout: LOCAL_CONNECT_TIMEOUT_MS });
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      this.log.warn(`Local connection to ${localUrl.origin} not successful, staying on ${remoteUrl.origin}: ${describeError(error)}`);
      return;
    }
    // the remote connection dropped meanwhile, connecting is retried from the configured address
    if (existingConnection.isClosed) {
      local.close('The remote connection was closed while connecting locally');
      return;
    }
    this.switchToConnection(local);
    existingConnection.close('Switched to local connection');
    this.log.info(`Switched to local connection ${localUrl.origin} from ${remoteUrl.origin}`);
  }
  /**
   * Gets the Loxone structure file
   * @returns {Promise<StructureFile>} the Loxone LoxAPP3.json file
   */
  async getStructureFile(): Promise<StructureFile> {
    try {
      const structureFileMessage = await this.sendFileCommand('data/LoxAPP3.json');
      if (typeof structureFileMessage.data !== 'object' || structureFileMessage.data === null || Buffer.isBuffer(structureFileMessage.data)) {
        throw new Error('The structure file is not JSON');
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- LoxAPP3.json is documented in "Structure File"
      const structureFile = structureFileMessage.data as StructureFile;
      this.structureFile = structureFile;
      this.log.info(`Received structure file with last modified: ${structureFile.lastModified}`);
      return structureFile;
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not get structure file`, error);
    }
  }

  /**
   * Enables binary streaming of value and text updates

  /**
   * Enables binary streaming of value and text updates, also after reconnecting
   */
  async enableUpdates(): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot enable updates');
      this.enableUpdatesRequested = true;
      await this.requireConnection().sendUnencryptedTextCommand('jdev/sps/enablebinstatusupdate');
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not enable updates`, error);
    }
  }

  /**
   * Disconnects the client, cancelling connecting and reconnecting, optionally killing (invalidating) the token.
   * A pending connect() rejects with a LoxoneAbortError.
   * @param {DisconnectOptions} [options] (optional) disconnect options
   * @returns {Promise<void>} resolves once disconnected
   */
  async disconnect(options: DisconnectOptions = {}): Promise<void> {
    this.disconnecting ??= this.runDisconnect(options).finally(() => {
      this.disconnecting = undefined;
    });
    return this.disconnecting;
  }

  private async runDisconnect(options: DisconnectOptions): Promise<void> {
    // the user manages the lifetime of a token they supplied to connect()
    const killToken = options.killToken ?? !(this.options.tokenPersistenceEnabled || this.tokenCache.isSupplied);
    this.enableUpdatesRequested = false;
    this.stateMachine.transition(S.disconnecting);
    const loop = this.loop;
    loop?.controller.abort(new Error('Disconnect initiated'));
    const connection = this.connection;
    try {
      if (killToken) {
        if (connection && !connection.isClosed) await connection.killToken();
        await this.tokenCache.discard();
      }
    } catch (error: unknown) {
      this.log.error(`Error while disconnecting: ${describeError(error)}`, error);
    }
    await loop?.done;
    connection?.close('Disconnect initiated');
    this.stateMachine.transition(S.disconnected);
  }

  /**
   * Checks whether the token used is still valid
   * @param {string} token (optional) token to check, defaults to the currently held token
   */
  async checkToken(token?: string): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot check token');
      await this.requireConnection().checkToken(token);
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not check token`, error);
    }
  }

  /**
   * Refreshes the token. An expired token can't be refreshed, connecting again acquires a new one
   * @returns {Promise<string>} the new token
   */
  async refreshToken(): Promise<string> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot refresh token');
      return await this.requireConnection().refreshToken();
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not refresh token`, error);
    }
  }

  /**
   * Sends a text command to the Loxone Miniserver. If a Miniserver Gen.1 is used, command encryption will be used.
   * @param {string} command The command to send
   * @param {number} timeoutOverride (optional) time in milliseconds to wait for the response, defaults to the commandTimeout option
   * @returns {Promise<TextMessage>} The response from the Loxone Miniserver
   */
  async sendTextCommand(command: string, timeoutOverride = this.options.commandTimeout): Promise<TextMessage> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot send command');
      return await this.requireConnection().sendCommand<TextMessage>(command, !this.isGen2, timeoutOverride);
    } catch (error: unknown) {
      throw this.logAndHandleError(`${command} - Could not send text command`, error);
    }
  }

  /**
   * Gets a file from the Loxone Miniserver.
   * @param {string} filename Name of the file to retrieve
   * @param {number} timeoutOverride (optional) time in milliseconds to wait for the response, defaults to the commandTimeout option
   * @returns {Promise<FileMessage>} The file contents as a FileMessage
   * @throws {LoxoneFileError} If the Miniserver answers with text instead of the file, e.g. 400 for a missing file
   */
  async sendFileCommand(filename: string, timeoutOverride = this.options.commandTimeout): Promise<FileMessage> {
    try {
      this.ensureReadyOrAuthenticatedState('Not connected, cannot send command');
      return await this.requireConnection().sendUnencryptedFileCommand(filename, timeoutOverride);
    } catch (error: unknown) {
      throw this.logAndHandleError(`${filename} - Could not send file command`, error);
    }
  }

  /**
   * Executes a command, or a ControlCommand created by Control.command(), on the control identified by the UUID.
   * @param {string | UUID} target The UUID of the control
   * @param {string | ControlCommand} controlCommand The command to execute
   * @param {number} timeoutOverride (optional) time in milliseconds to wait for the response, defaults to the commandTimeout option
   * @returns {Promise<TextMessage>} The response from the Loxone Miniserver
   * @throws {LoxoneControlError} If the response code is not 200 or its value is the string "0".
   * @throws {LoxoneStateError} If the client is not ready.
   * @throws {LoxoneTimeoutError} If the Miniserver does not answer in time.
   * @throws {Error} If the transport fails; preserves the original cause.
   */
  async control(target: string | UUID, controlCommand: string | ControlCommand, timeoutOverride?: number): Promise<TextMessage> {
    const timeout = timeoutOverride ?? this.options.commandTimeout;
    let controlUuid: string;
    let commandString: string;

    if (target instanceof UUID) {
      controlUuid = target.stringValue;
    } else {
      controlUuid = target;
    }

    if (controlCommand instanceof ControlCommand) {
      commandString = controlCommand.command;
    } else {
      commandString = controlCommand;
    }

    try {
      this.ensureReadyState('Not connected and authenticated, cannot send command');
      if (this.structure.isLoaded && !this.controls.has(controlUuid)) {
        this.log.warn(`Control UUID '${controlUuid}' is not present in the structure file, control command will likely fail`);
      }

      const encrypted = !this.isGen2;
      const fullCommand = `jdev/sps/io/${controlUuid}/${commandString}`;
      const response = await this.requireConnection().sendCommand<TextMessage>(fullCommand, encrypted, timeout);
      if (response.code !== 200) {
        const reason = response.code === 404 ? 'control not found' : 'response was not 200 OK';
        throw new LoxoneControlError(`${controlUuid}/${commandString} - ${reason} (response.code = ${response.code})`, response);
      }
      if (response.value === '0') {
        throw new LoxoneControlError(`${controlUuid}/${commandString} - response indicates unsuccessful execution (response.code = 200, response.value = "0")`, response);
      }
      return response;
    } catch (error: unknown) {
      throw this.logAndHandleError(`${controlUuid}/${commandString} - Could not execute control command`, error);
    }
  }

  /**
   * Returns the controls and states matching a case-insensitive substring.
   * Parses the structure first if needed, downloading it if structureFile is not set, which requires a ready client.
   * @param {string} searchString Category, room, control or state name; "" and "*" match everything.
   * @returns {Promise<LoxoneFindResult>} Matching objects from the controls and states collections.
   * @throws {LoxoneStateError} If the structure has to be downloaded while the client is not ready.
   * @throws {Error} If downloading or parsing the structure fails; preserves the original cause.
   */
  async find(searchString: string): Promise<LoxoneFindResult> {
    try {
      if (!this.structure.isLoaded) {
        if (!this.structureFile) this.ensureReadyState('Not connected and authenticated, cannot find');
        await this.parseStructureFile();
      }
      return this.structure.find(searchString);
    } catch (error: unknown) {
      throw this.logAndHandleError('Could not find', error);
    }
  }

  /**
   * Describes a control of the parsed structure, e.g. to print the results of find()
   * @param {Control} control the control to describe
   * @returns {ControlDescription} the category and room names, and the control path, e.g. "Parent/Subcontrol"
   */
  describe(control: Control): ControlDescription {
    return this.structure.describe(control);
  }

  /**
   * Parses the structure file into rooms, controls and states, downloading it first unless structureFile is set.
   * Value and text events received afterwards carry their State in event.state.
   */
  async parseStructureFile(): Promise<void> {
    let structureFile = this.structureFile;
    if (!structureFile) {
      this.log.warn(`No structure file loaded, trying to get it`);
      structureFile = await this.getStructureFile();
    }

    this.log.info(`Parsing structure file...`);
    this.structure.load(structureFile);
    this.log.info(`Found ${this.rooms.size} rooms, ${this.controls.size} controls and ${this.states.size} states in the structure file.`);
  }

  /**
   * Sets the log level for the client.
   * @param {LogLevel | LogLevelName} level The log level to set
   */
  setLogLevel(level: LogLevel | LogLevelName): void {
    this.log.logLevel = toLogLevel(level);
  }

  /**
   * Adds one or more UUIDs to the watch list. Value, text, day timer and weather events will only be emitted for these UUIDs.
   * If the watchlist is empty, all events will be emitted.
   * @param {string | string[]} uuid The UUID or array of UUIDs to add
   */
  addUuidToWatchList(uuid: string | string[]): void {
    this.events.watch(Array.isArray(uuid) ? uuid : [uuid]);
  }

  /**
   * Removes one or more UUIDs from the watch list.
   * @param {string | string[]} uuid The UUID or array of UUIDs to remove
   */
  removeUuidFromWatchList(uuid: string | string[]): void {
    this.events.unwatch(Array.isArray(uuid) ? uuid : [uuid]);
  }

  /**
   * Logs the error of a failed public method and returns the error to rethrow: a LoxoneError as is, other errors as
   * "<description>: <reason>" with the error as cause
   * @param {string} description What failed, e.g. "Could not enable updates"
   * @param {unknown} error The error caught
   * @returns {Error} the error to throw
   */
  private logAndHandleError(description: string, error: unknown): Error {
    this.log.error(`${description}: ${describeError(error)}`, error);
    if (error instanceof LoxoneError) return error;
    return new Error(`${description}: ${describeError(error)}`, { cause: error });
  }

  private ensureReadyState(reason: string): void {
    this.stateMachine.require([LoxoneClientState.ready], reason);
  }

  private ensureReadyOrAuthenticatedState(reason: string): void {
    this.stateMachine.require([LoxoneClientState.ready, LoxoneClientState.authenticated], reason);
  }

  private onTransition(to: LoxoneClientState): void {
    this.emit('stateChanged', to);
    if (to === S.connected) this.emit('connected');
    else if (to === S.authenticated) this.emit('authenticated');
    else if (to === S.ready) this.emit('ready');
  }
}

export { LoxoneClient };
