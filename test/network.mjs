import { NodeNetworkAdapter } from '../dist/Services/NetworkAdapter.js';

/**
 * Error thrown by a lookup of an unknown hostname, as by dns.lookup
 * @param {string} hostname hostname that did not resolve
 * @returns {Error} the error, with code ENOTFOUND
 */
export const notFound = (hostname) => Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname });

/**
 * Creates a network adapter that never touches the real network: hostnames resolve via `hosts`, requests are answered
 * by `fetch`, and opening a websocket throws. Every method is a mock, so calls can be inspected via `.mock.calls`.
 * @param {import('node:test').TestContext} t test context
 * @param {{ hosts?: Record<string, string>, fetch?: (url: URL, options?: object) => Promise<Response> }} [options] hostname to IP address table and request handler
 * @returns {NodeNetworkAdapter} the adapter, to pass as the networkAdapter client option
 */
export function fakeNetwork(t, { hosts = {}, fetch = async (url) => Promise.reject(new Error(`Unexpected request to ${url.href}`)) } = {}) {
  const network = new NodeNetworkAdapter();
  t.mock.method(network, 'lookup', async (hostname) =>
    hostname in hosts ? Promise.resolve({ address: hosts[hostname], family: hosts[hostname].includes(':') ? 6 : 4 }) : Promise.reject(notFound(hostname)),
  );
  t.mock.method(network, 'fetch', fetch);
  t.mock.method(network, 'openWebSocket', (url) => {
    throw new Error(`Unexpected websocket to ${url.href}`);
  });
  return network;
}

/**
 * Answers every request with a Miniserver style JSON response, e.g. of jdev/cfg/apiKey
 * @param {object} value value of the LL response, sent as a single quoted JSON string like the Miniserver does
 * @returns {() => Promise<Response>} the fetch implementation
 */
export const answerLL = (value) => async () => Promise.resolve(Response.json({ LL: { Code: '200', value: JSON.stringify(value).replaceAll('"', "'") } }));
