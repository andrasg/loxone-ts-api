import { EventEmitter } from 'node:events';

import { type AnsiLogger, GREY } from 'node-ansi-logger';
import { WebSocket } from 'ws';

import type LoxoneDayTimerEvent from '../Events/LoxoneDayTimerEvent.js';
import type { StateResolver } from '../Events/LoxoneStateEvent.js';
import type LoxoneTextEvent from '../Events/LoxoneTextEvent.js';
import type LoxoneValueEvent from '../Events/LoxoneValueEvent.js';
import type LoxoneWeatherEvent from '../Events/LoxoneWeatherEvent.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { cloudDnsLookup } from '../Utils/CloudDnsLookup.js';
import { describeError } from '../Utils/ErrorFormatter.js';
import { maskEnc } from '../Utils/Masker.js';
import FileMessage from '../WebSocketMessages/FileMessage.js';
import MessageType from '../WebSocketMessages/MessageType.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import CommandChannel, { commandKeys } from './CommandChannel.js';
import type CommandEncryption from './CommandEncryption.js';
import MessageDecoder from './MessageDecoder.js';

const KEEPALIVE_INTERVAL_MS = 15000;
const KEEPALIVE_COMMAND_TIMEOUT_MS = 5000;

/** The messages received on the websocket that are not responses to commands */
export interface MessageEvents {
  textMessage: [text: TextMessage];
  fileMessage: [file: FileMessage];
  valueEvents: [events: LoxoneValueEvent[]];
  textEvents: [events: LoxoneTextEvent[]];
  dayTimerEvents: [events: LoxoneDayTimerEvent[]];
  weatherEvents: [events: LoxoneWeatherEvent[]];
}

export const MESSAGE_EVENTS = ['textMessage', 'fileMessage', 'valueEvents', 'textEvents', 'dayTimerEvents', 'weatherEvents'] as const satisfies (keyof MessageEvents)[];

export interface WebSocketTransportEvents extends MessageEvents {
  /** Emitted once, when the websocket is closed by either side or fails */
  close: [reason: string];
}

export interface OpenOptions {
  /** Time in milliseconds the websocket has to open in */
  handshakeTimeout?: number;
  /** Closes the websocket, also while it is opening */
  signal?: AbortSignal;
}

/**
 * A single websocket to the Miniserver: sends commands and resolves them with their responses, emits the other
 * messages. It is opened once and closed once, a new transport is needed to connect again.
 */
class WebSocketTransport extends EventEmitter<WebSocketTransportEvents> {
  private ws: WebSocket | undefined;
  private closed = false;
  // rejects the pending open() call when the transport is closed while opening
  private rejectOpening: ((error: unknown) => void) | undefined;
  private readonly decoder: MessageDecoder;
  private readonly commands = new CommandChannel();
  // set after exchanging the session key of this websocket
  private commandEncryption: CommandEncryption | undefined;
  private keepAliveInterval: NodeJS.Timeout | undefined;

  constructor(
    private readonly log: AnsiLogger,
    private readonly commandTimeout: number,
    private readonly messageLog: boolean,
    private readonly network: NetworkAdapter,
    resolveState?: StateResolver,
  ) {
    super();
    this.decoder = new MessageDecoder(resolveState);
  }

  /**
   * Whether the transport was closed
   * @returns {boolean} true once closed, also if it failed to open
   */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Opens the websocket. On failure or abort the transport is closed.
   * @param {URL} baseUrl Base URL of the Miniserver
   * @param {OpenOptions} [options] (optional) handshake timeout and abort signal
   * @returns {Promise<void>} resolves when the websocket is open
   */
  async open(baseUrl: URL, { handshakeTimeout, signal }: OpenOptions = {}): Promise<void> {
    if (this.ws || this.closed) throw new Error('A websocket transport can only be opened once');
    const wsUrl = new URL('ws/rfc6455', baseUrl);
    wsUrl.protocol = baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const lookup = await cloudDnsLookup(baseUrl, this.network, this.log);
    if (signal?.aborted) {
      this.close('Connecting aborted');
      throw signal.reason;
    }
    if (this.closed) throw new Error('The websocket transport was closed while opening');

    const { promise, resolve, reject }: PromiseWithResolvers<void> = Promise.withResolvers();
    this.rejectOpening = reject;
    const onAbort = (): void => {
      reject(signal?.reason);
      this.close('Connecting aborted');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const ws = this.network.openWebSocket(wsUrl, 'remotecontrol', { lookup, handshakeTimeout });
    this.ws = ws;
    ws.once('open', () => resolve());
    ws.on('close', (code: number, reason: Buffer) => this.close(`Closed with code ${code}, reason: ${reason.toString('utf8')}`));
    ws.on('error', (error: Error) => this.close(`Closed with error: ${error.message}`, error));
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => this.handleMessage(data, isBinary));
    try {
      await promise;
    } finally {
      this.rejectOpening = undefined;
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Closes the websocket and rejects the pending commands. Emits "close" the first time it is called.
   * @param {string} reason The reason
   * @param {Error} [cause] (optional) the error that closed the websocket
   */
  close(reason: string, cause?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stopKeepAlive();
    this.commands.rejectAll(reason);
    this.decoder.reset();
    const ws = this.ws;
    if (ws) {
      ws.removeAllListeners();
      // ws emits "error" when it is closed while still connecting, which would be unhandled otherwise
      ws.on('error', () => {
        /* ignored */
      });
      if (ws.readyState !== WebSocket.CLOSED) ws.close();
    }
    this.rejectOpening?.(new Error(reason, { cause }));
    this.emit('close', reason);
  }

  /**
   * Sets the encryption of the commands sent with encrypt = true, after its session key was exchanged
   * @param {CommandEncryption} encryption The command encryption of this websocket
   */
  setCommandEncryption(encryption: CommandEncryption): void {
    this.commandEncryption = encryption;
  }

  /** Sends keepalive periodically, closing the websocket when the Miniserver stops answering */
  startKeepAlive(): void {
    if (this.keepAliveInterval || this.closed) return;
    this.keepAliveInterval = setInterval(() => {
      void this.sendKeepAlive();
    }, KEEPALIVE_INTERVAL_MS);
  }

  private async sendKeepAlive(): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      await this.sendUnencryptedTextCommand('keepalive', KEEPALIVE_COMMAND_TIMEOUT_MS);
    } catch (error: unknown) {
      if (this.closed) return;
      this.log.error('Keepalive command failed or timed out, disconnecting', error);
      this.close('Keepalive command failed or timed out');
    }
  }

  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = undefined;
    }
  }

  /**
   * Handles a websocket message. A message that cannot be decoded closes the websocket, as the messages following it
   * cannot be decoded reliably either.
   * @param {WebSocket.RawData} data The message data
   * @param {boolean} isBinary Whether the message is binary
   */
  handleMessage(data: WebSocket.RawData, isBinary: boolean): void {
    try {
      this.dispatch(data, isBinary);
    } catch (error: unknown) {
      this.log.error(`Could not decode message, closing the connection: ${describeError(error)}`, error);
      this.close(`Could not decode message: ${describeError(error)}`);
    }
  }

  private dispatch(data: WebSocket.RawData, isBinary: boolean): void {
    const message = this.decoder.decode(data, isBinary);
    switch (message.kind) {
      case 'header':
        // a keepalive header is the response to the keepalive command
        if (message.header.messageType === MessageType.KEEPALIVE) this.commands.resolve('keepalive', message.header);
        break;
      case 'text': {
        const textMessage = message.message;
        const isResponse = !!textMessage.control && this.commands.resolve(textMessage.control, textMessage);
        this.logReceived('text', isResponse, textMessage);
        if (!isResponse) this.emit('textMessage', textMessage);
        break;
      }
      case 'file': {
        let response: FileMessage | undefined;
        const unrequested = this.commands.resolveFile((filename) => {
          response = new FileMessage(message.data, message.isBinary, filename);
          return response;
        });
        if (unrequested) {
          this.logReceived('file', false, unrequested);
          this.emit('fileMessage', unrequested);
        } else if (response) this.logReceived('file', true, response);
        break;
      }
      case 'valueEvents':
        this.emit('valueEvents', message.events);
        break;
      case 'textEvents':
        this.emit('textEvents', message.events);
        break;
      case 'dayTimerEvents':
        this.emit('dayTimerEvents', message.events);
        break;
      case 'weatherEvents':
        this.emit('weatherEvents', message.events);
        break;
      default:
        this.log.error(`Received unexpected message type ${message.messageType}`);
        break;
    }
  }

  private logReceived(kind: 'text' | 'file', isResponse: boolean, received: TextMessage | FileMessage): void {
    if (!this.messageLog) return;
    const source = isResponse ? ' response' : '';
    this.log.info(`  Received ${kind} message${source}: ${received.toString()}`);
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
    if (this.closed || ws?.readyState !== WebSocket.OPEN) {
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
}

export default WebSocketTransport;
