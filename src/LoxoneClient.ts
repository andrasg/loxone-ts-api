import { EventEmitter } from 'node:events';

import { AnsiLogger, LogLevel, nf, TimestampFormat, YELLOW } from 'node-ansi-logger';

import { LoginCodeRequestAborted } from './Errors/LoginCodeRequestAborted.js';
import { LoxoneAuthError } from './Errors/LoxoneAuthError.js';
import { LoxoneControlError } from './Errors/LoxoneControlError.js';
import { UnsupportedFirmwareError } from './Errors/UnsupportedFirmwareError.js';
import type LoxoneClientEvents from './LoxoneClientEvents.js';
import { type LoxoneClientOptions, type ResolvedLoxoneClientOptions, resolveOptions } from './LoxoneClientOptions.js';
import LoxoneClientState from './LoxoneClientState.js';
import LoxoneDayTimerEvent from './LoxoneEvents/LoxoneDayTimerEvent.js';
import LoxoneEnrichableEvent from './LoxoneEvents/LoxoneEnrichableEvent.js';
import type { LoxoneEvent } from './LoxoneEvents/LoxoneEvent.js';
import LoxoneTextEvent from './LoxoneEvents/LoxoneTextEvent.js';
import LoxoneValueEvent from './LoxoneEvents/LoxoneValueEvent.js';
import LoxoneWeatherEvent from './LoxoneEvents/LoxoneWeatherEvent.js';
import { isValidCode } from './LoxoneMfaCodeProvider.js';
import { resolveBaseUrl } from './Network/AddressResolver.js';
import Auth from './Services/Auth.js';
import AutoReconnect from './Services/AutoReconnect.js';
import TokenStore from './Services/TokenStore.js';
import WebSocketConnection from './Services/WebSocketConnection.js';
import Control from './Structure/Control.js';
import Room from './Structure/Room.js';
import State from './Structure/State.js';
import { cloudDnsFetch } from './Utils/CloudDnsLookup.js';
import { describeError } from './Utils/ErrorFormatter.js';
import { buildLocalUrl, isLocalUrl } from './Utils/LocalAddress.js';
import type FileMessage from './WebSocketMessages/FileMessage.js';
import type TextMessage from './WebSocketMessages/TextMessage.js';
import UUID from './WebSocketMessages/UUID.js';

// time the local connection has to open in, before staying on the remote one
const LOCAL_CONNECT_TIMEOUT_MS = 5000;

export type LogLevelName = 'none' | 'fatal' | 'error' | 'warn' | 'notice' | 'info' | 'debug';

export interface LoxoneFindResult {
  controls: Control[];
  states: State[];
}

// login codes are valid for 10 minutes, used when the Miniserver does not tell the expiry
const DEFAULT_LOGIN_CODE_VALIDITY_MS = 10 * 60 * 1000;

// a login code entered for Multi-Factor Authentication, with the details of the code that was sent
interface LoginCode {
  otpCode: string;
  to?: string;
  length?: number;
  codeExpiresAt: Date;
}

// settles with the promise, or rejects as soon as the signal is aborted
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return Promise.race([promise, aborted]);
}

function numberOf(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

class LoxoneClient extends EventEmitter {
  private webSocketConnection: WebSocketConnection;
  auth: Auth;
  // creates the Auth of a connection, e.g. for the local connection replacing the remote one
  private readonly createAuth: (connection: WebSocketConnection) => Auth;
  private readonly address: string;
  private readonly username: string;
  private baseUrl: URL | undefined;
  private readonly COMMAND_TIMEOUT = 15000;
  private readonly log: AnsiLogger;
  private readonly uuidWatchlist = new Set<string>();
  private isGen2 = false;
  // "local" and "snr" reported by jdev/cfg/apiKey
  private isLocal: boolean | undefined;
  private serialNr: string | undefined;
  private wiredConnection: WebSocketConnection | undefined;
  private _state: LoxoneClientState = LoxoneClientState.disconnected;
  private isStructureFileParsed = false;
  private autoReconnect: AutoReconnect;
  private enableUpdatesRequested = false;
  // aborts a pending login code request on disconnect
  private loginCodeAbort: AbortController | undefined;

  // oxlint-disable-next-line typescript/no-explicit-any
  public structureFile: any = undefined;
  public readonly options: ResolvedLoxoneClientOptions;

  /**
   * Gets the current state of the Loxone client
   * @returns {LoxoneClientState} The current state of the Loxone client
   */
  public get state(): LoxoneClientState {
    return this._state;
  }
  /**
   * A mapping of control UUIDs to Controls
   */
  public readonly controls = new Map<string, Control>();
  /**
   * A mapping of state UUIDs to States
   */
  public readonly states = new Map<string, State>();
  /**
   * A mapping of room UUIDs to Rooms
   */
  public readonly rooms = new Map<string, Room>();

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
    this.address = address;
    this.username = username;
    this.webSocketConnection = new WebSocketConnection(this.log, this.COMMAND_TIMEOUT, options.messageLogEnabled, options.networkAdapter);
    const tokenStore = options.tokenPersistenceEnabled ? new TokenStore(this.log, options.tokenPersistencePath, address, username, options.tokenType) : undefined;
    this.createAuth = (connection): Auth => new Auth(this.log, connection, username, password, options, tokenStore);
    this.auth = this.createAuth(this.webSocketConnection);
    this.autoReconnect = new AutoReconnect(this, this.log, options.autoReconnectEnabled);
    this.options = options;

    this.rooms.set(UUID.empty.stringValue, new Room(UUID.empty, '<N/A>'));
  }

  /**
   * Initiates connection and triggers authentication
   * @param {string} existingToken (optional) previously issued token to authenticate with. When omitted and token
   * persistence is enabled, the persisted token is used if still valid, otherwise a new token is acquired.
   */
  async connect(existingToken?: string): Promise<void> {
    if (this._state !== LoxoneClientState.disconnected && this._state !== LoxoneClientState.error) {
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
        await this.webSocketConnection.connect(this.baseUrl);
        // the connection sending the login code keeps the waitingForMfaCode state
        if (loginCode === undefined) {
          this.log.info('Connected');
          this.setState(LoxoneClientState.connected);
          this.setState(LoxoneClientState.authenticating);
        } else {
          this.log.info('Connected to send the login code');
        }
        try {
          await this.auth.authenticate(this.baseUrl, existingToken, loginCode?.otpCode);
          break;
        } catch (error: unknown) {
          loginCode = await this.requestLoginCode(error, loginCode);
        }
      }
      this.setState(LoxoneClientState.authenticated);
      this.log.info('Authenticated');
      this.emit('authenticated');

      // 6. enable keep-alive
      if (this.options.keepAliveEnabled) {
        this.webSocketConnection?.enableKeepAlive();
      }

      // 7. switch to the local address when connected remotely
      if (this.options.preferLocalConnection) {
        this.log.info('Discovering if local connection is available');
        await this.trySwitchToLocal();
        // disconnected meanwhile, reconnecting is up to the disconnect handling
        if ((this._state as LoxoneClientState) !== LoxoneClientState.authenticated) return;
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
        return;
      }
      if (error instanceof LoxoneAuthError) {
        this.emit('authentication_failed', error);
        if (!error.retryable) {
          this.log.error('Not reconnecting automatically, as retrying authentication would fail');
          this.autoReconnect.suspend();
          return;
        }
      }
      await this.autoReconnect.startAutoReconnect(existingToken);
    }
  }

  /**
   * Requests the Multi-Factor Authentication login code from the mfaCodeProvider option, if the Miniserver waits for
   * one. Rethrows the error otherwise, explaining how to supply codes if no mfaCodeProvider is configured.
   * @param {unknown} error The error of the failed authentication
   * @param {LoginCode | undefined} previous The previously entered login code
   * @returns {Promise<LoginCode>} The login code with the details of its request
   */
  private async requestLoginCode(error: unknown, previous: LoginCode | undefined): Promise<LoginCode> {
    const provider = this.options.mfaCodeProvider;
    if (!(error instanceof LoxoneAuthError)) throw error;
    const hint = 'no mfaCodeProvider is configured to supply the login code, set one e.g. consoleMfaCodeProvider() or fileMfaCodeProvider(path)';
    if (!provider) throw error.kind === 'mfaRequired' ? new LoxoneAuthError(`${error.message}: ${hint}`, error.kind, error.response, { cause: error }) : error;

    // pass the error through if it is not about requesting a login code
    if (!error.awaitsLoginCode) throw error;

    // the Miniserver closes the websocket after the response, the code is sent on a new connection
    this.autoReconnect.suspend();
    this.webSocketConnection.close('Multi-Factor Authentication login code required');
    this.setState(LoxoneClientState.waitingForMfaCode);

    const otp = error.otp ?? {};
    // a wrong code (463) only tells the attempts left, the code was sent to the same address with the same length
    const to = typeof otp.to === 'string' ? otp.to : previous?.to;
    const length = numberOf(otp.length) ?? previous?.length;
    const attemptsLeft = numberOf(otp.attemptsLeft);
    const expiresIn = numberOf(otp.expiresIn);
    // a wrong code (463) keeps the expiry of the code, the other responses refer to a newly sent code
    let codeExpiresAt = new Date(Date.now() + DEFAULT_LOGIN_CODE_VALIDITY_MS);
    if (expiresIn !== undefined) codeExpiresAt = new Date(Date.now() + expiresIn * 1000);
    else if (error.code === 463 && previous) codeExpiresAt = previous.codeExpiresAt;

    const recipient = to ?? "the user's email address";
    const reasons: Record<number, string> = {
      460: `a login code was ${otp.mail === 'alreadySent' ? 'already ' : ''}sent to ${recipient}`,
      463: `the login code was wrong, ${attemptsLeft ?? 'some'} attempts left`,
      464: `the login code expired, a new one was sent to ${recipient}`,
      465: 'the login code was replaced by a newer one, use the latest email',
    };
    this.log.info(`Multi-Factor Authentication: ${reasons[error.code ?? 460]}, waiting for the code until ${codeExpiresAt.toLocaleString()}`);

    const disconnect = new AbortController();
    const expiry = new AbortController();
    this.loginCodeAbort = disconnect;
    const expiryTimer = setTimeout(() => {
      expiry.abort(new Error('Login code expired'));
    }, codeExpiresAt.getTime() - Date.now());
    const signal = AbortSignal.any([disconnect.signal, expiry.signal]);
    try {
      const code: unknown = await untilAborted(
        provider({
          address: this.address,
          username: this.username,
          to,
          length,
          expiresAt: codeExpiresAt,
          attemptsLeft,
          error,
          signal,
          log: (message) => this.log.info(message),
        }),
        signal,
      );
      const otpCode = typeof code === 'string' ? code.trim() : '';
      if (!isValidCode(otpCode, length)) {
        throw new LoxoneAuthError(
          `Multi-Factor Authentication failed: the login code provider returned an invalid code, expected ${length ?? 'only'} digits`,
          'mfaRequired',
          error.response,
        );
      }
      this.autoReconnect.resume();
      return { otpCode, to, length, codeExpiresAt };
    } catch (providerError: unknown) {
      if (disconnect.signal.aborted) throw new LoginCodeRequestAborted();
      if (providerError instanceof LoxoneAuthError) throw providerError;
      const detail = expiry.signal.aborted
        ? `no login code was supplied until it expired at ${codeExpiresAt.toLocaleString()}`
        : `the login code provider failed: ${describeError(providerError)}`;
      throw new LoxoneAuthError(`Multi-Factor Authentication failed: ${detail}`, 'mfaRequired', error.response, { cause: providerError });
    } finally {
      clearTimeout(expiryTimer);
      this.loginCodeAbort = undefined;
    }
  }

  /**
   * Gets the Loxone structure file
   * @returns {Promise<any>} the Loxone LoxAPP3.json file
   */
  // oxlint-disable-next-line typescript/no-explicit-any
  async getStructureFile(): Promise<any> {
    try {
      const structureFileMessage = await this.sendFileCommand('data/LoxAPP3.json');
      this.structureFile = structureFileMessage.data;
      this.log.info(`Received structure file with last modified: ${this.structureFile.lastModified}`);
      return this.structureFile;
    } catch (error: unknown) {
      this.log.error(`Could not get structure file: ${describeError(error)}`, error);
      throw new Error(`Could not get structure file: ${describeError(error)}`, { cause: error });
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
      this.log.error(`Could not enable updates: ${describeError(error)}`, error);
      throw new Error(`Could not enable updates: ${describeError(error)}`, { cause: error });
    }
  }

  /**
   * Disconnects the client, optionally preserving the token
   * @param {boolean} preserveToken Whether to preserve the token after disconnecting or not, if omitted, defaults to
   * true when token persistence is enabled and false otherwise
   */
  async disconnect(preserveToken = this.options.tokenPersistenceEnabled): Promise<void> {
    try {
      this.setState(LoxoneClientState.disconnecting);

      this.loginCodeAbort?.abort(new Error('Disconnect initiated'));
      this.autoReconnect.disableAutoReconnect();

      // stop token refresh timer
      this.auth.tokenHandler.clearScheduledRefresh();

      // kill (free up) token
      if (!preserveToken) {
        await this.auth.tokenHandler.killToken();
      }
    } catch (error: unknown) {
      this.log.error(`Error while disconnecting: ${describeError(error)}`, error);
    } finally {
      // disconnect websocket
      this.webSocketConnection?.cleanupAfterDisconnectOrError('Disconnect initiated');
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
      await this.auth.tokenHandler.checkToken(token);
    } catch (error: unknown) {
      this.log.error(`Could not check token: ${describeError(error)}`, error);
      throw new Error(`Could not check token: ${describeError(error)}`, { cause: error });
    }
  }

  /**
   * Refreshes the token if it is still valid. Acquires a new token if token is not valid any more
   */
  async refreshToken(): Promise<void> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot refresh token');
      await this.auth.tokenHandler.refreshToken();
    } catch (error: unknown) {
      this.log.error(`Could not refresh token: ${describeError(error)}`, error);
      throw new Error(`Could not refresh token: ${describeError(error)}`, { cause: error });
    }
  }

  /**
   * Sends a text command to the Loxone Miniserver. If a Miniserver Gen.1 is used, command encryption will be used.
   * @param {string} command The command to send
   * @param {number} timeoutOverride (optional) timeoutoverride for this command
   * @returns {Promise<TextMessage>} The response from the Loxone Miniserver
   */
  async sendTextCommand(command: string, timeoutOverride = this.COMMAND_TIMEOUT): Promise<TextMessage> {
    try {
      this.ensureReadyState('Not connected and authenticated, cannot send command');
      const encrypted = !this.isGen2;
      return await this.webSocketConnection?.sendCommand(command, encrypted, timeoutOverride);
    } catch (error: unknown) {
      this.log.error(`${command} - Could not send text command: ${describeError(error)}`, error);
      throw new Error(`${command} - Could not send text command: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Gets a file from the Loxone Miniserver.
   * @param {string} filename Name of the file to retrieve
   * @param {number} timeoutOverride (optional) timeoutoverride for this command
   * @returns {Promise<FileMessage>} The file contents as a FileMessage
   */
  async sendFileCommand(filename: string, timeoutOverride = this.COMMAND_TIMEOUT): Promise<FileMessage> {
    try {
      this.ensureReadyOrAuthenticatedState('Not connected, cannot send command');
      return await this.webSocketConnection?.sendUnencryptedFileCommand(filename, timeoutOverride);
    } catch (error: unknown) {
      this.log.error(`${filename} - Could not send file command: ${describeError(error)}`, error);
      throw new Error(`${filename} - Could not send file command: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Executes a command on the control identified by the UUID.
   * @param {string | UUID} uuid The UUID of the control
   * @param {string} command The command to execute
   * @param {number} timeoutOverride (optional) timeoutoverride for this command
   * @returns {Promise<TextMessage>} The response from the Loxone Miniserver
   * @throws {LoxoneControlError} If the response code is not 200 or its value is the string "0".
   * @throws {Error} If the client is not ready or the transport fails; preserves the original cause.
   */
  async control(uuid: string | UUID, command: string, timeoutOverride = this.COMMAND_TIMEOUT): Promise<TextMessage> {
    const controlUuid = uuid instanceof UUID ? uuid.stringValue : uuid;
    try {
      this.ensureReadyState('Not connected and authenticated, cannot send command');
      if (this.isStructureFileParsed && !this.controls.has(controlUuid)) {
        this.log.warn(`Control UUID '${controlUuid}' is not present in the structure file, control command will likely fail`);
      }

      const encrypted = !this.isGen2;
      const fullCommand = `jdev/sps/io/${controlUuid}/${command}`;
      const response = await this.webSocketConnection.sendCommand<TextMessage>(fullCommand, encrypted, timeoutOverride);
      if (response.code !== 200) {
        const reason = response.code === 404 ? 'control not found' : 'response was not 200 OK';
        throw new LoxoneControlError(`${controlUuid}/${command} - ${reason} (response.code = ${response.code})`, response);
      }
      if (response.value === '0') {
        throw new LoxoneControlError(`${controlUuid}/${command} - response indicates unsuccessful execution (response.code = 200, response.value = "0")`, response);
      }
      return response;
    } catch (error: unknown) {
      this.log.error(`${controlUuid}/${command} - Could not execute control command: ${describeError(error)}`, error);
      if (error instanceof LoxoneControlError) throw error;
      throw new Error(`${controlUuid}/${command} - Could not execute control command: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Prints and returns controls and states matching a case-insensitive substring.
   * Loads the structure as needed and closes only connections opened by this call.
   * @param {string} searchString Category, room, control or state name; "" and "*" match everything.
   * @returns {Promise<LoxoneFindResult>} Matching objects from the controls and states collections.
   * @throws {Error} If connecting, loading or parsing the structure fails, or the client is busy connecting.
   */
  async find(searchString: string): Promise<LoxoneFindResult> {
    const query = searchString.toLowerCase();
    const matchAll = query === '' || query === '*';
    let openedConnection = false;
    const autoReconnectEnabled = this.autoReconnect.autoReconnectEnabled;

    try {
      if (!this.isStructureFileParsed) {
        if (!this.structureFile && this.state !== LoxoneClientState.ready) {
          if (this.autoReconnect.autoReconnectingInProgress || (this.state !== LoxoneClientState.disconnected && this.state !== LoxoneClientState.error)) {
            throw new Error(`Cannot find while client is ${this.state}`);
          }
          // A one-shot lookup must not retry indefinitely on connection failure.
          this.autoReconnect.disableAutoReconnect();
          openedConnection = true;
          await this.connect();
          this.ensureReadyState('Not connected and authenticated, cannot find');
        }
        await this.parseStructureFile();
      }

      const fieldsFor = (control: Control): { category: string; room: string; control: string } => {
        const categoryUuid: unknown = control.structureSection.cat ?? control.parent?.structureSection.cat;
        const categoryName: unknown = typeof categoryUuid === 'string' ? this.structureFile?.cats?.[categoryUuid]?.name : undefined;
        return {
          category: typeof categoryName === 'string' ? categoryName : '',
          room: control.room.name,
          control: control.parent ? `${control.parent.name}/${control.name}` : control.name,
        };
      };
      const matches = (fields: string[]): boolean => matchAll || fields.some((field) => field.toLowerCase().includes(query));
      const controls = [...this.controls.values()].filter((control) => matches(Object.values(fieldsFor(control))));
      const states = [...this.states.values()].filter((state) => matches([...Object.values(fieldsFor(state.parentControl)), state.name]));

      // Diagnostic output is intentional and independent of the client's log level.
      // oxlint-disable-next-line no-console
      console.table([
        ...controls.map((control) => ({
          kind: 'control',
          uuid: control.uuid,
          ...fieldsFor(control),
          state: '',
        })),
        ...states.map((state) => ({
          kind: 'state',
          uuid: state.uuid.stringValue,
          ...fieldsFor(state.parentControl),
          state: state.name,
        })),
      ]);
      return { controls, states };
    } catch (error: unknown) {
      this.log.error(`Could not find: ${describeError(error)}`, error);
      throw new Error(`Could not find: ${describeError(error)}`, { cause: error });
    } finally {
      if (openedConnection) {
        try {
          await this.disconnect();
        } finally {
          this.autoReconnect.autoReconnectEnabled = autoReconnectEnabled;
        }
      }
    }
  }

  /**
   * Parses the structure file and extracts relevant information. After calling this event, emitted event updates will
   * contain enriched information about the room, control, and state names.
   */
  async parseStructureFile(): Promise<void> {
    if (!this.structureFile) {
      this.log.warn(`No structure file loaded, trying to get it`);
      await this.getStructureFile();
    }

    this.log.info(`Parsing structure file...`);

    this.log.info(`Processing rooms...`);
    for (const uuid in this.structureFile.rooms) {
      const room = this.structureFile.rooms[uuid];
      this.log.debug(`Found Loxone room with UUID ${uuid}, name ${room.name}`);
      this.rooms.set(uuid, new Room(UUID.fromString(uuid), room.name));
    }
    this.log.info(`Found ${this.rooms.size} rooms in the structure file.`);

    // create a map of potential event UUIDs to room and control names with state names
    for (const controlUuidString in this.structureFile.controls) {
      const controlSection = this.structureFile.controls[controlUuidString];
      if (!controlSection.type || controlSection.type === 'SystemScheme') continue;
      // lookup room
      let room;
      if (controlSection.room) {
        room = this.rooms.get(controlSection.room);
      } else {
        room = this.rooms.get(UUID.empty.stringValue);
      }
      if (!room) throw new Error(`Could not find room with UUID ${controlSection.room}`);
      // create control
      const control = new Control(controlUuidString, controlSection, room);
      this.controls.set(controlUuidString, control);
      for (const stateKey in controlSection.states) {
        const stateUuidString = controlSection.states[stateKey];
        const stateUuid = UUID.fromString(stateUuidString);
        const state = new State(stateUuid, stateKey, control);
        this.states.set(stateUuidString, state);
        control.addState(state);
      }
      // parse subcontrols, if any
      if (controlSection.subControls) {
        for (const subControlUuidString in controlSection.subControls) {
          const subControlSection = controlSection.subControls[subControlUuidString];
          const subControl = new Control(subControlUuidString, subControlSection, room, control);
          this.controls.set(subControlUuidString, subControl);
          for (const stateKey in subControlSection.states) {
            const stateUuidString = subControlSection.states[stateKey];
            const stateUuid = UUID.fromString(stateUuidString);
            const state = new State(stateUuid, stateKey, subControl);
            this.states.set(stateUuidString, state);
            subControl.addState(state);
          }
        }
      }
    }
    this.log.info(`Found ${this.controls.size} controls in the structure file.`);
    this.log.info(`Found ${this.states.size} states in the structure file.`);

    this.isStructureFileParsed = true;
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
    if (this.isLocal === true) return false;
    return this.baseUrl !== undefined && !(await isLocalUrl(this.baseUrl, this.options.networkAdapter));
  }

  /**
   * Replaces a remote connection with one to the local address in the structure file's msInfo.localUrl,
   * authenticated with the current token. Stays on the remote connection if the local one cannot be established.
   */
  private async trySwitchToLocal(): Promise<void> {
    const remoteUrl = this.baseUrl;
    const token = this.auth.tokenHandler.token;
    if (!remoteUrl || !token) return;

    if (!(await this.isRemoteConnection())) {
      this.log.info(`Connection is already local, staying on ${remoteUrl.origin}`);
      return;
    }

    // Build the local URL candidate from the structure file's msInfo.localUrl
    let localUrl: URL | undefined;
    try {
      await this.getStructureFile();
      const msInfo = this.structureFile.msInfo;
      if (typeof msInfo?.localUrl === 'string' && msInfo.localUrl) {
        localUrl = buildLocalUrl(msInfo.localUrl, this.isGen2, msInfo.serialNr ?? this.serialNr);
      }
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

    // Try connecting to the local address
    const connection = new WebSocketConnection(this.log, this.COMMAND_TIMEOUT, this.options.messageLogEnabled, this.options.networkAdapter);
    const auth = this.createAuth(connection);
    try {
      await connection.connect(localUrl, LOCAL_CONNECT_TIMEOUT_MS);
      await auth.authenticate(localUrl, token);
    } catch (error: unknown) {
      auth.tokenHandler.clearScheduledRefresh();
      connection.close('Local connection failed');
      this.log.warn(`Local connection to ${localUrl.origin} not successful, staying on ${remoteUrl.origin}: ${describeError(error)}`);
      return;
    }
    // disconnected meanwhile, e.g. by disconnect() or the remote connection dropping
    if (this._state !== LoxoneClientState.authenticated) {
      auth.tokenHandler.clearScheduledRefresh();
      connection.close('Disconnected while connecting locally');
      return;
    }

    // Replace websocket connection with the local connection
    this.auth.tokenHandler.clearScheduledRefresh();
    this.webSocketConnection.removeAllListeners();
    this.webSocketConnection.close('Switched to local connection');
    this.webSocketConnection = connection;
    this.auth = auth;
    this.baseUrl = localUrl;
    this.wireUpEvents();
    if (this.options.keepAliveEnabled) connection.enableKeepAlive();
    this.log.info(`Switched to local connection ${localUrl.origin} from ${remoteUrl.origin}`);
  }

  private wireUpEvents(): void {
    if (this.wiredConnection === this.webSocketConnection) return;

    this.webSocketConnection.on('disconnected', (reason: string) => {
      this.log.warn(`Disconnected: ${reason}`);
      if (this._state !== LoxoneClientState.error) this.setState(LoxoneClientState.disconnected);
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
    this.webSocketConnection.on('text_message', (message) => this.emit('text_message', message));
    this.webSocketConnection.on('file_message', (message) => this.emit('file_message', message));

    this.webSocketConnection.on('event_table_values', (eventTable: LoxoneValueEvent[]) => {
      this.filterAndLogAndEmitEvents(eventTable);
    });
    this.webSocketConnection.on('event_table_text', (eventTable: LoxoneTextEvent[]) => {
      this.filterAndLogAndEmitEvents(eventTable);
    });
    this.webSocketConnection.on('event_table_day_timer', (eventTable: LoxoneDayTimerEvent[]) => {
      this.filterAndLogAndEmitEvents(eventTable);
    });
    this.webSocketConnection.on('event_table_weather', (eventTable: LoxoneWeatherEvent[]) => {
      this.filterAndLogAndEmitEvents(eventTable);
    });

    this.wiredConnection = this.webSocketConnection;
  }

  private filterAndLogAndEmitEvents(eventTable: LoxoneEvent[]): void {
    let filteredEventTable = eventTable;
    // filter by watchlist
    if (this.uuidWatchlist.size > 0) {
      filteredEventTable = eventTable.filter((event) => this.uuidWatchlist.has(event.uuid.stringValue));
    }
    filteredEventTable.forEach((event) => {
      // enrich if we have the data
      if (this.isStructureFileParsed) {
        if (event instanceof LoxoneEnrichableEvent) {
          // oxlint-disable-next-line no-param-reassign
          event = this.enrichEvent(event);
        }
        if (this.options.maintainLatestEvents) {
          const state = this.states.get(event.uuid.stringValue);
          if (state) {
            state.latestEvent = event;
          }
        }
      }
      if (this.options.messageLogEnabled && (this.options.logAllEvents || this.uuidWatchlist.size > 0)) {
        this.log.debug(`Loxone event: ${event.toString()}`);
      }
      if (event instanceof LoxoneValueEvent) {
        this.emit('event_value', event);
      } else if (event instanceof LoxoneTextEvent) {
        this.emit('event_text', event);
      } else if (event instanceof LoxoneDayTimerEvent) {
        this.emit('event_daytimer', event);
      } else if (event instanceof LoxoneWeatherEvent) {
        this.emit('event_weather', event);
      }
    });
  }

  /**
   * Adds one or more UUIDs to the watch list. Value and text events will only be emitted for these UUIDs.
   * If the watchlist is empty, all events will be emitted.
   * @param {string | string[]} uuid The UUID or array of UUIDs to add
   */
  addUuidToWatchList(uuid: string | string[]): void {
    const ids = Array.isArray(uuid) ? uuid : [uuid];
    for (const id of ids) {
      if (this.isStructureFileParsed && !this.states.has(id)) {
        this.log.warn(`UUID ${id} is not present in the structure file`);
      }
      this.uuidWatchlist.add(id);
    }
  }

  /**
   * Removes one or more UUIDs from the watch list.
   * @param {string | string[]} uuid The UUID or array of UUIDs to remove
   */
  removeUuidFromWatchList(uuid: string | string[]): void {
    const ids = Array.isArray(uuid) ? uuid : [uuid];
    ids.forEach((id) => this.uuidWatchlist.delete(id));
  }

  private enrichEvent<T extends LoxoneEnrichableEvent>(event: T): T {
    if (!this.isStructureFileParsed) return event;

    const state = this.states.get(event.uuid.stringValue);
    if (!state) return event;

    event.state = state;

    event.isEnriched = true;

    return event;
  }

  private async checkVersion(): Promise<void> {
    const response = await cloudDnsFetch(new URL('jdev/cfg/apiKey', this.baseUrl), this.options.networkAdapter, this.log);
    if (response.status === 503) {
      throw new Error('Miniserver is rebooting');
    }
    if (!response.ok) {
      this.log.error(`Failed to check version: ${response.status}`, response);
      throw new Error(`Failed to check version: ${response.status}`);
    }
    // oxlint-disable-next-line typescript/no-explicit-any
    const data: any = await response.json();

    if (data.LL?.Code !== '200') {
      this.log.error(`Invalid reponse code: ${data.LL?.Code}`, data.LL);
      throw new Error(`Invalid reponse code: ${data.LL?.Code}`);
    }

    const jsonString = data.LL.value.replace(/'/g, '"');
    const dataJson = JSON.parse(jsonString);
    const version = String(dataJson.version);
    const [major = Number.NaN, minor = Number.NaN] = version.split('.').map(Number);
    if (!(major > 11 || (major === 11 && minor >= 2))) {
      throw new UnsupportedFirmwareError(`Unsupported Loxone firmware version ${version}, needs to be at least 11.2`);
    }

    if (dataJson.httpsStatus) {
      this.isGen2 = true;
    }
    this.isLocal = typeof dataJson.local === 'boolean' ? dataJson.local : undefined;
    this.serialNr = typeof dataJson.snr === 'string' ? dataJson.snr : undefined;
  }

  private ensureReadyState(errorReason: string): void {
    if (this._state !== LoxoneClientState.ready) {
      throw new Error(`Client is not in an expected state - ${errorReason}`);
    }
  }

  private ensureReadyOrAuthenticatedState(errorReason: string): void {
    if (this._state !== LoxoneClientState.ready && this._state !== LoxoneClientState.authenticated) {
      throw new Error(`Client is not in an expected state - ${errorReason}`);
    }
  }

  private setState(state: LoxoneClientState): void {
    if (this._state !== state) {
      this._state = state;
      this.log.info(`State changed to: ${YELLOW}${state}${nf}`);
      this.emit('stateChanged', state);
    }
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

export { LoxoneClient, LoxoneAuthError, LoxoneControlError, UnsupportedFirmwareError };
export type { LoxoneAuthErrorKind } from './Errors/LoxoneAuthError.js';
export { consoleMfaCodeProvider, fileMfaCodeProvider } from './LoxoneMfaCodeProvider.js';
export type { ConsoleMfaCodeProviderOptions, FileMfaCodeProviderOptions, LoxoneMfaCodeProvider, LoxoneMfaCodeRequest } from './LoxoneMfaCodeProvider.js';
export default LoxoneClient;
