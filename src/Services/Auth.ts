import { constants, publicEncrypt } from 'node:crypto';

import type { AnsiLogger } from 'node-ansi-logger';

import type { ResolvedLoxoneClientOptions } from '../LoxoneClientOptions.js';
import type { NetworkAdapter } from '../Network/NetworkAdapter.js';
import type WebSocketConnection from '../Services/WebSocketConnection.js';
import { cloudDnsFetch } from '../Utils/CloudDnsLookup.js';
import CommandEncryption from './CommandEncryption.js';
import TokenHandler from './TokenHandler.js';
import type TokenStore from './TokenStore.js';

class Auth {
  private password: string;
  private username: string;
  private baseUrl: URL | undefined;
  private connection: WebSocketConnection;
  private publicKey: { key: string; padding: number } | undefined;
  private sessionKey: string | undefined;
  tokenHandler: TokenHandler;
  userKey: Buffer<ArrayBuffer> | undefined;
  userHashAlg: string | undefined;
  userSalt: string | undefined;
  commandEncryption: CommandEncryption;
  log: AnsiLogger;
  private network: NetworkAdapter;

  constructor(log: AnsiLogger, connection: WebSocketConnection, username: string, password: string, options: ResolvedLoxoneClientOptions, tokenStore?: TokenStore) {
    this.log = log;
    this.connection = connection;
    this.username = username;
    this.password = password;
    this.network = options.networkAdapter;

    this.tokenHandler = new TokenHandler(this, log, this.connection, this.username, this.password, options, tokenStore);
    this.commandEncryption = new CommandEncryption(this);
    connection.commandEncryption = this.commandEncryption;
  }

  async authenticate(baseUrl: URL, existingToken?: string, otpCode?: string): Promise<void> {
    this.baseUrl = baseUrl;

    // 1. get public key
    await this.getPublicKey();
    if (!this.publicKey) throw new Error('Public key is missing');

    // 2. verify public key
    // TODO

    // 3. + 4. generate a new AES key, IV and salt for every connection, so its commands cannot be replayed on another
    this.commandEncryption = new CommandEncryption(this);
    this.connection.commandEncryption = this.commandEncryption;

    // 5. encrypt key+iv with public key
    const payload = `${this.commandEncryption.key.toString('hex')}:${this.commandEncryption.iv.toString('hex')}`;
    const encrypted = publicEncrypt(this.publicKey, Buffer.from(payload));
    this.sessionKey = encrypted.toString('base64');

    // 6. exchange session key
    const keyExchangeCommand = `jdev/sys/keyexchange/${this.sessionKey}`;
    const response = await this.connection.sendUnencryptedTextCommand(keyExchangeCommand);
    if (response.code !== 200) {
      throw new Error(`Failed to exchange session key: ${response.code}`);
    }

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

  async getUserKey(): Promise<void> {
    const getKeyCommand = `jdev/sys/getkey2/${this.username}`;
    const getKeyResponse = await this.connection.sendEncryptedTextCommand(getKeyCommand);
    if (getKeyResponse.code !== 200) {
      throw new Error(`Failed to getkey2: ${getKeyResponse.code}`);
    }
    if (!getKeyResponse.value) {
      throw new Error(`getkeyresponse.value is undefined`);
    }

    // server returns the key as a hex-encoded string; convert to raw bytes
    const serverKeyHex = getKeyResponse.value.key;
    this.userKey = Buffer.from(serverKeyHex, 'hex');
    this.userSalt = getKeyResponse.value.salt;
    this.userHashAlg = getKeyResponse.value.hashAlg;
  }
}

export default Auth;
