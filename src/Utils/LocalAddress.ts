import { BlockList, isIP } from 'node:net';

import { cloudDnsHostname, ipFromCloudDnsHostname, isPrivateIp } from './CloudDnsLookup.js';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
}

/**
 * Checks whether a URL points to the local network: a private or loopback IP address, or a CloudDNS hostname encoding
 * a private IP address. Other hostnames are assumed to be local.
 * @param {URL} url URL to check
 * @returns {boolean} false if the URL points to a public IP address, true otherwise
 */
export function isLocalUrl(url: URL): boolean {
  const hostname = stripBrackets(url.hostname);
  const address = isIP(hostname) ? hostname : ipFromCloudDnsHostname(hostname);
  if (!address) return true;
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
