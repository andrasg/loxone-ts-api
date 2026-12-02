import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { AnsiLogger, LogLevel } from 'node-ansi-logger';

import { LoxoneAbortError, LoxoneAuthError, UnsupportedFirmwareError } from '../dist/Errors/index.js';
import { LoxoneClient, consoleMfaCodeProvider, fileMfaCodeProvider, LoxoneClientState } from '../dist/index.js';
import TokenCache from '../dist/Services/TokenCache.js';
import TokenCommands from '../dist/Services/TokenCommands.js';
import TokenRefresher from '../dist/Services/TokenRefresher.js';
import TokenStore from '../dist/Services/TokenStore.js';
import WebSocketTransport from '../dist/Services/WebSocketTransport.js';
import TextMessage from '../dist/WebSocketMessages/TextMessage.js';
import { FakeMiniserver, FakeNetwork, FakeWebSocket } from './fakeMiniserver.mjs';

const log = new AnsiLogger({ logName: 'test', logLevel: LogLevel.NONE });
const address = '192.168.1.47';
// the serial number of the FakeMiniserver
const serialNr = '50:4F:94:12:34:56';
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

// Token commands over a websocket whose encrypted commands are answered by `handler`
function tokenCommands(t, handler) {
  const transport = new WebSocketTransport(log, 1000, false, new FakeNetwork());
  t.mock.method(transport, 'sendEncryptedTextCommand', async (command) =>
    Promise.resolve(command.startsWith('jdev/sys/getkey2/') ? response(200, { key: '00', salt: 'salt', hashAlg: 'SHA256' }, undefined, command) : handler(command)),
  );
  return new TokenCommands(log, transport, 'user');
}

/**
 * A Miniserver at 192.168.1.47 and a client connecting to it
 * @param {import('node:test').TestContext} t the test, disconnecting the clients after it
 * @param {object} [miniserverOptions] options of the FakeMiniserver
 * @returns {{ miniserver: FakeMiniserver, network: FakeNetwork, createClient: (options?: object) => LoxoneClient }} the Miniserver, network and client factory
 */
function fakeMiniserver(t, miniserverOptions = {}) {
  const miniserver = new FakeMiniserver(miniserverOptions);
  const network = new FakeNetwork().listen(`${address}:80`, miniserver, { local: true });
  const createClient = (options = {}) => {
    const client = new LoxoneClient(address, 'user', 'pass', {
      logLevel: LogLevel.NONE,
      autoReconnectEnabled: false,
      keepAliveEnabled: false,
      networkAdapter: network,
      ...options,
    });
    t.after(async () => client.disconnect({ killToken: false }).catch(() => null));
    return client;
  };
  return { miniserver, network, createClient };
}

// Answers encrypted commands starting with `prefix` with `answer(session, command)`, unless it returns undefined
function intercept(t, miniserver, prefix, answer) {
  const original = miniserver.handleEncrypted.bind(miniserver);
  return t.mock.method(miniserver, 'handleEncrypted', (session, command) => (command.startsWith(prefix) ? answer(session, command) : undefined) ?? original(session, command));
}

const sessionCommands = (miniserver, prefix) => miniserver.sessions.flatMap((session) => session.commands).filter((command) => command.startsWith(prefix));

void test('acquired token is persisted per token type in a private folder and reused by another client', async (t) => {
  const dir = await tempDir(t);
  const { miniserver, createClient } = fakeMiniserver(t);
  const options = { tokenPersistenceEnabled: true, tokenPersistencePath: dir, tokenType: 'app' };

  const first = createClient(options);
  await first.connect();
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password');
  assert.match(sessionCommands(miniserver, 'jdev/sys/getjwt/')[0], /^jdev\/sys\/getjwt\/[^/]+\/user\/4\//);
  // Windows has no POSIX permissions
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode.toString(8).slice(-3), '700');
  }
  await first.disconnect();

  const second = createClient(options);
  await second.connect();
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'token');
  assert.equal(second.token, first.token);
  await second.disconnect();

  // tokens are stored per token type, a web token requests web permission
  const web = createClient({ ...options, tokenType: 'web' });
  await web.connect();
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password');
  assert.match(sessionCommands(miniserver, 'jdev/sys/getjwt/').at(-1), /^jdev\/sys\/getjwt\/[^/]+\/user\/2\//);
});

void test('expired or rejected persisted tokens are discarded', async (t) => {
  const dir = await tempDir(t);
  const store = new TokenStore(log, dir, 'user', 'web');
  store.identify(serialNr);

  // an expired token is not sent
  await store.save('expired', String(validUntil(-60)));
  assert.equal(await new TokenCache(log, store).find(), undefined);
  assert.equal(await store.load(), undefined);

  // a rejected one is replaced by a password login on a new websocket, as the Miniserver closes the rejecting one
  await store.save('rejected', String(validUntil(86400)));
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient({ tokenPersistenceEnabled: true, tokenPersistencePath: dir });
  await client.connect();
  assert.equal(sessionCommands(miniserver, 'authwithtoken/').length, 1);
  assert.equal(miniserver.sessions.length, 2);
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password');
  assert.equal((await store.load()).token, client.token);
});

void test('token and tokenValidUntil expose the token in use until it is killed', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient();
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
  const other = createClient();
  await other.connect({ token });
  assert.equal(other.token, token);
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'token');
  await other.disconnect({ killToken: false });

  // the default keeps a token supplied to connect(), as its lifetime is managed by the caller
  await client.connect({ token });
  await client.disconnect();
  assert.ok(miniserver.tokens.has(token));
  assert.equal(client.token, token);

  // killing it explicitly invalidates it on the Miniserver and forgets it
  await client.connect({ token });
  await client.disconnect({ killToken: true });
  assert.equal(miniserver.tokens.has(token), false);
  assert.equal(client.token, undefined);
  assert.equal(client.tokenValidUntil, undefined);
});

void test('an invalid token passed to connect falls back to the password', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient();
  await client.connect({ token: 'unknown' });
  // the Miniserver closes the websocket rejecting the token, the password is sent on a new one
  assert.equal(miniserver.sessions.length, 2);
  assert.equal(miniserver.sessions[1].authenticatedWith, 'password');
  assert.notEqual(client.token, 'unknown');
  // the token acquired instead is not the caller's, so the default kills it
  const acquired = client.token;
  await client.disconnect();
  assert.equal(miniserver.tokens.has(acquired), false);
});

void test('disconnect kills the token unless it is persisted', async (t) => {
  for (const tokenPersistenceEnabled of [true, false]) {
    const dir = await tempDir(t);
    const { miniserver, createClient } = fakeMiniserver(t);
    const client = createClient({ tokenPersistenceEnabled, tokenPersistencePath: dir });
    await client.connect();
    const { token } = client;
    await client.disconnect();
    assert.equal(miniserver.tokens.has(token), tokenPersistenceEnabled);
    assert.equal(sessionCommands(miniserver, 'jdev/sys/killtoken/').length, tokenPersistenceEnabled ? 0 : 1);
  }
});

void test('killing a token removes it from the store', async (t) => {
  const dir = await tempDir(t);
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient({ tokenPersistenceEnabled: true, tokenPersistencePath: dir });
  await client.connect();
  await client.disconnect({ killToken: true });
  assert.equal(miniserver.tokens.size, 0);
  const store = new TokenStore(log, dir, 'user', 'web');
  store.identify(serialNr);
  assert.equal(await store.load(), undefined);
});

void test('connect reuses the persisted token per Miniserver serial number and username, at any of its addresses', async (t) => {
  const dir = await tempDir(t);
  const miniserver = new FakeMiniserver({ users: { user: 'pass', other: 'pass' } });
  const otherMiniserver = new FakeMiniserver({ serialNr: '504F94654321' });
  const networkAdapter = new FakeNetwork()
    .listen('192.168.1.47:80', miniserver, { local: true })
    .listen('192.168.1.48:80', miniserver, { local: true })
    .listen('192.168.1.49:80', otherMiniserver, { local: true });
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
    return client;
  };

  const first = await connect();
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password');
  const { token } = first;
  await first.disconnect();
  assert.ok(miniserver.tokens.has(token), 'disconnect must keep a persisted token');

  for (const address of ['192.168.1.47', 'http://192.168.1.48']) {
    const client = await connect(address);
    assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'token', `the token must be reused at ${address}`);
    assert.equal(client.token, token);
    await client.disconnect();
  }
  assert.equal(miniserver.tokens.size, 1);

  const other = await connect('192.168.1.47', 'other');
  assert.equal(miniserver.sessions.at(-1).authenticatedWith, 'password', 'other must not use the token of user');
  assert.notEqual(other.token, token);

  await connect('192.168.1.49');
  assert.equal(otherMiniserver.sessions.at(-1).authenticatedWith, 'password');
  assert.equal(sessionCommands(otherMiniserver, 'authwithtoken/').length, 0, 'another Miniserver must not get the token');
});

void test('a refreshed token replaces the persisted one', async (t) => {
  const dir = await tempDir(t);
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient({ tokenPersistenceEnabled: true, tokenPersistencePath: dir });
  await client.connect();
  const { token } = client;

  await client.refreshToken();
  assert.equal(sessionCommands(miniserver, 'jdev/sys/refreshjwt/').length, 1);
  assert.notEqual(client.token, token);
  assert.ok(miniserver.tokens.has(client.token));
  const store = new TokenStore(log, dir, 'user', 'web');
  store.identify(serialNr);
  assert.equal((await store.load()).token, client.token);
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
    const commands = tokenCommands(t, () => response(code, value, reason));
    await assert.rejects(commands.acquireToken('pass', 'web', 'uuid'), (error) => {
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
  const store = new TokenStore(log, dir, 'user', 'web');
  store.identify(serialNr);
  await store.save('jwt', String(validUntil(86400)));
  const { miniserver, createClient } = fakeMiniserver(t);
  intercept(t, miniserver, 'authwithtoken/', () => [401, {}, 'pwdChangeRequired']);
  const client = createClient({ tokenPersistenceEnabled: true, tokenPersistencePath: dir, autoReconnectEnabled: true });

  await assert.rejects(client.connect(), { kind: 'passwordChangeRequired' });
  assert.equal(client.state, LoxoneClientState.error);
  assert.equal(sessionCommands(miniserver, 'authwithtoken/').length, 1);
  assert.equal(sessionCommands(miniserver, 'jdev/sys/getjwt/').length, 0);
  assert.equal(await store.load(), undefined);
  assert.deepEqual(miniserver.openSessions, []);
});

void test('non-retryable authentication errors stop auto-reconnect until the next connect', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, { users: { user: 'other' } });
  const client = createClient({ autoReconnectEnabled: true });
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  await assert.rejects(client.connect(), { kind: 'invalidCredentials' });
  assert.equal(client.state, LoxoneClientState.error);
  assert.equal(failures.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(miniserver.sessions.length, 1);
  assert.deepEqual(miniserver.openSessions, []);

  // transient errors keep reconnecting
  miniserver.users.user = 'pass';
  let unavailable = true;
  intercept(t, miniserver, 'jdev/sys/getjwt/', () => (unavailable ? ((unavailable = false), [503, {}]) : undefined));
  const states = [];
  client.on('stateChanged', (state) => states.push(state));
  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(failures.length, 2);
  assert.equal(failures[1].code, 503);
  assert.equal(miniserver.sessions.length, 3);
  assert.deepEqual(miniserver.openSessions, [miniserver.sessions[2]]);
  assert.deepEqual(states, ['connecting', 'connected', 'authenticating', 'reconnecting', 'connected', 'authenticating', 'authenticated', 'ready']);
});

void test('connect stops on unsupported firmware versions without reconnecting', async (t) => {
  for (const [version, supported] of [
    ['10.5.12.4', false],
    ['11.1.9.3', false],
    ['11.2.0.1', true],
    ['17.3.1.2', true],
  ]) {
    const { miniserver, createClient } = fakeMiniserver(t, { version });
    const client = createClient({ autoReconnectEnabled: true });
    if (supported) {
      await client.connect();
      await client.disconnect();
      continue;
    }
    await assert.rejects(client.connect(), UnsupportedFirmwareError);
    assert.equal(client.state, LoxoneClientState.error, version);
    assert.equal(miniserver.sessions.length, 0);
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
  const commands = tokenCommands(t, () => new TextMessage(answers.shift()));

  await assert.rejects(commands.acquireToken('pass', 'web', 'uuid'), {
    name: 'LoxoneAuthError',
    kind: 'mfaRequired',
    code: 460,
    reason: undefined,
    otp: { mail: 'sent', to: 'a***@example.com', length: 6, expiresIn: 600, resendIn: 30 },
    message: /^Acquiring token failed: Multi-Factor Authentication required, a login code was sent to a\*\*\*@example\.com \(code 460\)$/,
  });
  await assert.rejects(commands.acquireToken('pass', 'web', 'uuid'), {
    kind: 'passwordChangeRequired',
    code: 401,
    reason: 'pwdChangeRequired',
    otp: undefined,
    message: /\(code 401, reason pwdChangeRequired\)$/,
  });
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
    const commands = tokenCommands(t, (cmd) => response(code, {}, reason, cmd));
    await assert.rejects(commands.authenticateWithToken('jwt'), (error) => {
      assert.ok(error instanceof LoxoneAuthError);
      assert.equal(error.kind, kind);
      assert.equal(error.retryable, false);
      assert.match(error.message, /^Authenticating with token failed: /);
      assert.match(error.message, message);
      return true;
    });
  });
}

const pwdChangeRequired = () => LoxoneAuthError.fromResponse('Refreshing token', response(401, {}, 'pwdChangeRequired'), 'token');
const unavailable = () => LoxoneAuthError.fromResponse('Refreshing token', response(503), 'token');

void test('scheduled refresh retries failed renewals regardless of the error', async (t) => {
  const answers = [pwdChangeRequired(), unavailable()];
  const renew = t.mock.fn(async () => Promise.reject(answers.shift() ?? unavailable()));
  const refresher = new TokenRefresher(log, () => new Date(Date.now() + 86_400_000), renew);
  t.after(() => refresher.stop());
  const run = () => Reflect.get(refresher, 'run').call(refresher);

  await run();
  assert.notEqual(Reflect.get(refresher, 'timer'), undefined);
  assert.equal(Reflect.get(refresher, 'retries'), 1);
  for (let retry = 0; retry < 5; retry++) await run();
  assert.notEqual(Reflect.get(refresher, 'timer'), undefined);
  assert.equal(Reflect.get(refresher, 'retries'), 6);
  refresher.stop();
  assert.equal(Reflect.get(refresher, 'timer'), undefined);
  assert.equal(renew.mock.callCount(), 6);
});

void test('a refresh failing after the refresher was stopped does not schedule a retry', async () => {
  const answer = Promise.withResolvers();
  let signal;
  const refresher = new TokenRefresher(
    log,
    () => new Date(Date.now() + 86_400_000),
    (renewSignal) => {
      signal = renewSignal;
      return answer.promise;
    },
  );

  const refresh = Reflect.get(refresher, 'run').call(refresher);
  // e.g. the connection closes while the refresh waits for the Miniserver
  refresher.stop();
  assert.equal(signal.aborted, true);
  answer.reject(unavailable());
  await refresh;

  assert.equal(Reflect.get(refresher, 'timer'), undefined);
});

void test('a supplied token is not refreshed, expiring and expired are notified instead', async (t) => {
  const renew = t.mock.fn(async () => Promise.resolve());
  const notified = [];
  let supplied = true;
  let expiry = new Date(Date.now() + 3_600_000);
  const refresher = new TokenRefresher(log, () => expiry, renew, {
    isSupplied: () => supplied,
    expiring: (expiresAt) => notified.push(['expiring', expiresAt]),
    expired: (expiredAt) => notified.push(['expired', expiredAt]),
  });
  t.after(() => refresher.stop());

  // notified exactly when it would be refreshed
  refresher.start();
  assert.ok(Math.abs(Reflect.get(refresher, 'timer')._idleTimeout - 1_800_000) < 100);

  expiry = new Date(Date.now() + 20);
  await Reflect.get(refresher, 'run').call(refresher);
  assert.deepEqual(notified, [['expiring', expiry]]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(notified, [
    ['expiring', expiry],
    ['expired', expiry],
  ]);
  assert.equal(Reflect.get(refresher, 'timer'), undefined);

  // once the client manages the token, it is refreshed again
  supplied = false;
  expiry = new Date(Date.now() + 3_600_000);
  await Reflect.get(refresher, 'run').call(refresher);
  assert.equal(renew.mock.callCount(), 1);
  assert.equal(notified.length, 2);
});

void test('a managed token emits expired after renewal fails until expiry', async (t) => {
  const expired = [];
  const expiry = new Date(Date.now() + 20);
  const refresher = new TokenRefresher(
    log,
    () => expiry,
    async () => Promise.reject(unavailable()),
    {
      isSupplied: () => false,
      expiring: () => assert.fail('managed token should not emit expiring'),
      expired: (expiredAt) => expired.push(expiredAt),
    },
  );
  t.after(() => refresher.stop());

  refresher.start();
  await Reflect.get(refresher, 'run').call(refresher);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(expired, [expiry]);
  assert.equal(Reflect.get(refresher, 'timer'), undefined);
});

void test('refreshToken rejects an expired token instead of acquiring a new one', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient();
  await client.connect();
  const { token } = client;
  Reflect.get(client, 'tokenCache').current.validUntil = validUntil(-60);
  await assert.rejects(client.refreshToken(), /expired and cannot be refreshed/);
  assert.equal(client.token, token);
  assert.equal(sessionCommands(miniserver, 'jdev/sys/getjwt/').length, 1);
  assert.equal(sessionCommands(miniserver, 'jdev/sys/refreshjwt/').length, 0);
});

void test('an explicit refresh during the automatic one shares its renewal', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient();
  await client.connect();
  const refresher = Reflect.get(Reflect.get(client, 'connection'), 'refresher');
  const automatic = Reflect.apply(Reflect.get(refresher, 'run'), refresher, []);
  const explicit = client.refreshToken();
  const [, token] = await Promise.all([automatic, explicit]);
  assert.equal(sessionCommands(miniserver, 'jdev/sys/refreshjwt/').length, 1);
  assert.equal(client.token, token);
});

void test('a supplied token and its renewals remain managed by the caller and are not persisted', async (t) => {
  const dir = await tempDir(t);
  const { miniserver, createClient } = fakeMiniserver(t);
  const issuer = createClient();
  await issuer.connect();
  const { token } = issuer;
  await issuer.disconnect({ killToken: false });

  const client = createClient({ tokenPersistenceEnabled: true, tokenPersistencePath: dir });
  const store = new TokenStore(log, dir, 'user', 'web');
  store.identify(serialNr);
  await client.connect({ token });
  assert.equal(await store.load(), undefined);
  const renewed = await client.refreshToken();
  assert.equal(renewed, client.token);
  assert.notEqual(renewed, token);
  assert.equal(await store.load(), undefined);
  await client.disconnect();
  assert.equal(miniserver.tokens.has(renewed), true);
});

void test('the refresh is scheduled before the token expires, and not back to back', () => {
  for (const [remainingMs, expectedMs] of [
    [86_400_000, 86_400_000 - 7_200_000],
    [3_600_000, 1_800_000],
    [1000, 1000],
  ]) {
    const refresher = new TokenRefresher(
      log,
      () => new Date(Date.now() + remainingMs),
      async () => Promise.resolve(),
    );
    refresher.start();
    const delay = Reflect.get(refresher, 'timer')._idleTimeout;
    refresher.stop();
    assert.ok(Math.abs(delay - expectedMs) < 100, `${remainingMs}: ${delay}`);
  }
});

const otpHashOf = (userKey, code) => createHmac('sha256', userKey).update(code).digest('hex');
// a promise that never settles, like a provider waiting for input
const pending = async () => new Promise(() => null);
const sent = { mail: 'sent', to: 'a***@example.com', length: 6, expiresIn: 600, resendIn: 30 };
const mfa = { mfa: { user: 'a***@example.com' } };
const stateReached = async (client, state) =>
  new Promise((resolve) => {
    const onState = (current) => {
      if (current !== state) return;
      client.off('stateChanged', onState);
      resolve();
    };
    client.on('stateChanged', onState);
  });

void test('connect reports Multi-Factor Authentication without a provider and does not reconnect', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, mfa);
  const client = createClient({ autoReconnectEnabled: true });
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  await assert.rejects(client.connect(), { kind: 'mfaRequired' });
  assert.equal(client.state, LoxoneClientState.error);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, 'mfaRequired');
  assert.deepEqual(failures[0].otp, sent);
  assert.match(failures[0].message, /\(code 460\): no mfaCodeProvider is configured/);
  assert.equal(failures[0].cause.code, 460);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(miniserver.sessions.length, 1);
  assert.equal(miniserver.mails.length, 1);
});

void test('Multi-Factor Authentication over the network, like a recorded Gen.1 login', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, mfa);
  const requests = [];
  const client = createClient({
    // a wrong code first, then the one from the email, with whitespace
    mfaCodeProvider: async (request) => {
      requests.push(request);
      const { code } = miniserver.mails[0];
      const wrongCode = code === '000000' ? '111111' : '000000';
      return Promise.resolve(requests.length === 1 ? wrongCode : ` ${code}\n`);
    },
  });
  const states = [];
  client.on('stateChanged', (state) => states.push(state));
  const events = [];
  for (const event of ['connected', 'disconnected', 'authenticated', 'ready']) client.on(event, () => events.push(event));

  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  // sending the login code on a new connection is part of authenticating
  assert.deepEqual(states, ['connecting', 'connected', 'authenticating', 'waitingForMfaCode', 'authenticating', 'waitingForMfaCode', 'authenticating', 'authenticated', 'ready']);
  assert.deepEqual(events, ['connected', 'authenticated', 'ready']);
  assert.equal(miniserver.mails.length, 1);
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

  // the Miniserver closes the websocket after 460 and 463, the code is sent on new connections
  assert.equal(miniserver.sessions.length, 3);
  assert.deepEqual(
    miniserver.sessions.map((session) => session.socket.readyState),
    [FakeWebSocket.CLOSED, FakeWebSocket.CLOSED, FakeWebSocket.OPEN],
  );
  const getjwt = miniserver.sessions.map((session) => session.commands.find((command) => command.startsWith('jdev/sys/getjwt/')));
  assert.doesNotMatch(getjwt[0], /\?otp=/);
  assert.ok(getjwt[2].endsWith(`?otp=${otpHashOf(miniserver.sessions[2].userKey, miniserver.mails[0].code)}`));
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

void test('a dropped connection reconnects with the token, without asking for a login code again', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, mfa);
  const provider = t.mock.fn(async () => Promise.resolve(miniserver.mails.at(-1).code));
  const client = createClient({ autoReconnectEnabled: true, mfaCodeProvider: provider });
  await client.connect();
  assert.equal(miniserver.sessions.length, 2);

  const reconnected = stateReached(client, LoxoneClientState.ready);
  miniserver.sessions[1].socket.closeByServer();
  await reconnected;
  assert.equal(miniserver.sessions.length, 3);
  assert.equal(miniserver.sessions[2].authenticatedWith, 'token');
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(miniserver.mails.length, 1);
  assert.deepEqual(miniserver.openSessions, [miniserver.sessions[2]]);
});

void test('a reconnected connection that cannot re-enable updates is closed and reconnected', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient({ autoReconnectEnabled: true, commandTimeout: 200 });
  await client.connect();
  await client.enableUpdates();

  // the first reconnect does not answer enabling updates
  const original = miniserver.handleCommand.bind(miniserver);
  t.mock.method(miniserver, 'handleCommand', (session, command) =>
    command === 'jdev/sps/enablebinstatusupdate' && session === miniserver.sessions[1] ? session.commands.push(command) : original(session, command),
  );
  miniserver.sessions[0].socket.closeByServer();
  await t.waitFor(() => assert.equal(sessionCommands(miniserver, 'jdev/sps/enablebinstatusupdate').length, 3), { timeout: 5000 });
  assert.equal(miniserver.sessions.length, 3);
  assert.deepEqual(miniserver.openSessions, [miniserver.sessions[2]]);
  assert.equal(client.state, LoxoneClientState.ready);
});

void test('explicit disconnect clears the request to enable updates on a later connection', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t);
  const client = createClient();
  await client.connect();
  await client.enableUpdates();
  await client.disconnect({ killToken: false });

  await client.connect();
  assert.equal(sessionCommands(miniserver, 'jdev/sps/enablebinstatusupdate').length, 1);
  assert.equal(client.state, LoxoneClientState.ready);
});

void test('connect fails without asking for a code when no attempts are left', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, mfa);
  intercept(t, miniserver, 'jdev/sys/getjwt/', () => [463, { otp: { attemptsLeft: 0 } }]);
  const provider = t.mock.fn(async () => Promise.resolve('123456'));
  const client = createClient({ mfaCodeProvider: provider });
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
    const { miniserver, createClient } = fakeMiniserver(t, mfa);
    intercept(t, miniserver, 'jdev/sys/getjwt/', () => [460, { otp: { ...sent, expiresIn: 0.05 } }]);
    const client = createClient({ mfaCodeProvider: provider, autoReconnectEnabled: true });
    const failures = [];
    client.on('authenticationFailed', (error) => failures.push(error));

    await assert.rejects(client.connect(), { kind: 'mfaRequired', message });
    assert.equal(client.state, LoxoneClientState.error);
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(miniserver.sessions.length, 1);
  }
});

void test('disconnect stops waiting for the login code and rejects connect', async (t) => {
  const { miniserver, createClient } = fakeMiniserver(t, mfa);
  let signal;
  const client = createClient({
    mfaCodeProvider: async (request) => {
      signal = request.signal;
      return pending();
    },
  });
  const failures = [];
  client.on('authenticationFailed', (error) => failures.push(error));

  const waiting = stateReached(client, LoxoneClientState.waitingForMfaCode);
  const connecting = client.connect();
  await waiting;
  await client.disconnect();
  await assert.rejects(connecting, LoxoneAbortError);
  assert.equal(signal.aborted, true);
  assert.equal(client.state, LoxoneClientState.disconnected);
  assert.equal(failures.length, 0);
  assert.deepEqual(miniserver.openSessions, []);
});

void test('the signal of connect cancels connecting, and connect works again afterwards', async (t) => {
  // nothing listens at first, connect keeps retrying
  const miniserver = new FakeMiniserver();
  const network = new FakeNetwork();
  const client = new LoxoneClient(address, 'user', 'pass', { logLevel: LogLevel.NONE, keepAliveEnabled: false, networkAdapter: network });
  t.after(async () => client.disconnect());
  const abort = new AbortController();
  const reconnecting = stateReached(client, LoxoneClientState.reconnecting);
  const connecting = client.connect({ signal: abort.signal });
  await reconnecting;
  abort.abort(new Error('Gave up'));
  await assert.rejects(connecting, (error) => error instanceof LoxoneAbortError && error.cause.message === 'Gave up');
  assert.equal(client.state, LoxoneClientState.disconnected);

  network.listen(`${address}:80`, miniserver, { local: true });
  await client.connect();
  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(miniserver.sessions.length, 1);
});

void test('connect retries until the Miniserver is reachable', async (t) => {
  const miniserver = new FakeMiniserver();
  const network = new FakeNetwork();
  const client = new LoxoneClient(address, 'user', 'pass', { logLevel: LogLevel.NONE, keepAliveEnabled: false, networkAdapter: network });
  t.after(async () => client.disconnect());
  const states = [];
  client.on('stateChanged', (state) => states.push(state));
  const reconnecting = stateReached(client, LoxoneClientState.reconnecting);
  const connecting = client.connect();
  await reconnecting;
  network.listen(`${address}:80`, miniserver, { local: true });
  await connecting;
  assert.equal(client.state, LoxoneClientState.ready);
  assert.deepEqual(states.slice(0, 2), ['connecting', 'reconnecting']);
  assert.deepEqual(miniserver.openSessions, [miniserver.sessions.at(-1)]);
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
