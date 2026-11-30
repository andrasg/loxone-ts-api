import EventEmitter from 'node:events';

import { type AnsiLogger, GREY } from 'node-ansi-logger';
import { WebSocket } from 'ws';

import LoxoneDayTimerEvent from '../LoxoneEvents/LoxoneDayTimerEvent.js';
import type { LoxoneEvent, LoxoneEventCtor } from '../LoxoneEvents/LoxoneEvent.js';
import LoxoneTextEvent from '../LoxoneEvents/LoxoneTextEvent.js';
import LoxoneValueEvent from '../LoxoneEvents/LoxoneValueEvent.js';
import LoxoneWeatherEvent from '../LoxoneEvents/LoxoneWeatherEvent.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { cloudDnsLookup } from '../Utils/CloudDnsLookup.js';
import { maskEnc } from '../Utils/Masker.js';
import { rawDataToString } from '../Utils/RawData.js';
import FileMessage from '../WebSocketMessages/FileMessage.js';
import MessageType from '../WebSocketMessages/MessageType.js';
import ParsedHeader from '../WebSocketMessages/ParsedHeader.js';
import TextMessage from '../WebSocketMessages/TextMessage.js';
import type CommandEncryption from './CommandEncryption.js';
import type WebSocketConnectionEvents from './WebSocketConnectionEvents.js';

// Generic pending queue entry for text/file command promises
interface PendingQueueEntry<T extends FileMessage | TextMessage> {
  command: {
    originalCommand: string;
    encryptedCommand: string | undefined;
  };
  encrypted: boolean;
  resolve: (msg: T) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

class WebSocketConnection extends EventEmitter {
  private nextExpectedMessageType: MessageType = MessageType.HEADER;
  private ws: WebSocket | undefined;
  private baseUrl: URL | undefined;
  // set by the Auth after exchanging the session key of this connection
  private commandEncryption: CommandEncryption | undefined;

  // keepalive handling
  private keepAliveInterval: NodeJS.Timeout | undefined;
  private keepAliveEnabled = false;

  // queue of outstanding commands waiting for a text response
  // oxlint-disable-next-line typescript/no-explicit-any
  private commandQueue: PendingQueueEntry<any>[] = [];

  private COMMAND_TIMEOUT: number;
  private KEEPALIVE_INTERVAL_MS = 15000;
  private KEEPALIVE_COMMAND_TIMEOUT_MS = 5000;
  private lastFilenameRequested = '';
  private log: AnsiLogger;
  private messageLog: boolean;
  private network: NetworkAdapter;

  constructor(log: AnsiLogger, commandTimeout: number, messageLog: boolean, network: NetworkAdapter) {
    super();
    this.COMMAND_TIMEOUT = commandTimeout;
    this.log = log;
    this.messageLog = messageLog;
    this.network = network;
  }

  /**
   * Opens the websocket connection
   * @param {URL} baseUrl Base URL of the Miniserver
   * @param {number} [handshakeTimeout] (optional) time in milliseconds the connection has to open in
   * @returns {Promise<void>} resolves when the connection is open
   */
  async connect(baseUrl: URL, handshakeTimeout?: number): Promise<void> {
    this.baseUrl = baseUrl;
    if (!this.baseUrl) {
      throw new Error('Base URL is not set, cannot get public key');
    }
    const wsUrl = new URL('ws/rfc6455', this.baseUrl);
    wsUrl.protocol = this.baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const lookup = await cloudDnsLookup(this.baseUrl, this.network, this.log);
    this.ws = this.network.openWebSocket(wsUrl, 'remotecontrol', { lookup, handshakeTimeout });
    this.ws.on('open', () => {
      this.emit('connected');
    });
    this.ws.on('close', (code: number, reason: Buffer) => {
      this.cleanupAfterDisconnectOrError(`Closed with code ${code}, reason: ${reason.toString('utf8')}`);
    });
    this.ws.on('error', (error: Error) => {
      this.cleanupAfterDisconnectOrError(`Closed with error: ${error.message}`);
    });
    this.ws.on('message', this.handleMessage.bind(this));

    return new Promise((resolve, reject) => {
      this.ws?.on('open', resolve);
      this.ws?.on('error', reject);
    });
  }

  /**
   * Sets the encryption of the commands sent with encrypt = true, after its session key was exchanged
   * @param {CommandEncryption} encryption The command encryption of this connection
   */
  setCommandEncryption(encryption: CommandEncryption): void {
    this.commandEncryption = encryption;
  }

  enableKeepAlive(): void {
    if (this.keepAliveEnabled) return;
    this.keepAliveEnabled = true;

    // send keepalive periodically; rely on sendUnencryptedTextCommand to reject on timeout
    this.keepAliveInterval = setInterval(() => {
      void this.sendKeepAlive();
    }, this.KEEPALIVE_INTERVAL_MS);
  }

  private async sendKeepAlive(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    try {
      // send unencrypted keepalive and wait for response or timeout
      await this.sendUnencryptedTextCommand('keepalive', this.KEEPALIVE_COMMAND_TIMEOUT_MS);
      // if resolved, we'll get a keepalive header handled in handleMessage
    } catch (err) {
      this.log.error('Keepalive command failed or timed out, disconnecting', err);
      // on error (including timeout) perform disconnect procedure
      this.cleanupAfterDisconnectOrError('Keepalive command failed or timed out');
    }
  }

  private stopKeepAlive(): void {
    this.keepAliveEnabled = false;
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = undefined;
    }
  }

  private cleanCommandQueueAndRejectPromises(reason: string): void {
    // Reject all outstanding command promises
    const err = new Error(`Failing pending request because ${reason}`);
    for (const entry of this.commandQueue) {
      try {
        clearTimeout(entry.timer);
        entry.reject(err);
      } catch {
        // ignore individual reject errors
      }
    }
    this.commandQueue = [];
  }

  cleanupAfterDisconnectOrError(reason: string): void {
    // "disconnected" is emitted once per websocket, e.g. not again when disconnecting after the Miniserver closed it
    const wasConnected = this.ws !== undefined;
    this.close(reason);
    if (wasConnected) this.emit('disconnected', reason);
  }

  /**
   * Closes the connection without emitting "disconnected", e.g. when it is closed as part of authenticating
   * @param {string} reason The reason pending commands are rejected with
   */
  close(reason: string): void {
    // stop keepalive timers immediately when intentionally disconnecting
    this.stopKeepAlive();
    this.cleanCommandQueueAndRejectPromises(reason);
    if (this.ws) {
      this.ws.removeAllListeners();
      if (this.ws.readyState !== WebSocket.CLOSED) {
        this.ws.close();
      }
      this.ws = undefined;
    }
  }

  handleMessage(data: WebSocket.RawData, isBinary: boolean): void {
    switch (this.nextExpectedMessageType) {
      case MessageType.HEADER: {
        if (!isBinary) {
          throw new Error('Expected binary data for header');
        }
        const header = ParsedHeader.fromWsMessage(data, isBinary);
        // treat keepalive headers as a keepalive response
        if (header.messageType === MessageType.KEEPALIVE) {
          const idx = this.findCommandQueueEntryIndex('keepalive');
          if (idx === -1) {
            // No matching promise — emit event for consumers
            this.emit('keepalive', header);
          } else {
            const entry = this.commandQueue.splice(idx, 1)[0];
            clearTimeout(entry.timer);
            // resolve the waiting promise with the parsed header
            entry.resolve(header);
          }
        }

        // this.messageLogger.debug(`  Received header with message type ${MessageType[header.messageType]}, estimated = ${header.isEstimated}`);

        this.emit('header', header);
        this.nextExpectedMessageType = header.getNextExpectedMessageType();
        break;
      }
      case MessageType.TEXT: {
        if (isBinary) {
          throw new Error('Expected non-binary data for text');
        }
        const textMessage = new TextMessage(rawDataToString(data));
        if (this.messageLog) this.log.info(`  Received text message: ${textMessage.toString()}`);
        if (!textMessage.control) {
          this.emit('text_message', textMessage);
          this.nextExpectedMessageType = MessageType.HEADER;
          break;
        }
        // Try to find a matching pending command by control
        const idx = this.findCommandQueueEntryIndex(textMessage.control);
        if (idx === -1) {
          // No matching promise — emit event for consumers
          this.emit('text_message', textMessage);
        } else {
          const entry = this.commandQueue.splice(idx, 1)[0];
          clearTimeout(entry.timer);
          // resolve the waiting promise with the parsed TextMessage
          entry.resolve(textMessage);
        }

        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      case MessageType.BINARY_FILE: {
        // TODO: Implement filename handling
        const fileMessage = new FileMessage(data, isBinary, this.lastFilenameRequested);

        if (this.messageLog) this.log.info(`  Received file message: ${fileMessage.toString()}`);
        // Try to find a matching pending command by control
        const idx = this.findCommandQueueEntryIndex(fileMessage.filename);
        if (idx === -1) {
          // No matching promise — emit event for consumers
          this.emit('file_message', fileMessage);
        } else {
          const entry = this.commandQueue.splice(idx, 1)[0];
          clearTimeout(entry.timer);
          // resolve the waiting promise with the parsed FileMessage
          entry.resolve(fileMessage);
        }

        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      case MessageType.ETABLE_VALUES: {
        const events = this.parseEventTables(LoxoneValueEvent, data, isBinary);
        this.emit('event_table_values', events);
        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      case MessageType.ETABLE_TEXT: {
        const events = this.parseEventTables(LoxoneTextEvent, data, isBinary);
        this.emit('event_table_text', events);
        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      case MessageType.ETABLE_DAYTIMER: {
        const events = this.parseEventTables(LoxoneDayTimerEvent, data, isBinary);
        this.emit('event_table_day_timer', events);
        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      case MessageType.ETABLE_WEATHER: {
        const events = this.parseEventTables(LoxoneWeatherEvent, data, isBinary);
        this.emit('event_table_weather', events);
        this.nextExpectedMessageType = MessageType.HEADER;
        break;
      }
      default:
        this.log.error(`Received unexpected message type ${this.nextExpectedMessageType}`);
        break;
    }
  }

  private parseEventTables<T extends LoxoneEvent>(ctorType: LoxoneEventCtor<T>, raw: WebSocket.RawData, isBinary: boolean): T[] {
    if (!isBinary) throw new Error('Expected binary data for event table');
    if (!Buffer.isBuffer(raw)) {
      throw new Error('data is not buffer');
    }

    // loop through raw data
    const items: T[] = [];
    let idx = 0;
    while (idx < raw.length) {
      const event = new ctorType(raw, idx);
      items.push(event);
      idx += event.data_length();
    }
    return items;
  }

  async sendEncryptedTextCommand(command: string, timeoutMs: number = this.COMMAND_TIMEOUT): Promise<TextMessage> {
    return this.sendCommand<TextMessage>(command, true, timeoutMs);
  }

  async sendUnencryptedTextCommand(command: string, timeoutMs: number = this.COMMAND_TIMEOUT): Promise<TextMessage> {
    return this.sendCommand<TextMessage>(command, false, timeoutMs);
  }

  async sendUnencryptedFileCommand(filename: string, timeoutMs: number = this.COMMAND_TIMEOUT): Promise<FileMessage> {
    this.lastFilenameRequested = filename;
    return this.sendCommand<FileMessage>(filename, false, timeoutMs);
  }

  async sendCommand<T extends FileMessage | TextMessage>(command: string, encrypt = false, timeoutMs: number = this.COMMAND_TIMEOUT): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send websocket command, readystate is not open');
    }

    if (encrypt && !this.commandEncryption) {
      throw new Error('Cannot send encrypted websocket command, no command encryption is set up');
    }

    return new Promise<T>((resolve, reject) => {
      // create timeout to reject the promise if no matching text arrives
      const timer = setTimeout(() => {
        // remove from queue if still present
        const i = this.findCommandQueueEntryIndex(command);
        if (i !== -1) this.commandQueue.splice(i, 1);
        reject(new Error(`No answer for command=${command} after ${timeoutMs}ms`));
      }, timeoutMs);

      const commandDefinition = {
        originalCommand: command,
        encryptedCommand: encrypt ? this.commandEncryption?.getEncryptedCommand(command) : undefined,
      };

      // enqueue the pending command
      this.commandQueue.push({
        command: commandDefinition,
        encrypted: encrypt,
        resolve,
        reject,
        timer,
      });

      // finally, send the command string over the websocket
      try {
        if (commandDefinition.encryptedCommand) {
          if (this.messageLog) this.log.info(`Sending encrypted command ${command} ${GREY}(${maskEnc(commandDefinition.encryptedCommand)})`);
          this.ws?.send(commandDefinition.encryptedCommand);
        } else {
          if (command !== 'keepalive') {
            if (this.messageLog) this.log.info(`Sending command ${command}`);
          }
          this.ws?.send(command);
        }
      } catch (err) {
        // remove queue entry & clear timer
        const i = this.findCommandQueueEntryIndex(command);
        if (i !== -1) {
          const entry = this.commandQueue.splice(i, 1)[0];
          clearTimeout(entry.timer);
        }
        reject(err);
      }
    });
  }

  private findCommandQueueEntryIndex(command: string): number {
    const i = this.commandQueue.findIndex((q) => {
      // the Miniserver echoes the command without its query string, e.g. getjwt without "?otp="
      const originalWithoutQuery = q.command.originalCommand.split('?')[0];
      return (
        (q.command.encryptedCommand &&
          // oxlint-disable-next-line typescript/prefer-nullish-coalescing
          decodeURIComponent(q.command.encryptedCommand) === command) ||
        (q.command.encryptedCommand &&
          // oxlint-disable-next-line typescript/prefer-nullish-coalescing
          decodeURIComponent(q.command.encryptedCommand).replace('jdev', 'dev') === command) ||
        q.command.originalCommand === command ||
        q.command.originalCommand.replace('jdev', 'dev') === command ||
        originalWithoutQuery === command ||
        originalWithoutQuery.replace('jdev', 'dev') === command
      );
    });
    return i;
  }

  override on<K extends keyof WebSocketConnectionEvents>(event: K, listener: WebSocketConnectionEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.on(event, listener as (...args: any[]) => void);
  }

  override once<K extends keyof WebSocketConnectionEvents>(event: K, listener: WebSocketConnectionEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.once(event, listener as (...args: any[]) => void);
  }

  override off<K extends keyof WebSocketConnectionEvents>(event: K, listener: WebSocketConnectionEvents[K]): this {
    // oxlint-disable-next-line typescript/no-explicit-any
    return super.off(event, listener as (...args: any[]) => void);
  }

  override emit<K extends keyof WebSocketConnectionEvents>(event: K, ...args: Parameters<WebSocketConnectionEvents[K]>): boolean {
    return super.emit(event, ...args);
  }
}

export default WebSocketConnection;
