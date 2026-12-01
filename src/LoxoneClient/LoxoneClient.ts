import { EventEmitter } from 'node:events';

import { AnsiLogger, LogLevel, TimestampFormat } from 'node-ansi-logger';

import { LoginCodeRequestAborted } from '../Errors/LoginCodeRequestAborted.js';
import { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import { LoxoneControlError } from '../Errors/LoxoneControlError.js';
import { LoxoneError } from '../Errors/LoxoneError.js';
import { UnsupportedFirmwareError } from '../Errors/UnsupportedFirmwareError.js';
import EventDispatcher from '../Events/EventDispatcher.js';
import type LoxoneClientEvents from '../LoxoneClient/LoxoneClientEvents.js';
import { type LoxoneClientOptions, type ResolvedLoxoneClientOptions, resolveOptions } from '../LoxoneClient/LoxoneClientOptions.js';
import LoxoneClientState from '../LoxoneClient/LoxoneClientState.js';
import { resolveBaseUrl } from '../Network/AddressResolver.js';
import Auth from '../Services/Auth.js';
import AutoReconnect from '../Services/AutoReconnect.js';
import ClientStateMachine from '../Services/ClientStateMachine.js';
import MfaLoginFlow, { type LoginCode } from '../Services/MfaLoginFlow.js';
import { fetchMiniserverInfo, type MiniserverInfo } from '../Services/MiniserverInfo.js';
import Session, { type SessionFactory } from '../Services/Session.js';
import TokenStore from '../Services/TokenStore.js';
import WebSocketConnection from '../Services/WebSocketConnection.js';
import Control from '../Structure/Control.js';
import ControlCommand from '../Structure/ControlCommand.js';
import LoxoneStructure, { type ControlDescription, type LoxoneFindResult } from '../Structure/LoxoneStructure.js';
import type Room from '../Structure/Room.js';
import type State from '../Structure/State.js';
import type { StructureFile } from '../Structure/StructureFile.js';
import { describeError } from '../Utils/ErrorFormatter.js';
import { buildLocalUrl, isLocalUrl } from '../Utils/LocalAddress.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import UUID from '../WebSocketMessages/UUID.js';

// time the local connection has to open in, before staying on the remote one
const LOCAL_CONNECT_TIMEOUT_MS = 5000;

export type LogLevelName = 'none' | 'fatal' | 'error' | 'warn' | 'notice' | 'info' | 'debug';

class LoxoneClient extends EventEmitter {
  private session: Session;
  // creates a session, e.g. for the local connection replacing the remote one
  private readonly createSession: SessionFactory;
  private readonly address: string;
  private readonly username: string;
  private baseUrl: URL | undefined;
  private readonly log: AnsiLogger;
  // reported by the Miniserver when connecting
  private miniserver: MiniserverInfo | undefined;
  private wiredConnection: WebSocketConnection | undefined;
  private readonly stateMachine: ClientStateMachine;
  private readonly structure = new LoxoneStructure();
  private readonly events: EventDispatcher;
  private autoReconnect: AutoReconnect;
  private enableUpdatesRequested = false;
  private readonly mfa: MfaLoginFlow;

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
    return this.session.auth.tokenHandler.token;
  }
  /**
   * The time the token in use expires at
   * @returns {Date | undefined} the expiry, undefined if the client did not acquire a token
   */
  public get tokenValidUntil(): Date | undefined {
    return this.session.auth.tokenHandler.validUntilDateUTC;
  }
  private get webSocketConnection(): WebSocketConnection {
    return this.session.connection;
  }
  // Gen.2 Miniservers support https, commands do not need to be encrypted
  private get isGen2(): boolean {
    return this.miniserver?.isGen2 ?? false;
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
    if (clientOptions.logger && clientOptions.logLevel !== undefined) this.log.logLevel = clientOptions.logLevel;
    this.stateMachine = new ClientStateMachine(this.log, (state) => this.emit('stateChanged', state));
    this.address = address;
    this.username = username;
    const tokenStore = options.tokenPersistenceEnabled ? new TokenStore(this.log, options.tokenPersistencePath, address, username, options.tokenType) : undefined;
    this.createSession = (): Session => {
      const connection = new WebSocketConnection(this.log, options.commandTimeout, options.messageLogEnabled, options.networkAdapter, (uuid) => this.structure.states.get(uuid));
      return new Session(connection, new Auth(this.log, connection, username, password, options, tokenStore));
    };
    this.session = this.createSession();
    this.autoReconnect = new AutoReconnect(async (token) => this.connect(token), this.log, options.autoReconnectEnabled);
    this.options = options;
    this.events = new EventDispatcher(this.structure, this.log, options);
    this.mfa = new MfaLoginFlow(options.mfaCodeProvider, this.log, address, username);
  }

  /**
   * Initiates connection and triggers authentication
   * @param {string} existingToken (optional) previously issued token to authenticate with. When omitted and token
   * persistence is enabled, the persisted token is used if still valid, otherwise a new token is acquired.
   * Other failures are logged and retried in the background when auto-reconnect is enabled, see the state.
   * @throws {LoxoneAuthError} If the Miniserver rejects authentication and retrying would fail, e.g. wrong credentials
   * @throws {UnsupportedFirmwareError} If the Miniserver firmware is older than 11.2
   */
  async connect(existingToken?: string): Promise<void> {
    if (!this.stateMachine.is(LoxoneClientState.disconnected, LoxoneClientState.error)) {
      this.log.warn('Not in disconnected or error state, ignoring connect call');
      return;
    }
    this.autoReconnect.resume();
    if (this.autoReconnect.autoReconnectingInProgress) {
      this.setState(LoxoneClientState.reconnecting);
    } else {
      this.setState(LoxoneClientState.connecting);
    }

    try {
      // 1. pass through events
      this.wireUpEvents();

      // 2. resolve the configured address into a base URL
      this.baseUrl = await resolveBaseUrl(this.address, this.options.networkAdapter);
      if (this.address !== this.baseUrl.origin) this.log.info(`Resolved address '${this.address}' to ${this.baseUrl.origin}`);

      // 3. check version and https
      await this.checkVersion();

      // 4. create websocket connection and connect
      // 5. perform auth, repeated on a new connection with a login code if Multi-Factor Authentication requires it
      let loginCode: LoginCode | undefined;
      for (;;) {
        await this.session.connect(this.baseUrl);
        // the connection sending the login code keeps the waitingForMfaCode state
        if (loginCode === undefined) {
          this.log.info('Connected');
          this.setState(LoxoneClientState.connected);
          this.setState(LoxoneClientState.authenticating);
        } else {
          this.log.info('Connected to send the login code');
        }
        try {
          // Attempt to authenticate with the existing token and the provided login code (if any)
          await this.session.authenticate(existingToken, loginCode?.otpCode);
          break;
        } catch (error: unknown) {
          // throw non-MFA errors immediately and handle outside
          if (!(error instanceof LoxoneAuthError) || !error.awaitsLoginCode) throw error;
          if (!this.mfa.hasProvider()) {
            const hint = 'no mfaCodeProvider is configured to supply the login code, set one e.g. consoleMfaCodeProvider() or fileMfaCodeProvider(path)';
            throw new LoxoneAuthError(`${error.message}: ${hint}`, error.kind, error.response, { cause: error });
          }
          // clean up for waiting for the MFA code
          this.autoReconnect.suspend();
          this.webSocketConnection.close('Multi-Factor Authentication login code required');
          this.setState(LoxoneClientState.waitingForMfaCode);
          // request the login code from the MFA provider
          loginCode = await this.mfa.requestCode(error, loginCode);
          this.autoReconnect.resume();
        }
      }
      // Authentication successful
      this.setState(LoxoneClientState.authenticated);
      this.log.info('Authenticated');
      this.emit('authenticated');

      // 6. enable keep-alive
      if (this.options.keepAliveEnabled) {
        this.webSocketConnection.enableKeepAlive();
      }

      // 7. switch to the local address when connected remotely
      if (this.options.preferLocalConnection) {
        this.log.info('Discovering if local connection is available');
        await this.trySwitchToLocal();
        // disconnected meanwhile, reconnecting is up to the disconnect handling
        if (!this.stateMachine.is(LoxoneClientState.authenticated)) return;
      }

      // 8. we're ready
      this.setState(LoxoneClientState.ready);
      this.log.info('LoxoneClient is ready to receive commands');
      this.emit('ready');

      // 9. re-enable updates if this is a reconnect and they were enabled before
      if (this.enableUpdatesRequested) {
        this.log.info('Re-enabling binary updates after reconnect');
        await this.enableUpdates();
      }
    } catch (error: unknown) {
      if (error instanceof LoginCodeRequestAborted) {
        this.log.info('Stopped waiting for the login code, as the client was disconnected');
        return;
      }
      this.log.error(`Could not connect: ${describeError(error)}`, error);
      this.setState(LoxoneClientState.error);
      if (error instanceof UnsupportedFirmwareError) {
        this.log.error('Not reconnecting automatically, as the firmware needs to be updated');
        this.autoReconnect.suspend();
        throw error;
      }
      if (error instanceof LoxoneAuthError) {
        this.emit('authenticationFailed', error);
        if (!error.retryable) {
          this.log.error('Not reconnecting automatically, as retrying authentication would fail');
          this.autoReconnect.suspend();
          throw error;
        }
      }
      await this.autoReconnect.startAutoReconnect(existingToken);
    }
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
   */
  async enableUpdates(): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot enable updates');
      this.enableUpdatesRequested = true;
      await this.webSocketConnection.sendUnencryptedTextCommand('jdev/sps/enablebinstatusupdate');
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not enable updates`, error);
    }
  }

  /**
   * Disconnects the client, optionally killing (invalidating) the token
   * @param {object} [options] (optional) disconnect options
   * @param {boolean} [options.killToken] (optional) whether to kill the token, and remove it from the token store, defaults
   * to false when token persistence is enabled and true otherwise
   */
  async disconnect(options: { killToken?: boolean } = {}): Promise<void> {
    const killToken = options.killToken ?? !this.options.tokenPersistenceEnabled;
    try {
      this.setState(LoxoneClientState.disconnecting);

      this.mfa.abort('Disconnect initiated');
      this.autoReconnect.disableAutoReconnect();

      // stop token refresh timer
      this.session.auth.tokenHandler.clearScheduledRefresh();

      // kill (free up) token
      if (killToken) {
        await this.session.auth.tokenHandler.killToken();
      }
    } catch (error: unknown) {
      this.log.error(`Error while disconnecting: ${describeError(error)}`, error);
    } finally {
      // disconnect websocket
      this.webSocketConnection.cleanupAfterDisconnectOrError('Disconnect initiated');
      this.setState(LoxoneClientState.disconnected);
    }
  }

  /**
   * Checks whether the token used is still valid
   * @param {string} token (optional) token to check, defaults to the currently held token
   */
  async checkToken(token?: string): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot check token');
      await this.session.auth.tokenHandler.checkToken(token);
    } catch (error: unknown) {
      throw this.logAndHandleError(`Could not check token`, error);
    }
  }

  /**
   * Refreshes the token if it is still valid. Acquires a new token if token is not valid any more
   */
  async refreshToken(): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot refresh token');
      await this.session.auth.tokenHandler.refreshToken();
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
      const encrypted = !this.isGen2;
      return await this.webSocketConnection.sendCommand(command, encrypted, timeoutOverride);
    } catch (error: unknown) {
      throw this.logAndHandleError(`${command} - Could not send text command`, error);
    }
  }

  /**
   * Gets a file from the Loxone Miniserver.
   * @param {string} filename Name of the file to retrieve
   * @param {number} timeoutOverride (optional) time in milliseconds to wait for the response, defaults to the commandTimeout option
   * @returns {Promise<FileMessage>} The file contents as a FileMessage
   */
  async sendFileCommand(filename: string, timeoutOverride = this.options.commandTimeout): Promise<FileMessage> {
    try {
      this.ensureReadyOrAuthenticatedState('Not connected, cannot send command');
      return await this.webSocketConnection.sendUnencryptedFileCommand(filename, timeoutOverride);
    } catch (error: unknown) {
      throw this.logAndHandleError(`${filename} - Could not send file command`, error);
    }
  }

  /**
   * Executes a command created by a control, e.g. SwitchControl.on(), or a command on the control identified by the UUID.
   * @param {string | UUID | ControlCommand} target The command created by a control, or the UUID of the control
   * @param {string} command The command to execute, omitted for a ControlCommand
   * @param {number} timeoutOverride (optional) time in milliseconds to wait for the response, defaults to the commandTimeout option
   * @returns {Promise<TextMessage>} The response from the Loxone Miniserver
   * @throws {LoxoneControlError} If the response code is not 200 or its value is the string "0".
   * @throws {LoxoneStateError} If the client is not ready.
   * @throws {LoxoneTimeoutError} If the Miniserver does not answer in time.
   * @throws {Error} If the transport fails; preserves the original cause.
   */
  control(command: ControlCommand, timeoutOverride?: number): Promise<TextMessage>;
  control(uuid: string | UUID, command: string, timeoutOverride?: number): Promise<TextMessage>;
  async control(target: string | UUID | ControlCommand, commandOrTimeout?: string | number, timeoutOverride?: number): Promise<TextMessage> {
    if (target instanceof ControlCommand) {
      return this.control(target.uuidAction, target.command, typeof commandOrTimeout === 'number' ? commandOrTimeout : undefined);
    }
    const uuid = target;
    const command = String(commandOrTimeout);
    const timeout = timeoutOverride ?? this.options.commandTimeout;
    let controlUuid: string;
    if (uuid instanceof Control) {
      controlUuid = uuid.uuid;
    } else if (uuid instanceof UUID) {
      controlUuid = uuid.stringValue;
    } else {
      controlUuid = uuid;
    }

    try {
      this.ensureReadyState('Not connected and authenticated, cannot send command');
      if (this.structure.isLoaded && !this.controls.has(controlUuid)) {
        this.log.warn(`Control UUID '${controlUuid}' is not present in the structure file, control command will likely fail`);
      }

      const encrypted = !this.isGen2;
      const fullCommand = `jdev/sps/io/${controlUuid}/${command}`;
      const response = await this.webSocketConnection.sendCommand<TextMessage>(fullCommand, encrypted, timeout);
      if (response.code !== 200) {
        const reason = response.code === 404 ? 'control not found' : 'response was not 200 OK';
        throw new LoxoneControlError(`${controlUuid}/${command} - ${reason} (response.code = ${response.code})`, response);
      }
      if (response.value === '0') {
        throw new LoxoneControlError(`${controlUuid}/${command} - response indicates unsuccessful execution (response.code = 200, response.value = "0")`, response);
      }
      return response;
    } catch (error: unknown) {
      throw this.logAndHandleError(`${controlUuid}/${command} - Could not execute control command`, error);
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
    if (typeof level === 'string') {
      const normalizedLevel = level.trim().toUpperCase();
      const logLevelMap: Record<string, LogLevel> = {
        NONE: LogLevel.NONE,
        NOTICE: LogLevel.NOTICE,
        DEBUG: LogLevel.DEBUG,
        INFO: LogLevel.INFO,
        WARN: LogLevel.WARN,
        ERROR: LogLevel.ERROR,
        FATAL: LogLevel.FATAL,
      };
      const mappedLevel = logLevelMap[normalizedLevel];
      if (mappedLevel === undefined) {
        throw new Error(`Invalid log level: ${level}`);
      }
      this.log.logLevel = mappedLevel;
      return;
    }

    this.log.logLevel = level;
  }

  /**
   * Checks whether the connection is remote. It is local when the Miniserver reports the client in its subnet (local in
   * jdev/cfg/apiKey), as "local": false is also reported for private addresses reached from another subnet. Otherwise
   * it is remote when the base URL does not point to a private IP address.
   * @returns {Promise<boolean>} true if the connection is remote
   */
  private async isRemoteConnection(): Promise<boolean> {
    if (this.miniserver?.isLocal === true) return false;
    return this.baseUrl !== undefined && !(await isLocalUrl(this.baseUrl, this.options.networkAdapter));
  }

  /**
   * Gets the local address from the structure file's msInfo.localUrl
   * @returns {Promise<URL | undefined>} the local base URL, undefined if the Miniserver has none
   */
  private async discoverLocalUrl(): Promise<URL | undefined> {
    const { msInfo } = await this.getStructureFile();
    if (!msInfo?.localUrl) return undefined;
    return buildLocalUrl(msInfo.localUrl, this.isGen2, msInfo.serialNr ?? this.miniserver?.serialNr);
  }

  /**
   * Replaces a remote connection with one to the local address in the structure file's msInfo.localUrl,
   * authenticated with the current token. Stays on the remote connection if the local one cannot be established.
   */
  private async trySwitchToLocal(): Promise<void> {
    const remoteUrl = this.baseUrl;
    const token = this.session.token;
    if (!remoteUrl || !token) return;

    if (!(await this.isRemoteConnection())) {
      this.log.info(`Connection is already local, staying on ${remoteUrl.origin}`);
      return;
    }

    let localUrl: URL | undefined;
    try {
      localUrl = await this.discoverLocalUrl();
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

    const local = this.createSession();
    try {
      await local.connect(localUrl, LOCAL_CONNECT_TIMEOUT_MS);
      await local.authenticate(token);
    } catch (error: unknown) {
      local.dispose('Local connection failed');
      this.log.warn(`Local connection to ${localUrl.origin} not successful, staying on ${remoteUrl.origin}: ${describeError(error)}`);
      return;
    }
    // disconnected meanwhile, e.g. by disconnect() or the remote connection dropping
    if (!this.stateMachine.is(LoxoneClientState.authenticated)) {
      local.dispose('Disconnected while connecting locally');
      return;
    }

    // the remote connection is closed without triggering a reconnect, events now come from the local one
    this.session.dispose('Switched to local connection');
    this.session = local;
    this.baseUrl = localUrl;
    this.wireUpEvents();
    if (this.options.keepAliveEnabled) local.connection.enableKeepAlive();
    this.log.info(`Switched to local connection ${localUrl.origin} from ${remoteUrl.origin}`);
  }

  private wireUpEvents(): void {
    if (this.wiredConnection === this.webSocketConnection) return;

    this.webSocketConnection.on('disconnected', (reason: string) => {
      this.log.warn(`Disconnected: ${reason}`);
      if (!this.stateMachine.is(LoxoneClientState.error)) this.setState(LoxoneClientState.disconnected);
    });
    this.webSocketConnection.on('error', (error: Error) => {
      this.log.error(`Connection error: ${error.message}`, error);
      this.setState(LoxoneClientState.error);
    });

    this.webSocketConnection.on('disconnected', () => {
      void this.autoReconnect.startAutoReconnect().catch((error: unknown) => {
        this.log.error(`Failed to start auto reconnect: ${describeError(error)}`, error);
      });
    });
    this.webSocketConnection.on('connected', () => {
      try {
        this.autoReconnect.stopAutoReconnect();
      } catch (error: unknown) {
        this.log.error(`Failed to stop auto reconnect: ${describeError(error)}`, error);
      }
    });

    // forward events from the underlying connection to this client
    this.webSocketConnection.on('connected', () => this.emit('connected'));
    this.webSocketConnection.on('disconnected', (reason) => this.emit('disconnected', reason));
    this.webSocketConnection.on('error', (error) => this.emit('error', error));
    this.webSocketConnection.on('textMessage', (message) => this.emit('textMessage', message));
    this.webSocketConnection.on('fileMessage', (message) => this.emit('fileMessage', message));

    this.webSocketConnection.on('valueEvents', (events) => this.events.dispatch(events, (event) => this.emit('valueEvent', event)));
    this.webSocketConnection.on('textEvents', (events) => this.events.dispatch(events, (event) => this.emit('textEvent', event)));
    this.webSocketConnection.on('dayTimerEvents', (events) => this.events.dispatch(events, (event) => this.emit('dayTimerEvent', event)));
    this.webSocketConnection.on('weatherEvents', (events) => this.events.dispatch(events, (event) => this.emit('weatherEvent', event)));

    this.wiredConnection = this.webSocketConnection;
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

  private async checkVersion(): Promise<void> {
    if (!this.baseUrl) throw new Error('Base URL is not set, cannot check version');
    this.miniserver = await fetchMiniserverInfo(this.baseUrl, this.options.networkAdapter, this.log);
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

  private setState(state: LoxoneClientState): void {
    this.stateMachine.set(state);
  }

  // Typed emitting of events
  override on<K extends keyof LoxoneClientEvents>(event: K, listener: LoxoneClientEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.on(event, listener as (...args: any[]) => void);
  }

  override once<K extends keyof LoxoneClientEvents>(event: K, listener: LoxoneClientEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.once(event, listener as (...args: any[]) => void);
  }

  override off<K extends keyof LoxoneClientEvents>(event: K, listener: LoxoneClientEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.off(event, listener as (...args: any[]) => void);
  }

  override emit<K extends keyof LoxoneClientEvents>(event: K, ...args: Parameters<LoxoneClientEvents[K]>): boolean {
    return super.emit(event, ...args);
  }
}

export { LoxoneClient };
