import type { AnsiLogger } from 'node-ansi-logger';

import { UnsupportedFirmwareError } from '../Errors/UnsupportedFirmwareError.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { cloudDnsFetch } from '../Utils/CloudDnsLookup.js';

/** What the Miniserver reports about itself in jdev/cfg/apiKey, before authenticating */
export interface MiniserverInfo {
  version: string;
  // supports https, commands do not need to be encrypted
  isGen2: boolean;
  // the client is in the Miniserver's subnet, undefined if not reported
  isLocal: boolean | undefined;
  serialNr: string;
}

/**
 * Gets the Miniserver info and checks the firmware is supported
 * @param {URL} baseUrl Base URL of the Miniserver
 * @param {NetworkAdapter} network The network adapter
 * @param {AnsiLogger} log The logger
 * @param {AbortSignal} [signal] aborts the request
 * @returns {Promise<MiniserverInfo>} the Miniserver info
 * @throws {UnsupportedFirmwareError} If the firmware is older than 11.2
 */
export async function fetchMiniserverInfo(baseUrl: URL, network: NetworkAdapter, log: AnsiLogger, signal?: AbortSignal): Promise<MiniserverInfo> {
  const response = await cloudDnsFetch(new URL('jdev/cfg/apiKey', baseUrl), network, log, signal);
  if (response.status === 503) {
    throw new Error('Miniserver is rebooting');
  }
  if (!response.ok) {
    log.error(`Failed to check version: ${response.status}`, response);
    throw new Error(`Failed to check version: ${response.status}`);
  }
  // oxlint-disable-next-line typescript/no-explicit-any
  const data: any = await response.json();

  if (data.LL?.Code !== '200') {
    log.error(`Invalid reponse code: ${data.LL?.Code}`, data.LL);
    throw new Error(`Invalid reponse code: ${data.LL?.Code}`);
  }

  const dataJson = JSON.parse(String(data.LL.value).replace(/'/g, '"'));
  const version = String(dataJson.version);
  const [major = Number.NaN, minor = Number.NaN] = version.split('.').map(Number);
  if (!(major > 11 || (major === 11 && minor >= 2))) {
    throw new UnsupportedFirmwareError(`Unsupported Loxone firmware version ${version}, needs to be at least 11.2`);
  }

  if (typeof dataJson.snr !== 'string') {
    throw new Error('The Miniserver did not report its serial number');
  }

  return {
    version,
    isGen2: Boolean(dataJson.httpsStatus),
    isLocal: typeof dataJson.local === 'boolean' ? dataJson.local : undefined,
    serialNr: dataJson.snr,
  };
}
