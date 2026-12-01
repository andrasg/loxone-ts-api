import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { LogLevel } from 'node-ansi-logger';

import { LoxoneClient, consoleMfaCodeProvider, fileMfaCodeProvider, LoxoneAuthError, UnsupportedFirmwareError, LoxoneClientState } from '../dist/index.js';
import Auth from '../dist/Services/Auth.js';
import TokenStore from '../dist/Services/TokenStore.js';
import WebSocketConnection from '../dist/Services/WebSocketConnection.js';
import TextMessage from '../dist/WebSocketMessages/TextMessage.js';
import { FakeMiniserver, FakeNetwork, FakeWebSocket } from './fakeMiniserver.mjs';
import { answerLL, fakeNetwork } from './network.mjs';

function authOf(client) {
  return Reflect.get(client, 'session').auth;
}

const epoch2009 = Date.UTC(2009, 0, 1);
// the Miniserver returns validUntil as a number
const validUntil = (offsetSeconds) => Math.floor((Date.now() - epoch2009) / 1000) + offsetSeconds;

// Builds a response in the Miniserver's wire format, e.g. {"LL":{"control":"...","value":{...},"code":"460"}}
function response(code, value = {}, reason, control = 'jdev/sys/getjwt/...') {
  return new TextMessage(JSON.stringify({ LL: { control, value, code: String(code), reason } }));
}

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'loxone-ts-api-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'store');
}

function createClient(tokenPersistencePath, options = {}) {
  const client = new LoxoneClient('localhost', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    autoReconnectEnabled: false,
    tokenPersistenceEnabled: true,
    tokenPersistencePath,
    ...options,
  });
  return client;
}

// Simulates the Miniserver: `handler` answers every encrypted command.
function mockMiniserver(t, handler) {
  t.mock.method(Auth.prototype, 'getUserKey', async () => Promise.resolve({ key: Buffer.from('00', 'hex'), salt: 'salt', hashAlg: 'SHA256' }));
  return t.mock.method(WebSocketConnection.prototype, 'sendEncryptedTextCommand', async (cmd) => Promise.resolve(handler(cmd)));
}

void test('acquired token is persisted and reused by another client', async (t) => {
  const dir = await tempDir(t);
  const send = mockMiniserver(t, (cmd) =>
    cmd.startsWith('jdev/sys/getjwt/') ? response(200, { token: 'jwt-1', validUntil: validUntil(86400) }) : response(200, { validUntil: validUntil(86400) }),
  );

  const first = createClient(dir, { tokenType: 'app' });
  await authOf(first).tokenHandler.acquireToken();
  authOf(first).tokenHandler.clearScheduledRefresh();
  assert.match(send.mock.calls[0].arguments[0], /^jdev\/sys\/getjwt\/[^/]+\/user\/4\//);
  // Windows has no POSIX permissions
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode.toString(8).slice(-3), '700');
  }

  const second = createClient(dir, { tokenType: 'app' });
  assert.equal(await authOf(second).tokenHandler.authenticateWithPersistedToken(), true);
  authOf(second).tokenHandler.clearScheduledRefresh();
  assert.match(send.mock.calls[1].arguments[0], /^authwithtoken\//);
  assert.equal(authOf(second).tokenHandler.token, 'jwt-1');

  // tokens are stored per token type
  const web = createClient(dir);
  assert.equal(await authOf(web).tokenHandler.authenticateWithPersistedToken(), false);
  assert.equal(send.mock.callCount(), 2);
});

void test('web token type requests web permission', async (t) => {
  const send = mockMiniserver(t, () => response(200, { token: 'jwt', validUntil: validUntil(86400) }));
  const client = createClient(await tempDir(t), { tokenPersistenceEnabled: false });
  await authOf(client).tokenHandler.acquireToken();
  authOf(client).tokenHandler.clearScheduledRefresh();
  assert.match(send.mock.calls[0].arguments[0], /^jdev\/sys\/getjwt\/[^/]+\/user\/2\//);
});

void test('expired or rejected persisted tokens are discarded', async (t) => {
  const dir = await tempDir(t);
  const client = createClient(dir);
  const store = new TokenStore(Reflect.get(client, 'log'), dir, 'localhost', 'user', 'web');
  const send = mockMiniserver(t, () => response(401));

  await store.save('expired', String(validUntil(-60)));
  assert.equal(await authOf(client).tokenHandler.authenticateWithPersistedToken(), false);
  assert.equal(send.mock.callCount(), 0, 'expired token must not be sent');
  assert.equal(await store.load(), undefined);

  await store.save('rejected', String(validUntil(86400)));
  assert.equal(await authOf(client).tokenHandler.authenticateWithPersistedToken(), false);
  assert.match(send.mock.calls[0].arguments[0], /^authwithtoken\//);
  assert.equal(await store.load(), undefined);
});

void test('disconnect keeps the token when persistence is enabled', async (t) => {
  for (const [tokenPersistenceEnabled, killed] of [
    [true, false],
    [false, true],
  ]) {
    const client = createClient(await tempDir(t), { tokenPersistenceEnabled });
    Reflect.set(Reflect.get(client, 'stateMachine'), '_current', LoxoneClientState.ready);
    const kill = t.mock.method(authOf(client).tokenHandler, 'killToken', async () => Promise.resolve());
    await client.disconnect();
    assert.equal(kill.mock.callCount(), killed ? 1 : 0);
  }
});

void test('token and tokenValidUntil expose the token in use until it is killed', async (t) => {
  const miniserver = new FakeMiniserver();
  const networkAdapter = new FakeNetwork().listen('192.168.1.47:80', miniserver, { local: true });
  const createFakeClient = () =>
    new LoxoneClient('192.168.1.47', 'user', 'pass', { logLevel: LogLevel.NONE, autoReconnectEnabled: false, keepAliveEnabled: false, networkAdapter });
  const client = createFakeClient();
  assert.equal(client.token, undefined);
  assert.equal(client.tokenValidUntil, undefined);

  await client.connect();
  const { token } = client;
  assert.ok(miniserver.tokens.has(token));
  // the fake Miniserver issues tokens valid for an hour
  assert.ok(Math.abs(client.tokenValidUntil.getTime() - (Date.now() + 3600 * 1000)) < 5000);

  // a preserved token authenticates another client
  await client.disconnect({ killToken: false });
  assert.equal(client.token, token);
  assert.ok(miniserver.tokens.has(token));
  const other = createFakeClient();
  t.after(async () => other.disconnect({ killToken: false }));
  await other.connect(token);
  assert.equal(other.token, token);
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'token');

  // the default without persistence kills the token on the Miniserver and forgets it
  await client.connect(token);
  await client.disconnect();
  assert.equal(miniserver.tokens.has(token), false);
  assert.equal(client.token, undefined);
  assert.equal(client.tokenValidUntil, undefined);
});

void test('killing a token removes it from the store', async (t) => {
  const dir = await tempDir(t);
  mockMiniserver(t, () => response(200, { token: 'jwt', validUntil: validUntil(86400) }));
  const client = createClient(dir);
  await authOf(client).tokenHandler.acquireToken();
  await client.disconnect({ killToken: true });
  assert.equal(await authOf(createClient(dir)).tokenHandler.authenticateWithPersistedToken(), false);
});

void test('connect reuses the persisted token per Miniserver address and username', async (t) => {
  const dir = await tempDir(t);
  const miniserver = new FakeMiniserver({ users: { user: 'pass', other: 'pass' } });
  const networkAdapter = new FakeNetwork().listen('192.168.1.47:80', miniserver, { local: true }).listen('192.168.1.48:80', miniserver, { local: true });
  const connect = async (address = '192.168.1.47', username = 'user') => {
    const client = new LoxoneClient(address, username, 'pass', {
      logLevel: LogLevel.NONE,
      autoReconnectEnabled: false,
      keepAliveEnabled: false,
      tokenPersistenceEnabled: true,
      tokenPersistencePath: dir,
      networkAdapter,
    });
    t.after(async () => client.disconnect({ killToken: false }));
    await client.connect();
    return { client, authenticatedWith: miniserver.sessions.at(-1).authenticatedWith };
  };

  const first = await connect();
  assert.equal(first.authenticatedWith, 'password');
  const { token } = first.client;
  await first.client.disconnect();
  assert.ok(miniserver.tokens.has(token), 'disconnect must keep a persisted token');

  const second = await connect();
  assert.equal(second.authenticatedWith, 'token');
  assert.equal(second.client.token, token);
  assert.equal(miniserver.tokens.size, 1);

  for (const [address, username] of [
    ['192.168.1.47', 'other'],
    ['192.168.1.48', 'user'],
  ]) {
    const { client, authenticatedWith } = await connect(address, username);
    assert.equal(authenticatedWith, 'password', `${username}@${address} must not use the token of user@192.168.1.47`);
    assert.notEqual(client.token, token);
  }
});

void test('a refreshed token replaces the persisted one', async (t) => {
  const dir = await tempDir(t);
  const send = mockMiniserver(t, (cmd) =>
    cmd.startsWith('jdev/sys/refreshjwt/') ? response(200, { token: 'jwt-2', validUntil: validUntil(86400) }) : response(200, { validUntil: validUntil(86400) }),
  );
  const handler = authOf(createClient(dir)).tokenHandler;
  handler.token = 'jwt-1';
  handler.validUntilDateUTC = new Date(Date.now() + 86_400_000);
  await handler.refreshToken();
  handler.clearScheduledRefresh();
  assert.match(send.mock.calls[0].arguments[0], /^jdev\/sys\/refreshjwt\//);

  const other = authOf(createClient(dir)).tokenHandler;
  assert.equal(await other.authenticateWithPersistedToken(), true);
  other.clearScheduledRefresh();
  assert.equal(other.token, 'jwt-2');
});

void test('connect still authenticates when the token store is unusable', async (t) => {
  // a file where the store's folder should be makes every storage operation fail
  const dir = await tempDir(t);
  await mkdir(path.dirname(dir), { recursive: true });
  await writeFile(dir, '');
  const miniserver = new FakeMiniserver();
  const networkAdapter = new FakeNetwork().listen('192.168.1.47:80', miniserver, { local: true });
  const client = new LoxoneClient('192.168.1.47', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    autoReconnectEnabled: false,
    keepAliveEnabled: false,
    tokenPersistenceEnabled: true,
    tokenPersistencePath: dir,
    networkAdapter,
  });
  const warn = t.mock.method(Reflect.get(client, 'log'), 'warn');
  t.after(async () => client.disconnect());

  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password');
  const warnings = warn.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(
    warnings.some((message) => message.startsWith('Could not load persisted token')),
    warnings.join('\n'),
  );
  assert.ok(
    warnings.some((message) => message.startsWith('Could not persist token')),
    warnings.join('\n'),
  );
});

const authErrorCases = [
  {
    code: 401,
    value: {},
    kind: 'invalidCredentials',
    retryable: false,
    message: /wrong username or password/,
  },
  {
    code: 401,
    reason: 'pwdChangeRequired',
    value: {},
    kind: 'passwordChangeRequired',
    retryable: false,
    message: /set a new password/,
  },
  {
    code: 460,
    value: { otp: { mail: 'sent', to: 'a***@example.com' } },
    kind: 'mfaRequired',
    retryable: false,
    message: /sent to a\*\*\*@example\.com/,
  },
  {
    code: 460,
    value: { otp: { mail: 'alreadySent', to: 'a***@example.com', length: 6, expiresIn: 420 } },
    kind: 'mfaRequired',
    retryable: false,
    message: /already sent to a\*\*\*@example\.com \(code 460\)$/,
  },
  {
    code: 461,
    value: { otp: { mail: 'failed', reason: 'quota', resendIn: 60 } },
    kind: 'mfaRequired',
    retryable: false,
    message: /email could not be sent \(quota\)/,
  },
  {
    code: 462,
    value: { otp: { mail: 'noAddress' } },
    kind: 'mfaRequired',
    retryable: false,
    message: /no usable email address/,
  },
  {
    code: 463,
    value: { otp: { attemptsLeft: 2 } },
    kind: 'mfaRequired',
    retryable: false,
    message: /login code was not accepted/,
  },
  {
    code: 464,
    value: { otp: { mail: 'sent', length: 6, expiresIn: 600, resendIn: 30, previous: 'expired' } },
    kind: 'mfaRequired',
    retryable: false,
    message: /login code was not accepted/,
  },
  {
    code: 465,
    value: { otp: { mail: 'sent', previous: 'replaced' } },
    kind: 'mfaRequired',
    retryable: false,
    message: /login code was not accepted/,
  },
  {
    code: 466,
    value: { otp: { retryAfter: 900 } },
    kind: 'mfaRequired',
    retryable: false,
    message: /retry after 900 seconds/,
  },
  {
    code: 467,
    value: {},
    kind: 'passwordLoginRefused',
    retryable: false,
    message: /password-only login refused/,
  },
  { code: 503, value: {}, kind: 'failed', retryable: true, message: /code 503/ },
];

for (const { code, reason, value, kind, retryable, message } of authErrorCases) {
  void test(`getjwt error is reported as ${kind}: ${message.source}`, async (t) => {
    mockMiniserver(t, () => response(code, value, reason));
    const client = createClient(await tempDir(t), { tokenPersistenceEnabled: false });
    await assert.rejects(authOf(client).tokenHandler.acquireToken(), (error) => {
      assert.ok(error instanceof LoxoneAuthError);
      assert.equal(error.kind, kind);
      assert.equal(error.code, code);
      assert.equal(error.reason, reason);
      assert.equal(error.retryable, retryable);
      assert.match(error.message, message);
      if (value.otp) assert.deepEqual(error.otp, value.otp);
      return true;
    });
  });
}

void test('persisted token is not replaced by a password login when a password change is required', async (t) => {
  const dir = await tempDir(t);
  const client = createClient(dir);
  const store = new TokenStore(Reflect.get(client, 'log'), dir, 'localhost', 'user', 'web');
  const send = mockMiniserver(t, () => response(401, {}, 'pwdChangeRequired'));

  await store.save('jwt', String(validUntil(86400)));
  await assert.rejects(authOf(client).tokenHandler.authenticateWithPersistedToken(), {
    kind: 'passwordChangeRequired',
  });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(await store.load(), undefined);
});

void test('non-retryable authentication errors stop auto-reconnect until the next connect', async (t) => {
  const client = new LoxoneClient('localhost', 'user', 'pass', { logLevel: LogLevel.NONE });
  t.mock.method(client, 'checkVersion', async () => Promise.resolve());
  t.mock.method(WebSocketConnection.prototype, 'connect', async () => Promise.resolve());
  let authError = LoxoneAuthError.fromResponse('Acquiring token', response(401), 'password');
  t.mock.method(Auth.prototype, 'authenticate', async () => Promise.reject(authError));
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));
  const autoReconnect = Reflect.get(client, 'autoReconnect');

  await assert.rejects(client.connect(), (error) => error === authError);
  assert.equal(client.state, LoxoneClientState.error);
  assert.deepEqual(failures, [authError]);
  // the Miniserver closes the websocket after a failed login
  Reflect.get(client, 'webSocketConnection').emit('disconnected', 'closed');
  assert.equal(autoReconnect.autoReconnectingInProgress, false);

  // transient errors keep reconnecting
  authError = LoxoneAuthError.fromResponse('Acquiring token', response(503), 'password');
  const start = t.mock.method(autoReconnect, 'startAutoReconnect', async () => Promise.resolve());
  await client.connect();
  assert.equal(failures.length, 2);
  assert.equal(start.mock.callCount(), 1);
});

void test('connect stops on unsupported firmware versions without reconnecting', async (t) => {
  const connect = t.mock.method(WebSocketConnection.prototype, 'connect', async () => Promise.resolve());
  for (const [version, supported] of [
    ['10.5.12.4', false],
    ['11.1.9.3', false],
    ['11.2.0.1', true],
    ['12.0.2.24', true],
    ['17.3.1.2', true],
  ]) {
    const networkAdapter = fakeNetwork(t, { fetch: answerLL({ version, httpsStatus: 0 }) });
    const client = new LoxoneClient('localhost', 'user', 'pass', { logLevel: LogLevel.NONE, networkAdapter });
    if (supported) {
      Reflect.set(client, 'baseUrl', new URL('http://localhost'));
      await client.checkVersion();
      continue;
    }
    const start = t.mock.method(Reflect.get(client, 'autoReconnect'), 'startAutoReconnect', async () => Promise.resolve());
    await assert.rejects(client.connect(), UnsupportedFirmwareError);
    assert.equal(client.state, LoxoneClientState.error, version);
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
  }
});

void test('documented MFA and password change responses are parsed from the wire format', async (t) => {
  // examples taken verbatim from "Communicating with the Miniserver" (Config 17.3)
  const mfa = `{"LL": {
    "control": "jdev/sys/getjwt/...",
    "value": {"otp": {"mail": "sent", "to": "a***@example.com", "length": 6, "expiresIn": 600, "resendIn": 30}},
    "code": "460"
  }}`;
  const pwdChange = `{"LL": {
    "control": "jdev/sys/getjwt/...",
    "value": {},
    "code": "401",
    "reason": "pwdChangeRequired"
  }}`;
  const answers = [mfa, pwdChange];
  mockMiniserver(t, () => new TextMessage(answers.shift()));
  const client = createClient(await tempDir(t), { tokenPersistenceEnabled: false });

  await assert.rejects(authOf(client).tokenHandler.acquireToken(), {
    name: 'LoxoneAuthError',
    kind: 'mfaRequired',
    code: 460,
    reason: undefined,
    otp: { mail: 'sent', to: 'a***@example.com', length: 6, expiresIn: 600, resendIn: 30 },
    message: /^Acquiring token failed: Multi-Factor Authentication required, a login code was sent to a\*\*\*@example\.com \(code 460\)$/,
  });
  await assert.rejects(authOf(client).tokenHandler.acquireToken(), {
    kind: 'passwordChangeRequired',
    code: 401,
    reason: 'pwdChangeRequired',
    otp: undefined,
    message: /\(code 401, reason pwdChangeRequired\)$/,
  });
  assert.equal(authOf(client).tokenHandler.token, undefined);
});

const tokenErrorCases = [
  {
    code: 401,
    reason: undefined,
    kind: 'invalidCredentials',
    message: /token is invalid or expired/,
  },
  {
    code: 401,
    reason: 'pwdChangeRequired',
    kind: 'passwordChangeRequired',
    message: /new password/,
  },
  {
    code: 478,
    reason: undefined,
    kind: 'invalidCredentials',
    message: /Multi-Factor Authentication was enabled/,
  },
];

for (const { code, reason, kind, message } of tokenErrorCases) {
  void test(`authwithtoken error ${code}${reason ? ` ${reason}` : ''} is reported as ${kind}`, async (t) => {
    mockMiniserver(t, (cmd) => response(code, {}, reason, cmd));
    const client = createClient(await tempDir(t), { tokenPersistenceEnabled: false });
    await assert.rejects(authOf(client).tokenHandler.authenticateWithToken('jwt'), (error) => {
      assert.ok(error instanceof LoxoneAuthError);
      assert.equal(error.kind, kind);
      assert.equal(error.retryable, false);
      assert.match(error.message, /^Authenticating with token failed: /);
      assert.match(error.message, message);
      return true;
    });
  });
}

void test('scheduled refresh stops on non-retryable errors and retries transient ones', async (t) => {
  const answers = [response(401, {}, 'pwdChangeRequired'), response(503)];
  const send = mockMiniserver(t, () => answers.shift());
  const handler = authOf(createClient(await tempDir(t), { tokenPersistenceEnabled: false })).tokenHandler;
  handler.token = 'jwt';
  handler.validUntilDateUTC = new Date(Date.now() + 86_400_000);

  await assert.rejects(handler.refreshToken(), { kind: 'passwordChangeRequired' });
  answers.unshift(response(401, {}, 'pwdChangeRequired'));
  await handler.runScheduledRefresh(86_400_000);
  assert.match(send.mock.calls[1].arguments[0], /^jdev\/sys\/refreshjwt\//);
  assert.equal(handler.refreshTimer, undefined);

  await handler.runScheduledRefresh(86_400_000);
  assert.notEqual(handler.refreshTimer, undefined);
  handler.clearScheduledRefresh();
  assert.equal(send.mock.callCount(), 3);
});

void test('a scheduled refresh failing after clearScheduledRefresh() does not schedule a retry', async (t) => {
  const answer = Promise.withResolvers();
  mockMiniserver(t, () => answer.promise);
  const handler = authOf(createClient(await tempDir(t), { tokenPersistenceEnabled: false })).tokenHandler;
  handler.token = 'jwt';
  handler.validUntilDateUTC = new Date(Date.now() + 86_400_000);

  const refresh = handler.runScheduledRefresh(86_400_000);
  // e.g. disconnect() while the refresh waits for the Miniserver
  handler.clearScheduledRefresh();
  answer.resolve(response(503));
  await refresh;

  assert.equal(handler.refreshTimer, undefined);
});

void test('connect reports a mocked MFA response and does not reconnect', async (t) => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  t.mock.method(Auth.prototype, 'getPublicKey', async function () {
    this.publicKey = publicKey;
    return Promise.resolve();
  });
  t.mock.method(WebSocketConnection.prototype, 'connect', async () => Promise.resolve());
  t.mock.method(WebSocketConnection.prototype, 'sendUnencryptedTextCommand', async (cmd) => Promise.resolve(response(200, '', undefined, cmd)));
  const send = mockMiniserver(t, (cmd) => response(460, { otp: { mail: 'sent', to: 'a***@example.com' } }, undefined, cmd));
  const client = createClient(await tempDir(t), { autoReconnectEnabled: true });
  t.mock.method(client, 'checkVersion', async () => Promise.resolve());
  const autoReconnect = Reflect.get(client, 'autoReconnect');
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  await assert.rejects(client.connect(), { kind: 'mfaRequired' });
  assert.equal(client.state, LoxoneClientState.error);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, 'mfaRequired');
  assert.deepEqual(failures[0].otp, { mail: 'sent', to: 'a***@example.com' });
  assert.match(failures[0].message, /\(code 460\): no mfaCodeProvider is configured/);
  assert.equal(failures[0].cause.code, 460);
  assert.equal(send.mock.callCount(), 1);
  assert.match(send.mock.calls[0].arguments[0], /^jdev\/sys\/getjwt\//);

  // the Miniserver closes the websocket after a failed login
  Reflect.get(client, 'webSocketConnection').emit('disconnected', 'closed');
  assert.equal(autoReconnect.autoReconnectingInProgress, false);
  assert.equal(send.mock.callCount(), 1);
});

// Mocks the transport so connect() runs the full authentication against `handler`
function mockConnect(t, handler) {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  t.mock.method(Auth.prototype, 'getPublicKey', async function () {
    this.publicKey = publicKey;
    return Promise.resolve();
  });
  const connect = t.mock.method(WebSocketConnection.prototype, 'connect', async function () {
    this.emit('connected');
    return Promise.resolve();
  });
  t.mock.method(WebSocketConnection.prototype, 'sendUnencryptedTextCommand', async (cmd) => Promise.resolve(response(200, '', undefined, cmd)));
  const send = mockMiniserver(t, handler);
  return { connect, send };
}

function createMfaClient(t, mfaCodeProvider, options = {}) {
  const client = new LoxoneClient('localhost', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    keepAliveEnabled: false,
    mfaCodeProvider,
    ...options,
  });
  t.mock.method(client, 'checkVersion', async () => Promise.resolve());
  t.after(() => authOf(client).tokenHandler.clearScheduledRefresh());
  return client;
}

const otpHashOf = (code) => createHmac('sha256', Buffer.from('00', 'hex')).update(code).digest('hex');
// a promise that never settles, like a provider waiting for input
const pending = async () => new Promise(() => null);
const sent = { mail: 'sent', to: 'a***@example.com', length: 6, expiresIn: 600, resendIn: 30 };

void test('connect acquires the token with the login code on a new connection', async (t) => {
  const answers = [response(460, { otp: sent }), response(463, { otp: { attemptsLeft: 4 } }), response(200, { token: 'jwt', validUntil: validUntil(86400) })];
  const { connect, send } = mockConnect(t, () => answers.shift());
  const requests = [];
  const codes = ['111111', ' 123456\n'];
  const client = createMfaClient(t, async (request) => {
    requests.push(request);
    return Promise.resolve(codes.shift());
  });
  const states = [];
  client.on('stateChanged', (state) => states.push(state));
  const events = [];
  for (const event of ['connected', 'disconnected', 'authenticated', 'ready']) client.on(event, () => events.push(event));

  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(authOf(client).tokenHandler.token, 'jwt');
  // sending the login code on a new connection is part of authenticating
  assert.deepEqual(states, ['connecting', 'connected', 'authenticating', 'waitingForMfaCode', 'authenticated', 'ready']);
  assert.deepEqual(events, ['connected', 'connected', 'connected', 'authenticated', 'ready']);
  assert.equal(connect.mock.callCount(), 3);
  const commands = send.mock.calls.map((call) => call.arguments[0]);
  assert.doesNotMatch(commands[0], /\?otp=/);
  assert.ok(commands[1].endsWith(`?otp=${otpHashOf('111111')}`));
  assert.ok(commands[2].endsWith(`?otp=${otpHashOf('123456')}`));

  assert.equal(requests[0].to, 'a***@example.com');
  assert.equal(requests[0].length, 6);
  assert.equal(requests[0].username, 'user');
  assert.equal(requests[0].error.code, 460);
  assert.ok(Math.abs(requests[0].expiresAt.getTime() - Date.now() - 600_000) < 5000);
  // a wrong code keeps the expiry, recipient and length of the code that was sent, 463 only tells the attempts left
  assert.equal(requests[1].attemptsLeft, 4);
  assert.equal(requests[1].expiresAt, requests[0].expiresAt);
  assert.equal(requests[1].to, 'a***@example.com');
  assert.equal(requests[1].length, 6);
});

void test('Multi-Factor Authentication over the network, like a recorded Gen.1 login', async (t) => {
  const miniserver = new FakeMiniserver({ mfa: { user: 'a***@example.com' } });
  const network = new FakeNetwork().listen('192.168.1.47:80', miniserver, { local: true });
  const requests = [];
  const client = new LoxoneClient('192.168.1.47', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    keepAliveEnabled: false,
    autoReconnectEnabled: false,
    networkAdapter: network,
    // a wrong code first, then the one from the email
    mfaCodeProvider: async (request) => {
      requests.push(request);
      const { code } = miniserver.mails[0];
      const wrongCode = code === '000000' ? '111111' : '000000';
      return Promise.resolve(requests.length === 1 ? wrongCode : code);
    },
  });
  t.after(async () => client.disconnect());

  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(miniserver.mails.length, 1);
  assert.equal(requests[0].to, 'a***@example.com');
  assert.equal(requests[0].length, 6);
  assert.equal(requests[1].attemptsLeft, 4);
  // the Miniserver closes the websocket after 460 and 463, the code is sent on new connections
  assert.equal(miniserver.sessions.length, 3);
  assert.deepEqual(
    miniserver.sessions.map((session) => session.socket.readyState),
    [FakeWebSocket.CLOSED, FakeWebSocket.CLOSED, FakeWebSocket.OPEN],
  );
  assert.equal(miniserver.tokens.size, 1);
  // every connection exchanges a new AES key and IV, so encrypted commands cannot be replayed on another connection
  const sessionKeys = miniserver.sessions.map(({ aes }) => `${aes.key.toString('hex')}:${aes.iv.toString('hex')}`);
  assert.equal(new Set(sessionKeys).size, 3);

  // killtoken is not answered, the Miniserver closes the websocket
  const disconnects = [];
  client.on('disconnected', (reason) => disconnects.push(reason));
  const started = Date.now();
  await client.disconnect({ killToken: true });
  assert.ok(Date.now() - started < 1000, `disconnected after ${Date.now() - started}ms`);
  assert.equal(client.state, LoxoneClientState.disconnected);
  assert.deepEqual(disconnects, ['Closed with code 1000, reason: normally closed']);
  assert.equal(miniserver.tokens.size, 0);
  assert.match(miniserver.sessions[2].commands.at(-1), /^jdev\/sys\/killtoken\//);
});

void test('connect fails without asking for a code when no attempts are left', async (t) => {
  mockConnect(t, () => response(463, { otp: { attemptsLeft: 0 } }));
  const provider = t.mock.fn(async () => Promise.resolve('123456'));
  const client = createMfaClient(t, provider);
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  await assert.rejects(client.connect(), { code: 463 });
  assert.equal(client.state, LoxoneClientState.error);
  assert.equal(provider.mock.callCount(), 0);
  assert.equal(failures[0].code, 463);
});

void test('connect fails when the login code expires or the provider returns an invalid code', async (t) => {
  for (const [provider, message] of [
    [pending, /no login code was supplied until it expired/],
    [async () => Promise.resolve('12345'), /returned an invalid code, expected 6 digits/],
    [async () => Promise.reject(new Error('boom')), /login code provider failed: boom/],
  ]) {
    const { send } = mockConnect(t, () => response(460, { otp: { ...sent, expiresIn: 0.05 } }));
    const client = createMfaClient(t, provider, { autoReconnectEnabled: true });
    const failures = [];
    client.on('authenticationFailed', (error) => failures.push(error));

    await assert.rejects(client.connect(), { kind: 'mfaRequired', message });
    assert.equal(client.state, LoxoneClientState.error);
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, message);
    assert.equal(Reflect.get(client, 'autoReconnect').autoReconnectingInProgress, false);
    assert.equal(send.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

void test('disconnect stops waiting for the login code', async (t) => {
  mockConnect(t, () => response(460, { otp: sent }));
  let signal;
  const client = createMfaClient(t, async (request) => {
    signal = request.signal;
    return pending();
  });
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  const connecting = client.connect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.state, LoxoneClientState.waitingForMfaCode);
  await client.disconnect();
  await connecting;
  assert.equal(signal.aborted, true);
  assert.equal(client.state, LoxoneClientState.disconnected);
  assert.equal(failures.length, 0);
});

void test('file provider ignores stale and invalid codes and removes the file', async (t) => {
  const file = path.join(await tempDir(t), '..', 'mfa-code');
  await writeFile(file, '999999');
  const logs = [];
  const provider = fileMfaCodeProvider(file, { pollIntervalMs: 10 });
  const code = provider({
    length: 6,
    to: 'a***@example.com',
    expiresAt: new Date(Date.now() + 60_000),
    signal: new AbortController().signal,
    log: (message) => logs.push(message),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await writeFile(file, '12345');
  await new Promise((resolve) => setTimeout(resolve, 30));
  await writeFile(file, '123456\n');

  assert.equal(await code, '123456');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.match(logs[0], /mfa-code/);
  assert.match(logs[1], /Ignoring invalid login code/);

  const abort = new AbortController();
  const waiting = provider({ expiresAt: new Date(), signal: abort.signal, log: () => null });
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
});

void test('consoleMfaCodeProvider prompts until a valid login code is entered', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  // colors are forced with FORCE_COLOR
  output.on('data', (chunk) => (written += stripVTControlCharacters(chunk.toString())));
  const request = { length: 6, to: 'a***@example.com', expiresAt: new Date(Date.now() + 60_000), attemptsLeft: 2, log: () => null };
  const provider = consoleMfaCodeProvider({ input, output });

  const code = provider({ ...request, signal: new AbortController().signal });
  // piped input arrives at once
  input.write('12345\n 123456 \n');
  assert.equal(await code, '123456');
  assert.match(written, /^\n>> Enter the 6-digit login code sent to a\*\*\*@example\.com .*2 attempts left\): /);
  assert.match(written, /Invalid login code, expected 6 digits/);

  const abort = new AbortController();
  const waiting = provider({ ...request, signal: abort.signal });
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });

  const ended = provider({ ...request, signal: new AbortController().signal });
  input.end();
  await assert.rejects(ended, /Input closed before a login code was entered/);
});

void test('a response is matched to its command when the Miniserver drops the query string', async (t) => {
  const command = 'jdev/sys/getjwt/hash/user/2/uuid/info?otp=abc';
  const connection = new WebSocketConnection(Reflect.get(createClient(''), 'log'), 1000, false, fakeNetwork(t));
  Reflect.set(connection, 'ws', { readyState: 1, send: () => null });
  const pendingResponse = connection.sendUnencryptedTextCommand(command);

  Reflect.set(Reflect.get(connection, 'decoder'), 'nextExpectedMessageType', 0);
  const control = 'jdev/sys/getjwt/hash/user/2/uuid/info';
  connection.handleMessage(Buffer.from(JSON.stringify({ LL: { control, value: { token: 'jwt' }, code: '200' } })), false);
  assert.equal((await pendingResponse).value.token, 'jwt');
});

// Connects a preferLocalConnection client remotely, answering the structure file with `msInfo`; `connectLocal` handles the local connection
async function connectPreferLocal(t, { address = '203.0.113.10', apiKey, msInfo, connectLocal = async () => Promise.resolve() }) {
  const { connect } = mockConnect(t, (cmd) =>
    cmd.startsWith('authwithtoken') ? response(200, { validUntil: validUntil(86400) }) : response(200, { token: 'jwt', validUntil: validUntil(86400) }),
  );
  connect.mock.mockImplementation(async function (url, timeout) {
    if (connect.mock.callCount() > 0) return connectLocal(url, timeout);
    this.emit('connected');
    return Promise.resolve();
  });
  const networkAdapter = fakeNetwork(t, { fetch: answerLL({ version: '17.3.1.2', ...apiKey }) });
  const file = t.mock.method(WebSocketConnection.prototype, 'sendUnencryptedFileCommand', async () => Promise.resolve({ data: { msInfo } }));
  const client = new LoxoneClient(address, 'user', 'pass', { logLevel: LogLevel.NONE, keepAliveEnabled: false, preferLocalConnection: true, networkAdapter });
  t.after(() => authOf(client).tokenHandler.clearScheduledRefresh());
  const remote = { connection: Reflect.get(client, 'webSocketConnection'), auth: authOf(client) };
  const info = t.mock.method(Reflect.get(client, 'log'), 'info');
  const warn = t.mock.method(Reflect.get(client, 'log'), 'warn');
  await client.connect();
  const logs = (mock) => mock.mock.calls.map((call) => call.arguments[0]);
  return { client, connect, file, remote, info: logs(info), warn: logs(warn) };
}

void test('preferLocalConnection upgrades a remote connection to the local address with the current token', async (t) => {
  const msInfo = { localUrl: '192.168.1.47', serialNr: '504F94123456' };
  const { client, connect, remote, info } = await connectPreferLocal(t, { apiKey: { local: false, httpsStatus: 1 }, msInfo });

  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(connect.mock.callCount(), 2);
  const [url, timeout] = connect.mock.calls[1].arguments;
  assert.equal(url.origin, 'https://192-168-1-47.504f94123456.dyndns.loxonecloud.com');
  assert.ok(timeout > 0);
  const local = Reflect.get(client, 'webSocketConnection');
  assert.equal(local, connect.mock.calls[1].this);
  assert.notEqual(local, remote.connection);
  assert.notEqual(authOf(client), remote.auth);
  assert.equal(authOf(client).tokenHandler.token, 'jwt');
  // the remote connection is closed without triggering a reconnect, events now come from the local one
  assert.equal(remote.connection.listenerCount('disconnected'), 0);
  assert.ok(local.listenerCount('disconnected') > 0);
  assert.ok(info.some((message) => message.startsWith('Switched to local connection https://192-168-1-47.')));
});

void test('preferLocalConnection stays on the remote connection when the local one fails', async (t) => {
  const { client, connect, remote, warn } = await connectPreferLocal(t, {
    apiKey: { local: false },
    msInfo: { localUrl: '192.168.1.47:8080' },
    connectLocal: async () => Promise.reject(new Error('Opening handshake has timed out')),
  });

  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(connect.mock.calls[1].arguments[0].origin, 'http://192.168.1.47:8080');
  assert.equal(Reflect.get(client, 'webSocketConnection'), remote.connection);
  assert.equal(authOf(client), remote.auth);
  assert.ok(warn.some((message) => message.startsWith('Local connection to http://192.168.1.47:8080 not successful, staying on http://203.0.113.10')));
});

void test('preferLocalConnection keeps a local connection', async (t) => {
  for (const [address, apiKey] of [
    // the Miniserver reports the client in its subnet
    ['203.0.113.10', { local: true }],
    // a private address reached from another subnet, e.g. via VPN
    ['10.8.0.2', { local: false }],
  ]) {
    const { connect, file } = await connectPreferLocal(t, { address, apiKey, msInfo: { localUrl: '192.168.1.47' } });
    assert.equal(connect.mock.callCount(), 1, address);
    assert.equal(file.mock.callCount(), 0, address);
    t.mock.restoreAll();
  }
});
