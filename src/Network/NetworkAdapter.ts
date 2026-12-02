import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import { get } from 'node:https';
import type { LookupFunction } from 'node:net';

import { type ClientOptions, WebSocket } from 'ws';

/** Options for {@link NetworkAdapter.fetch} */
interface NetworkFetchOptions {
  /** Resolves the hostname instead of DNS, e.g. to connect to the IP address encoded in a CloudDNS hostname */
  lookup?: LookupFunction;
  /** Aborts the request */
  signal?: AbortSignal;
}

/** Options for {@link NetworkAdapter.openWebSocket} */
interface NetworkWebSocketOptions {
  /** Resolves the hostname instead of DNS, e.g. to connect to the IP address encoded in a CloudDNS hostname */
  lookup?: LookupFunction;
  /** Time in milliseconds the opening handshake has to complete in */
  handshakeTimeout?: number;
}

/**
 * All DNS lookups, http(s) requests and websocket connections of the client go through this adapter, which allows
 * replacing the network, e.g. in tests.
 */
interface NetworkAdapter {
  /**
   * Resolves a hostname to an IP address
   * @param {string} hostname hostname to resolve
   * @returns {Promise<LookupAddress>} the first address, rejects when the hostname does not resolve
   */
  lookup(hostname: string): Promise<LookupAddress>;
  /**
   * Sends a GET request
   * @param {URL} url URL to fetch
   * @param {NetworkFetchOptions} [options] request options
   * @returns {Promise<Response>} the response
   */
  fetch(url: URL, options?: NetworkFetchOptions): Promise<Response>;
  /**
   * Opens a websocket connection
   * @param {URL} url ws: or wss: URL to connect to
   * @param {string} protocol websocket subprotocol
   * @param {NetworkWebSocketOptions} [options] connection options
   * @returns {WebSocket} the websocket, which emits "open" once connected
   */
  openWebSocket(url: URL, protocol: string, options?: NetworkWebSocketOptions): WebSocket;
}

/**
 * Time in milliseconds the connection may stay open after the closing handshake. The Miniserver sometimes answers a
 * close frame, or sends one e.g. after killtoken, without closing the TCP connection, and the "close" event is only
 * emitted when it is closed: after 30 seconds by default.
 */
const CLOSE_TIMEOUT = 1000;

/** Network adapter using Node.js DNS, fetch, https and the ws package */
class NodeNetworkAdapter implements NetworkAdapter {
  async lookup(hostname: string): Promise<LookupAddress> {
    return dns.lookup(hostname);
  }

  async fetch(url: URL, options: NetworkFetchOptions = {}): Promise<Response> {
    const { lookup, signal } = options;
    // fetch does not support a lookup override, https.get does
    if (!lookup) return fetch(url, { signal });
    return new Promise((resolve, reject) => {
      get(url, { lookup, signal }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, statusText: response.statusMessage })));
        response.on('error', reject);
      }).on('error', reject);
    });
  }

  openWebSocket(url: URL, protocol: string, options: NetworkWebSocketOptions = {}): WebSocket {
    const { lookup, handshakeTimeout } = options;
    // closeTimeout is supported by ws, but missing from @types/ws
    const wsOptions: ClientOptions & { closeTimeout: number } = {
      closeTimeout: CLOSE_TIMEOUT,
      ...(lookup && { lookup }),
      ...(handshakeTimeout && { handshakeTimeout }),
    };
    return new WebSocket(url, protocol, wsOptions);
  }
}

export { NodeNetworkAdapter };
export type { NetworkAdapter, NetworkFetchOptions, NetworkWebSocketOptions };
