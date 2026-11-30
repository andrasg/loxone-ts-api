import { isIP } from 'node:net';

import type { NetworkAdapter } from './NetworkAdapter.js';

// 12 hex digits, optionally separated by ':' or '-' (Loxone serial numbers are usually unseparated)
const MAC_ADDRESS_PATTERN = /^(?:[0-9a-f]{2}[:-]?){5}[0-9a-f]{2}$/i;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

const REMOTE_CONNECT_LOOKUP_URL = 'https://connect.loxonecloud.com/getip';
const REMOTE_CONNECT_STATUS_MESSAGES: Record<number, string> = {
  400: 'Invalid serial format or missing serial number',
  404: 'Serial not found or no working relay available',
  500: 'Remote Connect internal server error',
  504: 'Miniserver is configured but not connected to a Loxone relay',
};

// CloudDNS answer codes other than 200, for Miniservers using port forwarding instead of a Remote Connect relay
const CLOUD_DNS_CODE_MESSAGES: Record<number, string> = {
  403: 'Miniserver is not registered with Loxone, CloudDNS disabled',
  405: 'Miniserver not reporting to CloudDNS',
  409: 'Unsecure password in place, external access blocked',
  412: 'Port not opened',
  418: 'Denied',
  481: 'Miniserver could not connect to the Remote Connect service',
  482: 'Miniserver connection via Remote Connect was aborted due to a timeout',
  483: 'Miniserver makes a scheduled restart',
};

type AddressType = 'mac' | 'ip' | 'url' | 'hostname';

interface RemoteConnectAnswer {
  url?: unknown;
  Code?: unknown;
  IP?: unknown;
  PortOpen?: unknown;
  IPHTTPS?: unknown;
  PortOpenHTTPS?: unknown;
}

/**
 * Determines how the configured address should be interpreted.
 * @param {string} address The configured Miniserver address
 * @returns {AddressType} The detected address type
 */
function classifyAddress(address: string): AddressType {
  const trimmedAddress = address.trim();
  if (URL_SCHEME_PATTERN.test(trimmedAddress)) return 'url';
  if (MAC_ADDRESS_PATTERN.test(trimmedAddress)) return 'mac';
  if (isIP(trimmedAddress) !== 0) return 'ip';
  return 'hostname';
}

/**
 * Normalizes a MAC address / Miniserver serial number to uppercase hex without separators.
 * @param {string} macAddress The MAC address to normalize
 * @returns {string} The normalized MAC address
 */
function normalizeMacAddress(macAddress: string): string {
  return macAddress.trim().replaceAll(/[:-]/g, '').toUpperCase();
}

/**
 * Builds the URL from a CloudDNS answer, preferring https via the CloudDNS hostname built from IPHTTPS.
 * @param {RemoteConnectAnswer} answer The CloudDNS answer
 * @param {string} serialNumber The normalized serial number
 * @returns {string | undefined} The URL, or undefined if no open port is reported
 */
function cloudDnsAnswerUrl(answer: RemoteConnectAnswer, serialNumber: string): string | undefined {
  if (answer.PortOpenHTTPS === true && typeof answer.IPHTTPS === 'string') {
    const { hostname, port } = new URL(`https://${answer.IPHTTPS}`);
    const cleanedIp = hostname.replace(/^\[|\]$/g, '').replaceAll(/[.:]/g, '-');
    return `https://${cleanedIp}.${serialNumber}.dyndns.loxonecloud.com${port ? `:${port}` : ''}`;
  }
  if (answer.PortOpen === true && typeof answer.IP === 'string') {
    return `http://${answer.IP}`;
  }
  return undefined;
}

/**
 * Resolves a Miniserver serial number (MAC address) to a publicly reachable URL using Loxone Remote Connect, or
 * CloudDNS for Miniservers using port forwarding.
 * @param {string} macAddress The Miniserver serial number / MAC address
 * @param {NetworkAdapter} network The network adapter querying Remote Connect
 * @returns {Promise<URL>} The base URL to use for the Miniserver
 */
async function resolveRemoteConnectUrl(macAddress: string, network: NetworkAdapter): Promise<URL> {
  const serialNumber = normalizeMacAddress(macAddress);
  const lookupUrl = new URL(REMOTE_CONNECT_LOOKUP_URL);
  lookupUrl.searchParams.set('snr', serialNumber);
  lookupUrl.searchParams.set('json', 'true');

  let response: Response;
  try {
    response = await network.fetch(lookupUrl);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`Remote Connect lookup for serial '${serialNumber}' failed: ${reason}`, {
      cause: error,
    });
  }

  if (!response.ok) {
    const reason = REMOTE_CONNECT_STATUS_MESSAGES[response.status] ?? 'Unexpected response';
    throw new Error(`Remote Connect lookup for serial '${serialNumber}' failed: ${reason} (${response.status})`);
  }

  const payload: unknown = await response.json().catch(() => null);
  if (typeof payload !== 'object' || payload === null) {
    throw new Error(`Remote Connect lookup for serial '${serialNumber}' returned an unexpected response`);
  }
  const answer: RemoteConnectAnswer = payload;
  let url = typeof answer.url === 'string' ? answer.url : undefined;
  if (url === undefined) {
    if (answer.Code !== 200) {
      const reason = (typeof answer.Code === 'number' ? CLOUD_DNS_CODE_MESSAGES[answer.Code] : undefined) ?? 'Unexpected response';
      throw new Error(`Remote Connect lookup for serial '${serialNumber}' failed: ${reason} (${String(answer.Code)})`);
    }
    url = cloudDnsAnswerUrl(answer, serialNumber);
    if (url === undefined) {
      throw new Error(`Remote Connect lookup for serial '${serialNumber}' failed: CloudDNS reports no open port`);
    }
  }

  const resolvedUrl = URL.parse(url);
  if (!resolvedUrl || (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:')) {
    throw new Error(`Remote Connect lookup for serial '${serialNumber}' returned an invalid url '${url}'`);
  }

  return resolvedUrl;
}

/**
 * Resolves the configured address into an http(s) base URL.
 * MAC addresses are resolved via Remote Connect or CloudDNS, IPs and hostnames default to http, URLs are used as-is.
 * @param {string} address The configured Miniserver address
 * @param {NetworkAdapter} network The network adapter querying Remote Connect
 * @returns {Promise<URL>} The resolved base URL
 */
async function resolveBaseUrl(address: string, network: NetworkAdapter): Promise<URL> {
  const trimmedAddress = address.trim().replace(/\/+$/, ''); // remove trailing slashes
  if (trimmedAddress === '') {
    throw new Error('Address must not be empty');
  }

  const addressType = classifyAddress(trimmedAddress);

  switch (addressType) {
    case 'ip':
    case 'hostname':
      return new URL(`http://${trimmedAddress}`);
    case 'url':
      return new URL(trimmedAddress);
    case 'mac':
      return resolveRemoteConnectUrl(trimmedAddress, network);
    default:
      throw new Error(`Unsupported address type'`);
  }
}

export { classifyAddress, normalizeMacAddress, resolveBaseUrl, resolveRemoteConnectUrl };
export type { AddressType };
