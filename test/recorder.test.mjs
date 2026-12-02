import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { LogLevel } from 'node-ansi-logger';

import { LoxoneClient, LoxoneClientState } from '../dist/index.js';
import { RecordingNetworkAdapter } from '../dist/Network/RecordingNetworkAdapter.js';
import { FakeMiniserver, FakeNetwork } from './fakeMiniserver.mjs';

void test('the recording network adapter passes calls through and records them', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'loxone-recording-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'recording.jsonl');
  const miniserver = new FakeMiniserver({ serialNr: '504F94123456', msInfo: { localUrl: '192.168.1.47' } });
  miniserver.structureFile = {
    lastModified: '2026-12-02 20:00:00',
    msInfo: { serialNr: miniserver.serialNr, localUrl: '192.168.1.47' },
    rooms: { room1: { name: 'Wohnzimmer', type: 0, color: '#ffffff' } },
    cats: { category1: { name: 'Beleuchtung', type: 'lights', color: '#00ff00' } },
    controls: {
      light1: {
        name: 'Deckenleuchte',
        type: 'LightControllerV2',
        uuidAction: 'action1',
        room: 'room1',
        cat: 'category1',
        states: { active: 'state1' },
        details: { luminance: 80 },
      },
    },
  };
  const network = new FakeNetwork()
    .addHost('loxone.example.com', '203.0.113.10')
    .listen('203.0.113.10:80', miniserver, { local: false })
    .listen('192.168.1.47:80', miniserver, { local: true });
  const recorder = new RecordingNetworkAdapter(network, { file });
  const client = new LoxoneClient('loxone.example.com', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    keepAliveEnabled: false,
    autoReconnectEnabled: false,
    preferLocalConnection: true,
    networkAdapter: recorder,
  });
  await client.connect();
  assert.deepEqual(await client.getStructureFile(), miniserver.structureFile);
  await client.disconnect();

  assert.equal(client.state, LoxoneClientState.disconnected);
  const { entries } = recorder;
  const apiKey = entries.find((entry) => entry.type === 'fetch' && entry.url === 'http://loxone.example.com/jdev/cfg/apiKey');
  assert.equal(apiKey.status, 200);
  assert.equal(apiKey.headers['content-type'], 'application/json');
  assert.match(JSON.parse(apiKey.body.data).LL.value, /'local':false/);
  // the hostname was resolved to decide the connection is remote
  assert.deepEqual(
    entries.filter((entry) => entry.type === 'lookup').map(({ t: _t, ...entry }) => entry),
    [{ type: 'lookup', hostname: 'loxone.example.com', address: '203.0.113.10', family: 4 }],
  );
  // both the remote and the local websocket, with the messages in both directions
  assert.deepEqual(
    entries.filter((entry) => entry.type === 'wsOpen').map((entry) => entry.url),
    ['ws://loxone.example.com/ws/rfc6455', 'ws://192.168.1.47/ws/rfc6455'],
  );
  assert.ok(entries.some((entry) => entry.type === 'wsSend' && entry.message.data.startsWith('jdev/sys/keyexchange/')));
  const structureHeader = entries.findIndex(
    (entry) => entry.type === 'wsEvent' && entry.event === 'message' && entry.binary && entry.message.encoding === 'base64' && Buffer.from(entry.message.data, 'base64')[1] === 1,
  );
  const structurePayload = entries[structureHeader + 1];
  assert.equal(structurePayload.type, 'wsEvent');
  assert.equal(structurePayload.event, 'message');
  assert.equal(structurePayload.binary, false);
  assert.equal(structurePayload.message.encoding, 'utf8');
  assert.deepEqual(JSON.parse(structurePayload.message.data), miniserver.structureFile);
  // closing after the client removed its listeners is recorded too
  assert.equal(entries.filter((entry) => entry.type === 'wsEvent' && entry.event === 'close').length, 2);
  assert.ok(entries.every((entry, i) => i === 0 || entry.t >= entries[i - 1].t));

  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    entries,
  );
});

void test('the recording network adapter records failures and rethrows them', async (t) => {
  const recorder = new RecordingNetworkAdapter(new FakeNetwork());
  await assert.rejects(recorder.lookup('missing.example.com'), { code: 'ENOTFOUND' });
  await assert.rejects(recorder.fetch(new URL('http://192.168.1.99/jdev/cfg/apiKey')), /fetch failed/);
  const ws = recorder.openWebSocket(new URL('ws://192.168.1.99/ws/rfc6455'), 'remotecontrol');
  const error = await new Promise((resolve) => ws.on('error', resolve));
  t.diagnostic(error.message);

  assert.deepEqual(
    recorder.entries.map(({ t: _t, ...entry }) => entry),
    [
      { type: 'lookup', hostname: 'missing.example.com', error: { message: 'getaddrinfo ENOTFOUND missing.example.com', code: 'ENOTFOUND' } },
      {
        type: 'fetch',
        url: 'http://192.168.1.99/jdev/cfg/apiKey',
        lookupOverride: false,
        error: { message: 'fetch failed: connect ETIMEDOUT 192.168.1.99:80', code: 'ETIMEDOUT' },
      },
      { type: 'wsOpen', socket: 1, url: 'ws://192.168.1.99/ws/rfc6455', protocol: 'remotecontrol', lookupOverride: false },
      { type: 'wsEvent', socket: 1, event: 'error', error: { message: 'connect ETIMEDOUT 192.168.1.99:80', code: 'ETIMEDOUT' } },
    ],
  );
});
