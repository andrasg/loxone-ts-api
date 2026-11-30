import EventEmitter from 'node:events';

import { type AnsiLogger, GREY } from 'node-ansi-logger';
import { WebSocket } from 'ws';

import type { StateResolver } from '../LoxoneEvents/LoxoneEnrichableEvent.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { cloudDnsLookup } from '../Utils/CloudDnsLookup.js';
import { maskEnc } from '../Utils/Masker.js';
import FileMessage from '../WebSocketMessages/FileMessage.js';
import MessageType from '../WebSocketMessages/MessageType.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import CommandChannel, { commandKeys } from './CommandChannel.js';
import type CommandEncryption from './CommandEncryption.js';
import MessageDecoder from './MessageDecoder.js';
import type WebSocketConnectionEvents from './WebSocketConnectionEvents.js';

const KEEPALIVE_INTERVAL_MS = 15000;
const KEEPALIVE_COMMAND_TIMEOUT_MS = 5000;

/**
 * The websocket to the Miniserver: sends commands and resolves them with their responses, emits the other messages.
 */
class WebSocketConnection extends EventEmitter {
  private ws: WebSocket | undefined;
  private readonly decoder: MessageDecoder;
  private readonly commands = new CommandChannel();
  // set by the Auth after exchanging the session key of this connection
  private commandEncryption: CommandEncryption | undefined;
  private keepAliveInterval: NodeJS.Timeout | undefined;
  private readonly commandTimeout: number;
  private readonly log: AnsiLogger;
  private readonly messageLog: boolean;
  private readonly network: NetworkAdapter;

  constructor(log: AnsiLogger, commandTimeout: number, messageLog: boolean, network: NetworkAdapter, resolveState?: StateResolver) {
    super();
    this.decoder = new MessageDecoder(resolveState);
    this.commandTimeout = commandTimeout;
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
    const wsUrl = new URL('ws/rfc6455', baseUrl);
    wsUrl.protocol = baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const lookup = await cloudDnsLookup(baseUrl, this.network, this.log);
    const ws = this.network.openWebSocket(wsUrl, 'remotecontrol', { lookup, handshakeTimeout });
    this.ws = ws;
    ws.on('open', () => {
      this.emit('connected');
    });
    ws.on('close', (code: number, reason: Buffer) => {
      this.cleanupAfterDisconnectOrError(`Closed with code ${code}, reason: ${reason.toString('utf8')}`);
    });
    ws.on('error', (error: Error) => {
      this.cleanupAfterDisconnectOrError(`Closed with error: ${error.message}`);
    });
    ws.on('message', this.handleMessage.bind(this));

    return new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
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
    if (this.keepAliveInterval) return;
    // send keepalive periodically; sendUnencryptedTextCommand rejects on timeout
    this.keepAliveInterval = setInterval(() => {
      void this.sendKeepAlive();
    }, KEEPALIVE_INTERVAL_MS);
  }

  private async sendKeepAlive(): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      await this.sendUnencryptedTextCommand('keepalive', KEEPALIVE_COMMAND_TIMEOUT_MS);
    } catch (err) {
      this.log.error('Keepalive command failed or timed out, disconnecting', err);
      this.cleanupAfterDisconnectOrError('Keepalive command failed or timed out');
    }
  }

  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = undefined;
    }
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
    this.stopKeepAlive();
    this.commands.rejectAll(reason);
    this.decoder.reset();
    if (this.ws) {
      this.ws.removeAllListeners();
      if (this.ws.readyState !== WebSocket.CLOSED) {
        this.ws.close();
      }
      this.ws = undefined;
    }
  }

  handleMessage(data: WebSocket.RawData, isBinary: boolean): void {
    const message = this.decoder.decode(data, isBinary);
    switch (message.kind) {
      case 'header':
        // a keepalive header is the response to the keepalive command
        if (message.header.messageType === MessageType.KEEPALIVE && !this.commands.resolve('keepalive', message.header)) {
          this.emit('keepalive', message.header);
        }
        this.emit('header', message.header);
        break;
      case 'text': {
        const textMessage = message.message;
        if (this.messageLog) this.log.info(`  Received text message: ${textMessage.toString()}`);
        if (!textMessage.control || !this.commands.resolve(textMessage.control, textMessage)) {
          this.emit('text_message', textMessage);
        }
        break;
      }
      case 'file': {
        const unrequested = this.commands.resolveFile((filename) => {
          const fileMessage = new FileMessage(message.data, message.isBinary, filename);
          if (this.messageLog) this.log.info(`  Received file message: ${fileMessage.toString()}`);
          return fileMessage;
        });
        if (unrequested) this.emit('file_message', unrequested);
        break;
      }
      case 'event_table_values':
        this.emit('event_table_values', message.events);
        break;
      case 'event_table_text':
        this.emit('event_table_text', message.events);
        break;
      case 'event_table_day_timer':
        this.emit('event_table_day_timer', message.events);
        break;
      case 'event_table_weather':
        this.emit('event_table_weather', message.events);
        break;
      default:
        this.log.error(`Received unexpected message type ${message.messageType}`);
        break;
    }
  }

  async sendEncryptedTextCommand(command: string, timeoutMs: number = this.commandTimeout): Promise<TextMessage> {
    return this.sendCommand<TextMessage>(command, true, timeoutMs);
  }

  async sendUnencryptedTextCommand(command: string, timeoutMs: number = this.commandTimeout): Promise<TextMessage> {
    return this.sendCommand<TextMessage>(command, false, timeoutMs);
  }

  async sendUnencryptedFileCommand(filename: string, timeoutMs: number = this.commandTimeout): Promise<FileMessage> {
    return this.send<FileMessage>('file', filename, false, timeoutMs);
  }

  async sendCommand<T extends FileMessage | TextMessage>(command: string, encrypt = false, timeoutMs: number = this.commandTimeout): Promise<T> {
    return this.send<T>('text', command, encrypt, timeoutMs);
  }

  private async send<T extends FileMessage | TextMessage>(kind: 'text' | 'file', command: string, encrypt: boolean, timeoutMs: number): Promise<T> {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send websocket command, readystate is not open');
    }
    if (encrypt && !this.commandEncryption) {
      throw new Error('Cannot send encrypted websocket command, no command encryption is set up');
    }

    const encryptedCommand = encrypt ? this.commandEncryption?.getEncryptedCommand(command) : undefined;
    // encrypted commands are answered with the decoded encrypted command
    const keys = encryptedCommand ? commandKeys(command, decodeURIComponent(encryptedCommand)) : commandKeys(command);
    return this.commands.request<T>(kind, command, keys, timeoutMs, () => {
      if (encryptedCommand) {
        if (this.messageLog) this.log.info(`Sending encrypted command ${command} ${GREY}(${maskEnc(encryptedCommand)})`);
        ws.send(encryptedCommand);
      } else {
        if (this.messageLog && command !== 'keepalive') this.log.info(`Sending command ${command}`);
        ws.send(command);
      }
    });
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
