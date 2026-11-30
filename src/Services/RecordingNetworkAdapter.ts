import type { LookupAddress } from 'node:dns';
import { appendFileSync } from 'node:fs';
import type { LookupFunction } from 'node:net';

import type { WebSocket } from 'ws';

import { type NetworkAdapter, type NetworkFetchOptions, type NetworkWebSocketOptions, NodeNetworkAdapter } from './NetworkAdapter.js';

/** Recorded error */
interface RecordedError {
  message: string;
  code?: string;
}

/** Recorded data, UTF-8 text when it decodes losslessly, base64 otherwise */
interface RecordedData {
  encoding: 'utf8' | 'base64';
  data: string;
}

/** One recorded network interaction */
type RecordedInteraction =
  | { type: 'lookup'; hostname: string; address?: string; family?: number; error?: RecordedError }
  | { type: 'lookupOverride'; hostname: string; address?: string | LookupAddress[]; family?: number; error?: RecordedError }
  | {
      type: 'fetch';
      url: string;
      lookupOverride: boolean;
      status?: number;
      statusText?: string;
      headers?: Record<string, string>;
      body?: RecordedData;
      error?: RecordedError;
    }
  | { type: 'wsOpen'; socket: number; url: string; protocol: string; lookupOverride: boolean }
  | { type: 'wsSend'; socket: number; message: RecordedData }
  | { type: 'wsEvent'; socket: number; event: 'open' }
  | { type: 'wsEvent'; socket: number; event: 'message'; binary: boolean; message: RecordedData }
  | { type: 'wsEvent'; socket: number; event: 'close'; code: number; reason: string }
  | { type: 'wsEvent'; socket: number; event: 'error'; error: RecordedError };

/** Recorded network interaction, `t` is the time in milliseconds since the recorder was created */
type RecordedEntry = { t: number } & RecordedInteraction;

/** Options of {@link RecordingNetworkAdapter} */
interface RecordingNetworkAdapterOptions {
  /** File every entry is appended to as a line of JSON, as soon as it is recorded */
  file?: string;
}

const errorCode = (error: unknown): string | undefined => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined);

const toError = (error: unknown): RecordedError => {
  if (!(error instanceof Error)) return { message: String(error) };
  const code = errorCode(error) ?? errorCode(error.cause);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return { message: `${error.message}${cause}`, ...(code && { code }) };
};

const toData = (data: Buffer): RecordedData => {
  const text = data.toString('utf8');
  return Buffer.from(text, 'utf8').equals(data) ? { encoding: 'utf8', data: text } : { encoding: 'base64', data: data.toString('base64') };
};

const toBuffer = (data: unknown): Buffer => {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data.map(toBuffer));
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data));
};

/**
 * Network adapter passing everything to another adapter, the real network by default, while recording all DNS
 * lookups, http(s) requests and responses, and websocket messages in both directions, e.g. to write mocks from real
 * Miniserver interactions. Recordings are not sanitized: they contain credential hashes, tokens and keys.
 * @internal
 */
class RecordingNetworkAdapter implements NetworkAdapter {
  readonly entries: RecordedEntry[] = [];
  private readonly started = Date.now();
  private sockets = 0;

  /**
   * @param {NetworkAdapter} [network] adapter to pass calls to, defaults to the real network
   * @param {RecordingNetworkAdapterOptions} [options] recording options
   */
  constructor(
    private readonly network: NetworkAdapter = new NodeNetworkAdapter(),
    private readonly options: RecordingNetworkAdapterOptions = {},
  ) {}

  async lookup(hostname: string): Promise<LookupAddress> {
    try {
      const result = await this.network.lookup(hostname);
      this.record({ type: 'lookup', hostname, address: result.address, family: result.family });
      return result;
    } catch (error: unknown) {
      this.record({ type: 'lookup', hostname, error: toError(error) });
      throw error;
    }
  }

  async fetch(url: URL, options: NetworkFetchOptions = {}): Promise<Response> {
    const lookupOverride = options.lookup !== undefined;
    try {
      const response = await this.network.fetch(url, { ...options, ...(options.lookup && { lookup: this.recordLookup(options.lookup) }) });
      const body = Buffer.from(await response.clone().arrayBuffer());
      this.record({
        type: 'fetch',
        url: url.href,
        lookupOverride,
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: toData(body),
      });
      return response;
    } catch (error: unknown) {
      this.record({ type: 'fetch', url: url.href, lookupOverride, error: toError(error) });
      throw error;
    }
  }

  openWebSocket(url: URL, protocol: string, options: NetworkWebSocketOptions = {}): WebSocket {
    const socket = ++this.sockets;
    this.record({ type: 'wsOpen', socket, url: url.href, protocol, lookupOverride: options.lookup !== undefined });
    const ws = this.network.openWebSocket(url, protocol, { ...options, ...(options.lookup && { lookup: this.recordLookup(options.lookup) }) });

    // emit is wrapped instead of adding listeners, so events are recorded also after the client removes its listeners
    const emit = ws.emit.bind(ws);
    const send = ws.send.bind(ws);
    ws.emit = (event: string | symbol, ...args: unknown[]): boolean => {
      if (event === 'open') this.record({ type: 'wsEvent', socket, event });
      else if (event === 'message') this.record({ type: 'wsEvent', socket, event, binary: Boolean(args[1]), message: toData(toBuffer(args[0])) });
      else if (event === 'close') this.record({ type: 'wsEvent', socket, event, code: Number(args[0]), reason: toBuffer(args[1] ?? '').toString() });
      else if (event === 'error') this.record({ type: 'wsEvent', socket, event, error: toError(args[0]) });
      return Reflect.apply(emit, undefined, [event, ...args]);
    };
    ws.send = (data: Parameters<WebSocket['send']>[0], ...args: unknown[]): void => {
      this.record({ type: 'wsSend', socket, message: toData(toBuffer(data)) });
      Reflect.apply(send, undefined, [data, ...args]);
    };
    return ws;
  }

  private recordLookup(lookup: LookupFunction): LookupFunction {
    return (hostname, options, callback) => {
      lookup(hostname, options, (error, address, family) => {
        this.record({ type: 'lookupOverride', hostname, ...(error ? { error: toError(error) } : { address, family }) });
        callback(error, address, family);
      });
    };
  }

  private record(entry: RecordedInteraction): void {
    const recorded: RecordedEntry = { t: Date.now() - this.started, ...entry };
    this.entries.push(recorded);
    if (this.options.file) appendFileSync(this.options.file, `${JSON.stringify(recorded)}\n`);
  }
}

export { RecordingNetworkAdapter };
export type { RecordedData, RecordedEntry, RecordedError, RecordedInteraction, RecordingNetworkAdapterOptions };
