import { BlockList, isIP } from 'node:net';

import type { NetworkAdapter } from '../Services/NetworkAdapter.js';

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
 * Checks whether a hostname is a Loxone CloudDNS hostname
 * @param {string} hostname hostname to check
 * @returns {boolean} true if the hostname ends with .dyndns.loxonecloud.com
 */
export function isCloudDnsHostname(hostname: string): boolean {
  return hostname.toLowerCase().endsWith(CLOUD_DNS_SUFFIX);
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

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
}

/**
 * Checks whether a URL points to the local network, i.e. to a private or loopback IP address. The IP address of a
 * CloudDNS hostname is taken from the hostname, other hostnames are resolved via DNS.
 * @param {URL} url URL to check
 * @param {NetworkAdapter} network network adapter resolving hostnames
 * @returns {Promise<boolean>} true if the URL points to a private or loopback IP address, false otherwise, including
 * hostnames that do not resolve
 */
export async function isLocalUrl(url: URL, network: NetworkAdapter): Promise<boolean> {
  const hostname = stripBrackets(url.hostname);
  let address = isIP(hostname) ? hostname : undefined;
  if (!address && isCloudDnsHostname(hostname)) address = ipFromCloudDnsHostname(hostname);
  if (!address) {
    try {
      ({ address } = await network.lookup(hostname));
    } catch {
      return false;
    }
  }
  return isPrivateIp(address) || loopback.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Builds the URL of the local address in the structure file's msInfo.localUrl, e.g. "192.168.1.47" or
 * "192.168.1.47:8080". With https, the IP address is turned into its CloudDNS hostname, which the Miniserver's
 * certificate is valid for, e.g. https://192-168-1-47.{snr}.dyndns.loxonecloud.com.
 * @param {string} localUrl IP address or hostname, with an optional port
 * @param {boolean} https whether to connect via https
 * @param {string} [serialNr] Miniserver serial number, needed to build the CloudDNS hostname
 * @returns {URL | undefined} the local URL, or undefined if localUrl cannot be parsed
 */
export function buildLocalUrl(localUrl: string, https: boolean, serialNr?: string): URL | undefined {
  let parsed: URL;
  try {
    parsed = new URL(`http://${localUrl.trim()}`);
  } catch {
    return undefined;
  }
  if (!https) return new URL(parsed.origin);
  const address = stripBrackets(parsed.hostname);
  const hostname = isIP(address) && serialNr ? cloudDnsHostname(address, serialNr) : parsed.hostname;
  return new URL(`https://${hostname}${parsed.port ? `:${parsed.port}` : ''}`);
}
