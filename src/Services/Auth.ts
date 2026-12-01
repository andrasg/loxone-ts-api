import { constants, publicEncrypt } from 'node:crypto';

import type { AnsiLogger } from 'node-ansi-logger';

import type { ResolvedLoxoneClientOptions } from '../LoxoneClient/LoxoneClientOptions.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import type WebSocketConnection from '../Services/WebSocketConnection.js';
import { cloudDnsFetch } from '../Utils/CloudDnsLookup.js';
import CommandEncryption from './CommandEncryption.js';
import TokenHandler, { type UserKey } from './TokenHandler.js';
import type TokenStore from './TokenStore.js';

class Auth {
  private password: string;
  private username: string;
  private baseUrl: URL | undefined;
  private connection: WebSocketConnection;
  private publicKey: { key: string; padding: number } | undefined;
  private sessionKey: string | undefined;
  tokenHandler: TokenHandler;
  log: AnsiLogger;
  private network: NetworkAdapter;

  constructor(log: AnsiLogger, connection: WebSocketConnection, username: string, password: string, options: ResolvedLoxoneClientOptions, tokenStore?: TokenStore) {
    this.log = log;
    this.connection = connection;
    this.username = username;
    this.password = password;
    this.network = options.networkAdapter;

    this.tokenHandler = new TokenHandler(async () => this.getUserKey(), log, this.connection, this.username, this.password, options, tokenStore);
  }

  async authenticate(baseUrl: URL, existingToken?: string, otpCode?: string): Promise<void> {
    this.baseUrl = baseUrl;

    // 1. get public key
    await this.getPublicKey();
    if (!this.publicKey) throw new Error('Public key is missing');

    // 2. verify public key
    // TODO

    // 3. + 4. generate a new AES key, IV and salt for every connection, so its commands cannot be replayed on another
    const encryption = new CommandEncryption();

    // 5. encrypt key+iv with public key
    const payload = `${encryption.key.toString('hex')}:${encryption.iv.toString('hex')}`;
    const encrypted = publicEncrypt(this.publicKey, Buffer.from(payload));
    this.sessionKey = encrypted.toString('base64');

    // 6. exchange session key
    const keyExchangeCommand = `jdev/sys/keyexchange/${this.sessionKey}`;
    const response = await this.connection.sendUnencryptedTextCommand(keyExchangeCommand);
    if (response.code !== 200) {
      throw new Error(`Failed to exchange session key: ${response.code}`);
    }
    this.connection.setCommandEncryption(encryption);

    // 7. random salt - generated with the AES key

    // 8. auth with existing token, persisted token or acquire token, the login code is only used for acquiring
    if (otpCode) {
      await this.tokenHandler.acquireToken(otpCode);
    } else if (existingToken) {
      await this.tokenHandler.authenticateWithToken(existingToken);
    } else if (!(await this.tokenHandler.authenticateWithPersistedToken())) {
      await this.tokenHandler.acquireToken();
    }

    this.log.info('Authentication complete');
  }

  private async getPublicKey(): Promise<void> {
    if (!this.baseUrl) {
      throw new Error('Base URL is not set, cannot get public key');
    }
    const response = await cloudDnsFetch(new URL('jdev/sys/getcertificate', this.baseUrl), this.network, this.log);
    this.parsePublicKey(await response.text());
  }

  private parsePublicKey(message: string): void {
    const certBlocks = message.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (certBlocks === null || certBlocks?.length === 0) {
      throw new Error('No public key found in getPublicKey response');
    }
    const leafCert = certBlocks[certBlocks.length - 1];
    this.publicKey = {
      key: leafCert,
      padding: constants.RSA_PKCS1_PADDING,
    };
  }

  /**
   * Gets the user specific key, salt and hash algorithm, valid for one hash
   * @returns {Promise<UserKey>} the user key
   */
  async getUserKey(): Promise<UserKey> {
    const getKeyCommand = `jdev/sys/getkey2/${this.username}`;
    const getKeyResponse = await this.connection.sendEncryptedTextCommand(getKeyCommand);
    if (getKeyResponse.code !== 200) {
      throw new Error(`Failed to getkey2: ${getKeyResponse.code}`);
    }
    if (!getKeyResponse.value) {
      throw new Error(`getkeyresponse.value is undefined`);
    }

    // server returns the key as a hex-encoded string; convert to raw bytes
    const { key, salt, hashAlg } = getKeyResponse.value;
    return { key: Buffer.from(String(key), 'hex'), salt: String(salt), hashAlg: String(hashAlg) };
  }
}

export default Auth;
