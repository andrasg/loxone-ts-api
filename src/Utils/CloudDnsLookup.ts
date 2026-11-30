import dns from 'node:dns/promises';
import { get } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

import type { AnsiLogger } from 'node-ansi-logger';

import { ipFromCloudDnsHostname, isCloudDnsHostname, isPrivateIp } from './LocalAddress.js';

/**
 * Returns a lookup override for an https CloudDNS URL of a private address whose hostname does not resolve, because
 * DNS rebind protection drops answers with private addresses. The connection then goes to the IP address encoded in the
 * hostname, while TLS still verifies the certificate against the hostname.
 * @param {URL} url URL to connect to
 * @param {AnsiLogger} [log] logger noting when the override is used
 * @returns {Promise<LookupFunction | undefined>} the lookup override, or undefined if regular DNS should be used
 */
export async function cloudDnsLookup(url: URL, log?: AnsiLogger): Promise<LookupFunction | undefined> {
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') return undefined;
  const hostname = url.hostname.toLowerCase();
  if (!isCloudDnsHostname(hostname)) return undefined;

  try {
    await dns.lookup(hostname);
    return undefined;
  } catch (error: unknown) {
    const address = ipFromCloudDnsHostname(hostname);
    if (!address) return undefined;
    if (!isPrivateIp(address)) return undefined;
    const family = isIP(address);
    log?.info(`Could not resolve ${hostname} (${error instanceof Error && 'code' in error ? String(error.code) : 'error'}), connecting to ${address} directly`);
    return (_hostname, options, callback) => {
      if (options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    };
  }
}

/**
 * Fetches a URL, falling back to https.get with the lookup override of {@link cloudDnsLookup} when needed, as fetch
 * does not support a lookup override.
 * @param {URL} url URL to fetch
 * @param {AnsiLogger} [log] logger noting when the override is used
 * @returns {Promise<Response>} the response
 */
export async function cloudDnsFetch(url: URL, log?: AnsiLogger): Promise<Response> {
  const lookup = await cloudDnsLookup(url, log);
  if (!lookup) return fetch(url);
  return new Promise((resolve, reject) => {
    get(url, { lookup }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, statusText: response.statusMessage })));
      response.on('error', reject);
    }).on('error', reject);
  });
}
