import dns from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

import type { AnsiLogger } from 'node-ansi-logger';

const CLOUD_DNS_SUFFIX = '.dyndns.loxonecloud.com';

// private ranges that DNS rebind protection typically drops, link-local IPv6 is left out as it needs a zone to connect
const privateRanges = new BlockList();
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4');
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4');
privateRanges.addSubnet('169.254.0.0', 16, 'ipv4');
privateRanges.addSubnet('fc00::', 7, 'ipv6');

/**
 * Checks whether an IP address is in a private range: 10/8, 172.16/12, 192.168/16, 169.254/16 or fc00::/7
 * @param {string} address IP address
 * @returns {boolean} true for a private IP address, false for public ones and anything that is not an IP address
 */
export function isPrivateIp(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return privateRanges.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Builds the Loxone CloudDNS hostname of an IP address, which the Miniserver's certificate is valid for,
 * e.g. 192-168-1-47.{snr}.dyndns.loxonecloud.com
 * @param {string} address IP address
 * @param {string} serialNr Miniserver serial number, with or without colons
 * @returns {string} the CloudDNS hostname
 */
export function cloudDnsHostname(address: string, serialNr: string): string {
  return `${address.replaceAll(/[.:]/g, '-')}.${serialNr.replaceAll(':', '').toUpperCase()}${CLOUD_DNS_SUFFIX}`;
}

/**
 * Extracts the IP address encoded in the first label of a Loxone CloudDNS hostname,
 * e.g. 192-168-1-47.{snr}.dyndns.loxonecloud.com or 2001-db8-1c16-d74a--1.{snr}.dyndns.loxonecloud.com.
 * @param {string} hostname CloudDNS hostname
 * @returns {string | undefined} the IP address, or undefined if the first label is not an encoded IP address
 */
export function ipFromCloudDnsHostname(hostname: string): string | undefined {
  const label = hostname.split('.')[0];
  const ipv4 = label.replaceAll('-', '.');
  if (isIP(ipv4) === 4) return ipv4;
  const ipv6 = label.replaceAll('-', ':');
  if (isIP(ipv6) === 6) return ipv6;
  return undefined;
}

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
  if (!hostname.endsWith(CLOUD_DNS_SUFFIX)) return undefined;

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
