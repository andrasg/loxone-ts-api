import { constants, publicEncrypt } from 'node:crypto';

import type { AnsiLogger } from 'node-ansi-logger';

import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import { cloudDnsFetch } from '../Utils/CloudDnsLookup.js';
import CommandEncryption from './CommandEncryption.js';
import type WebSocketTransport from './WebSocketTransport.js';

interface PublicKey {
  key: string;
  padding: number;
}

/**
 * Exchanges a new AES session key on every websocket, so its encrypted commands cannot be replayed on another one.
 * The public key of the Miniserver is fetched once.
 */
class KeyExchange {
  private publicKey: PublicKey | undefined;

  constructor(
    private readonly log: AnsiLogger,
    private readonly network: NetworkAdapter,
    private readonly baseUrl: URL,
  ) {}

  /**
   * Sets up the command encryption of a websocket
   * @param {WebSocketTransport} transport The opened websocket
   * @param {AbortSignal} [signal] (optional) aborts fetching the public key
   */
  async exchange(transport: WebSocketTransport, signal?: AbortSignal): Promise<void> {
    this.publicKey ??= await this.fetchPublicKey(signal);
    const encryption = new CommandEncryption();
    const payload = `${encryption.key.toString('hex')}:${encryption.iv.toString('hex')}`;
    const sessionKey = publicEncrypt(this.publicKey, Buffer.from(payload)).toString('base64');
    const response = await transport.sendUnencryptedTextCommand(`jdev/sys/keyexchange/${sessionKey}`);
    if (response.code !== 200) throw new Error(`Failed to exchange session key: ${response.code}`);
    transport.setCommandEncryption(encryption);
  }

  private async fetchPublicKey(signal?: AbortSignal): Promise<PublicKey> {
    const response = await cloudDnsFetch(new URL('jdev/sys/getcertificate', this.baseUrl), this.network, this.log, signal);
    const certBlocks = (await response.text()).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (!certBlocks?.length) throw new Error('No public key found in getPublicKey response');
    return { key: certBlocks[certBlocks.length - 1], padding: constants.RSA_PKCS1_PADDING };
  }
}

export default KeyExchange;
