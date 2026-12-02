import { createDecipheriv, createHash, createHmac, constants, privateDecrypt, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

// test-only key pair, the certificate is served by jdev/sys/getcertificate like a Miniserver does
const certificate = readFileSync(new URL('fixtures/miniserver.crt', import.meta.url), 'utf8');
const privateKey = readFileSync(new URL('fixtures/miniserver.key', import.meta.url), 'utf8');
const epoch2009 = Date.UTC(2009, 0, 1);

const notFound = (hostname) => Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname });
const unreachable = (endpoint) => Object.assign(new Error(`connect ETIMEDOUT ${endpoint}`), { code: 'ETIMEDOUT' });
const defaultPort = (protocol) => (protocol === 'https:' || protocol === 'wss:' ? 443 : 80);
const isTls = (protocol) => protocol === 'https:' || protocol === 'wss:';
const promisifyLookup = async (lookup, hostname) =>
  new Promise((resolve, reject) => {
    lookup(hostname, {}, (error, address) => {
      if (error) reject(error);
      else resolve(address);
    });
  });

/**
 * Network adapter emulating DNS and the Miniservers listening on IP addresses, nothing reaches the real network.
 * Every lookup, request and websocket is recorded in `calls`.
 */
export class FakeNetwork {
  /** @type {Map<string, string>} hostname to IP address */
  hosts = new Map();
  /** @type {Map<string, { miniserver: FakeMiniserver, local: boolean, tls: boolean }>} "ip:port" to endpoint */
  endpoints = new Map();
  /** @type {Array<{ type: 'lookup' | 'fetch' | 'ws', target: string, endpoint?: string }>} */
  calls = [];

  /**
   * Adds a DNS record
   * @param {string} hostname hostname
   * @param {string} address IP address it resolves to
   * @returns {this} the network
   */
  addHost(hostname, address) {
    this.hosts.set(hostname.toLowerCase(), address);
    return this;
  }

  /**
   * Makes a Miniserver reachable at an IP address and port
   * @param {string} endpoint "ip:port", e.g. "192.168.1.47:80"
   * @param {FakeMiniserver} miniserver the Miniserver
   * @param {{ local: boolean, tls?: boolean }} options local: whether the Miniserver reports clients connecting here as local in jdev/cfg/apiKey, tls: whether the port serves https
   * @returns {this} the network
   */
  listen(endpoint, miniserver, { local, tls = false }) {
    this.endpoints.set(endpoint, { miniserver, local, tls });
    return this;
  }

  async lookup(hostname) {
    this.calls.push({ type: 'lookup', target: hostname });
    const address = this.hosts.get(hostname.toLowerCase());
    return address ? Promise.resolve({ address, family: isIP(address) }) : Promise.reject(notFound(hostname));
  }

  /**
   * Finds the endpoint a URL connects to, using the lookup override like a socket does
   * @param {URL} url URL
   * @param {Function} [lookup] lookup override
   * @returns {Promise<{ endpoint: string, target?: object }>} the endpoint and what listens on it, if anything
   */
  async route(url, lookup) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    let address = isIP(hostname) ? hostname : undefined;
    address ??= lookup ? await promisifyLookup(lookup, hostname) : (await this.lookup(hostname)).address;
    const endpoint = `${address}:${url.port || defaultPort(url.protocol)}`;
    const target = this.endpoints.get(endpoint);
    if (target && target.tls !== isTls(url.protocol)) throw new Error(`${url.protocol} to a ${target.tls ? 'https' : 'http'} port at ${endpoint}`);
    return { endpoint, target };
  }

  async fetch(url, { lookup } = {}) {
    const call = { type: 'fetch', target: url.href };
    this.calls.push(call);
    const { endpoint, target } = await this.route(url, lookup);
    call.endpoint = endpoint;
    if (!target) throw new TypeError('fetch failed', { cause: unreachable(endpoint) });
    return target.miniserver.handleHttp(url, endpoint, target);
  }

  openWebSocket(url, protocol, { lookup } = {}) {
    const call = { type: 'ws', target: url.href };
    this.calls.push(call);
    const socket = new FakeWebSocket();
    void (async () => {
      try {
        const { endpoint, target } = await this.route(url, lookup);
        call.endpoint = endpoint;
        if (!target) throw unreachable(endpoint);
        if (protocol !== 'remotecontrol') throw new Error(`Unexpected subprotocol ${protocol}`);
        target.miniserver.accept(socket, endpoint);
      } catch (error) {
        socket.fail(error);
      }
    })();
    return socket;
  }
}

/** Client side of an emulated websocket, implementing what WebSocketTransport uses of a ws WebSocket */
export class FakeWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  /** @type {((data: string) => void) | undefined} */
  onSend;

  open(onSend) {
    // closed by the client while connecting
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.onSend = onSend;
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  fail(error) {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('error', error);
  }

  send(data) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('WebSocket is not open');
    setImmediate(() => this.onSend?.(String(data)));
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    // like ws, closing while connecting fails the opening handshake
    if (this.readyState === FakeWebSocket.CONNECTING) {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('error', new Error('WebSocket was closed before the connection was established'));
      this.emit('close', 1006, Buffer.from(''));
      return;
    }
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', 1000, Buffer.from(''));
  }

  /** Closes the websocket from the Miniserver's side, after the messages sent so far are received */
  closeByServer() {
    setImmediate(() => {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', 1000, Buffer.from('normally closed'));
    });
  }

  /**
   * Sends a message to the client, preceded by its binary header
   * @param {number} identifier message type, 0 text, 1 file, 6 keepalive
   * @param {string} [text] payload
   */
  receive(identifier, text) {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    const header = Buffer.alloc(8);
    header.writeUInt8(0x03, 0);
    header.writeUInt8(identifier, 1);
    header.writeUInt32LE(text === undefined ? 0 : Buffer.byteLength(text), 4);
    this.emit('message', header, true);
    if (text !== undefined) this.emit('message', Buffer.from(text), false);
  }
}

/**
 * Emulates a Gen.1 or Gen.2 Miniserver: jdev/cfg/apiKey and jdev/sys/getcertificate via http, and the websocket key
 * exchange, encrypted commands, token acquisition and authentication, and the structure file.
 */
export class FakeMiniserver {
  /** @type {Array<{ endpoint: string, socket: FakeWebSocket, commands: string[], authenticatedWith?: 'password' | 'token' }>} */
  sessions = [];
  /** @type {Set<string>} tokens handed out */
  tokens = new Set();
  /** @type {Array<{ user: string, to: string, code: string }>} login codes sent by email */
  mails = [];
  /** @type {Map<string, { code: string, attemptsLeft: number }>} valid login code of each user */
  loginCodes = new Map();

  /**
   * @param {{ serialNr?: string, version?: string, gen2?: boolean, users?: Record<string, string>, mfa?: Record<string, string>, msInfo?: object }} [options] serial number, firmware version, Gen.2 (https), usernames to passwords, usernames with Multi-Factor Authentication to their masked email address, and msInfo of the structure file
   */
  constructor({ serialNr = '504F94123456', version = '17.3.1.2', gen2 = false, users = { user: 'pass' }, mfa = {}, msInfo = {} } = {}) {
    this.serialNr = serialNr;
    this.version = version;
    this.gen2 = gen2;
    this.users = users;
    this.mfa = mfa;
    this.structureFile = { lastModified: '2026-11-30 12:00:00', msInfo: { serialNr, ...msInfo }, controls: {}, rooms: {}, cats: {} };
  }

  /** @returns {Array<object>} the sessions whose websocket is still open */
  get openSessions() {
    return this.sessions.filter((session) => session.socket.readyState === FakeWebSocket.OPEN);
  }

  // answers like Miniservers on 17.3: Gen.1 omits httpsStatus, the address is only reported to local clients
  handleHttp(url, endpoint, { local }) {
    const json = { 'Content-Type': 'application/json' };
    switch (url.pathname) {
      case '/jdev/cfg/apiKey': {
        const value = {
          snr: this.serialNr.match(/../g).join(':'),
          version: this.version,
          key: Buffer.from(randomBytes(20).toString('hex').toUpperCase()).toString('hex'),
          isInTrust: false,
          local,
          ...(local && { address: endpoint.slice(0, endpoint.lastIndexOf(':')) }),
          ...(this.gen2 && { certTLD: 'com', httpsStatus: 1 }),
        };
        return new Response(JSON.stringify({ LL: { control: 'dev/cfg/apiKey', value: JSON.stringify(value).replaceAll('"', "'"), Code: '200' } }), { headers: json });
      }
      case '/jdev/sys/getcertificate':
        // the Miniserver sends its chain as PEM, labelled as JSON, with its own certificate last
        return new Response(certificate, { headers: json });
      default:
        return new Response('<html><head><title>error</title></head><body><errorcode>401</errorcode> <errordetail>Unauthorized</errordetail></body></html>', {
          status: 401,
          headers: { 'Content-Type': 'text/html', 'WWW-Authenticate': 'Basic realm="jdev/sys"' },
        });
    }
  }

  accept(socket, endpoint) {
    const session = { endpoint, socket, commands: [] };
    this.sessions.push(session);
    socket.open((command) => this.handleCommand(session, command));
  }

  handleCommand(session, command) {
    const { socket } = session;
    // the command is echoed as sent, unauthenticated commands are answered with 400
    const reply = (control, code, value) => socket.receive(0, JSON.stringify({ LL: { control, value, Code: String(code) } }));
    const badRequest = () => reply(command, 400, 'Bad request');

    if (command.startsWith('jdev/sys/keyexchange/')) {
      const payload = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(command.slice(21), 'base64')).toString();
      const [key, iv] = payload.split(':').map((hex) => Buffer.from(hex, 'hex'));
      session.aes = { key, iv };
      return reply(command, 200, randomBytes(80).toString('base64'));
    }
    if (command.startsWith('jdev/sys/enc/')) {
      const encrypted = decodeURIComponent(command.slice(13));
      const decipher = createDecipheriv('aes-256-cbc', session.aes.key, session.aes.iv);
      const decrypted = decipher.update(encrypted, 'base64', 'utf8') + decipher.final('utf8');
      // the command is terminated by a zero byte
      const plain = decrypted.split('\0')[0];
      const inner = plain.replace(/^salt\/[^/]+\//, '').replace(/^nextSalt\/[^/]+\/[^/]+\//, '');
      session.commands.push(inner);
      const [code, value, reason] = this.handleEncrypted(session, inner);
      // killtoken is not answered, the websocket is closed
      if (code === undefined) return socket.closeByServer();
      // answers to encrypted commands echo the decrypted command without its query string, with a lowercase code, the
      // "j" of getkey2 is dropped once the connection is authenticated (recorded on a Gen.1)
      const control = inner.split('?')[0].replace(/^jdev\/sys\/getkey2\//, (match) => (session.authenticatedWith ? match.slice(1) : match));
      socket.receive(0, JSON.stringify({ LL: { control, code: String(code), value, reason } }));
      // on a websocket every getjwt and authwithtoken answer other than 200 closes the connection
      return code !== 200 && (inner.startsWith('jdev/sys/getjwt/') || inner.startsWith('authwithtoken/')) ? socket.closeByServer() : null;
    }
    session.commands.push(command);
    if (!session.authenticatedWith) return badRequest();
    if (command === 'keepalive') return socket.receive(6);
    if (command === 'data/LoxAPP3.json') return socket.receive(1, JSON.stringify(this.structureFile));
    return reply(command, 200, '1');
  }

  handleEncrypted(session, command) {
    const [, , action, ...args] = command.split('/');
    const tokenResponse = (token) => ({
      ...(token && { token, key: randomBytes(32).toString('hex').toUpperCase() }),
      validUntil: Math.floor((Date.now() - epoch2009) / 1000) + 3600,
      tokenRights: 4,
      unsecurePass: false,
    });
    switch (command.startsWith('authwithtoken/') ? 'authwithtoken' : action) {
      // also answered for unknown users, getjwt fails for them
      case 'getkey2': {
        // the key is the hex encoding of an ASCII hex string, which is used as is for the HMAC
        session.userKey = Buffer.from(randomBytes(20).toString('hex').toUpperCase());
        session.salt = Buffer.from(randomUUID()).toString('hex');
        return [200, { key: session.userKey.toString('hex'), salt: session.salt, hashAlg: 'SHA256' }];
      }
      case 'getjwt': {
        const [hash, user] = args;
        const pwdHash = createHash('sha256').update(`${this.users[user]}:${session.salt}`).digest('hex').toUpperCase();
        if (hash !== createHmac('sha256', session.userKey).update(`${user}:${pwdHash}`).digest('hex')) return [401, {}];
        const mfaAnswer = this.checkLoginCode(session, user, new URLSearchParams(command.split('?')[1]).get('otp'));
        if (mfaAnswer) return mfaAnswer;
        const token = `jwt-${this.tokens.size + 1}`;
        this.tokens.add(token);
        session.authenticatedWith = 'password';
        return [200, tokenResponse(token)];
      }
      case 'authwithtoken': {
        const [, hash] = command.split('/');
        const valid = [...this.tokens].some((token) => createHmac('sha256', session.userKey).update(token).digest('hex') === hash);
        if (!valid) return [401, {}];
        session.authenticatedWith = 'token';
        return [200, tokenResponse()];
      }
      case 'refreshjwt': {
        const [hash] = args;
        const token = [...this.tokens].find((candidate) => createHmac('sha256', session.userKey).update(candidate).digest('hex') === hash);
        if (!token) return [401, {}];
        this.tokens.delete(token);
        const refreshed = `jwt-${this.tokens.size + 2}-refreshed`;
        this.tokens.add(refreshed);
        return [200, tokenResponse(refreshed)];
      }
      case 'killtoken': {
        const [hash] = args;
        for (const token of this.tokens) if (createHmac('sha256', session.userKey).update(token).digest('hex') === hash) this.tokens.delete(token);
        return [undefined];
      }
      default:
        return [404, {}];
    }
  }

  /**
   * Checks the login code of a user with Multi-Factor Authentication, like Miniservers on 17.3: a missing code sends
   * one by email, a wrong one reduces the attempts left
   * @param {object} session websocket session
   * @param {string} user username
   * @param {string | null} otpHash HMAC-SHA256 of the login code with the key of getkey2, if sent
   * @returns {[number, object] | null} the answer, null when a token can be handed out
   */
  checkLoginCode(session, user, otpHash) {
    const to = this.mfa[user];
    if (!to) return null;
    const loginCode = this.loginCodes.get(user);
    if (!otpHash) {
      if (loginCode) return [460, { otp: { mail: 'alreadySent', to, length: 6, expiresIn: 600, resendIn: 30 } }];
      const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
      this.loginCodes.set(user, { code, attemptsLeft: 5 });
      this.mails.push({ user, to, code });
      return [460, { otp: { mail: 'sent', to, length: 6, expiresIn: 600, resendIn: 30 } }];
    }
    if (loginCode && loginCode.attemptsLeft > 0 && otpHash === createHmac('sha256', session.userKey).update(loginCode.code).digest('hex')) {
      this.loginCodes.delete(user);
      return null;
    }
    if (loginCode) loginCode.attemptsLeft = Math.max(loginCode.attemptsLeft - 1, 0);
    return [463, { otp: { attemptsLeft: loginCode?.attemptsLeft ?? 0 } }];
  }
}
