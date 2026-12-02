import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LogLevel } from 'node-ansi-logger';

import { LoxoneClient, LoxoneClientState } from '../dist/index.js';
import { FakeMiniserver, FakeNetwork } from './fakeMiniserver.mjs';

const serialNr = '504F94123456';

async function connect(t, network, address) {
  const client = new LoxoneClient(address, 'user', 'pass', {
    logLevel: LogLevel.NONE,
    keepAliveEnabled: false,
    autoReconnectEnabled: false,
    preferLocalConnection: true,
    networkAdapter: network,
  });
  const log = Reflect.get(client, 'log');
  const messages = { info: t.mock.method(log, 'info'), warn: t.mock.method(log, 'warn') };
  t.after(async () => client.disconnect());
  await client.connect();
  const logged = (level) => messages[level].mock.calls.map((call) => call.arguments[0]);
  return { client, info: logged('info'), warn: logged('warn') };
}

void test('a hostname resolving to a public address switches to the local address in msInfo.localUrl', async (t) => {
  const miniserver = new FakeMiniserver({ serialNr, msInfo: { localUrl: '192.168.1.47' } });
  const network = new FakeNetwork()
    .addHost('loxone.example.com', '203.0.113.10')
    .listen('203.0.113.10:80', miniserver, { local: false })
    .listen('192.168.1.47:80', miniserver, { local: true });

  const { client, info } = await connect(t, network, 'loxone.example.com');

  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(Reflect.get(client, 'baseUrl').origin, 'http://192.168.1.47');
  // the hostname was resolved to decide the connection is remote
  assert.ok(network.calls.some((call) => call.type === 'lookup' && call.target === 'loxone.example.com'));

  const [remote, local] = miniserver.sessions;
  assert.equal(miniserver.sessions.length, 2);
  assert.equal(remote.endpoint, '203.0.113.10:80');
  assert.equal(remote.authenticatedWith, 'password');
  assert.ok(remote.commands.includes('data/LoxAPP3.json'));
  assert.equal(local.endpoint, '192.168.1.47:80');
  // the local connection reuses the token instead of the password
  assert.equal(local.authenticatedWith, 'token');
  assert.deepEqual(miniserver.openSessions, [local]);
  assert.ok(info.includes('Switched to local connection http://192.168.1.47 from http://loxone.example.com'));

  // commands now go through the local connection
  await client.sendTextCommand('jdev/sps/io/light/on');
  assert.equal(local.commands.at(-1), 'jdev/sps/io/light/on');
  assert.ok(!remote.commands.includes('jdev/sps/io/light/on'));
});

void test('an unreachable local address keeps the remote connection', async (t) => {
  const miniserver = new FakeMiniserver({ serialNr, msInfo: { localUrl: '192.168.1.47' } });
  const network = new FakeNetwork().addHost('loxone.example.com', '203.0.113.10').listen('203.0.113.10:80', miniserver, { local: false });

  const { client, warn } = await connect(t, network, 'loxone.example.com');

  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(Reflect.get(client, 'baseUrl').origin, 'http://loxone.example.com');
  assert.ok(network.calls.some((call) => call.type === 'ws' && call.endpoint === '192.168.1.47:80'));
  assert.deepEqual(
    miniserver.openSessions.map((session) => session.endpoint),
    ['203.0.113.10:80'],
  );
  assert.ok(warn.some((message) => message.startsWith('Local connection to http://192.168.1.47 not successful, staying on http://loxone.example.com')));
});

void test('a Gen.2 Miniserver switches to the CloudDNS hostname of its local address, also when DNS drops it', async (t) => {
  const miniserver = new FakeMiniserver({ serialNr, gen2: true, msInfo: { localUrl: '192.168.1.47' } });
  const remoteHost = '203-0-113-10.504f94123456.dyndns.loxonecloud.com';
  // DNS rebind protection: the CloudDNS hostname of the private address does not resolve
  const network = new FakeNetwork()
    .addHost(remoteHost, '203.0.113.10')
    .listen('203.0.113.10:443', miniserver, { local: false, tls: true })
    .listen('192.168.1.47:443', miniserver, { local: true, tls: true });

  const { client } = await connect(t, network, `https://${remoteHost}`);

  assert.equal(client.state, LoxoneClientState.ready);
  assert.equal(Reflect.get(client, 'baseUrl').origin, 'https://192-168-1-47.504f94123456.dyndns.loxonecloud.com');
  assert.deepEqual(
    miniserver.openSessions.map((session) => [session.endpoint, session.authenticatedWith]),
    [['192.168.1.47:443', 'token']],
  );
  // the public key and the websocket of the local connection went to the IP address encoded in the hostname
  const local = network.calls.filter((call) => call.target.startsWith('https://192-168-1-47.') || call.target.startsWith('wss://192-168-1-47.'));
  assert.deepEqual(
    local.map((call) => [call.type, call.endpoint]),
    [
      ['ws', '192.168.1.47:443'],
      ['fetch', '192.168.1.47:443'],
    ],
  );
});

void test('a local connection is kept', async (t) => {
  for (const [address, local] of [
    // the Miniserver reports the client in its subnet
    ['203.0.113.10', true],
    // a private address reached from another subnet, e.g. via VPN
    ['10.8.0.2', false],
  ]) {
    const miniserver = new FakeMiniserver({ serialNr, msInfo: { localUrl: '192.168.1.47' } });
    const network = new FakeNetwork().listen(`${address}:80`, miniserver, { local });

    const { client } = await connect(t, network, address);

    assert.equal(client.state, LoxoneClientState.ready);
    assert.equal(miniserver.sessions.length, 1, address);
    assert.ok(!miniserver.sessions[0].commands.includes('data/LoxAPP3.json'), address);
  }
});
