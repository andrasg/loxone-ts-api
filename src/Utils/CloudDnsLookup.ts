import { isIP, type LookupFunction } from 'node:net';

import type { AnsiLogger } from 'node-ansi-logger';

import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { ipFromCloudDnsHostname, isCloudDnsHostname, isPrivateIp } from './LocalAddress.js';

/**
 * Returns a lookup override for an https CloudDNS URL of a private address whose hostname does not resolve, because
 * DNS rebind protection drops answers with private addresses. The connection then goes to the IP address encoded in the
 * hostname, while TLS still verifies the certificate against the hostname.
 * @param {URL} url URL to connect to
 * @param {NetworkAdapter} network network adapter resolving the hostname
 * @param {AnsiLogger} [log] logger noting when the override is used
 * @returns {Promise<LookupFunction | undefined>} the lookup override, or undefined if regular DNS should be used
 */
export async function cloudDnsLookup(url: URL, network: NetworkAdapter, log?: AnsiLogger): Promise<LookupFunction | undefined> {
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') return undefined;
  const hostname = url.hostname.toLowerCase();
  if (!isCloudDnsHostname(hostname)) return undefined;

  try {
    await network.lookup(hostname);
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
 * Fetches a URL, using the lookup override of {@link cloudDnsLookup} when needed.
 * @param {URL} url URL to fetch
 * @param {NetworkAdapter} network network adapter sending the request
 * @param {AnsiLogger} [log] logger noting when the override is used
 * @param {AbortSignal} [signal] aborts the request
 * @returns {Promise<Response>} the response
 */
export async function cloudDnsFetch(url: URL, network: NetworkAdapter, log?: AnsiLogger, signal?: AbortSignal): Promise<Response> {
  const lookup = await cloudDnsLookup(url, network, log);
  signal?.throwIfAborted();
  return network.fetch(url, lookup || signal ? { ...(lookup && { lookup }), ...(signal && { signal }) } : undefined);
}
