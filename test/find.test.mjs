import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnsiLogger, LogLevel } from 'node-ansi-logger';

import { LoxoneClient, LoxoneStateError } from '../dist/index.js';
import LoxoneClientState from '../dist/LoxoneClientState.js';
import Auth from '../dist/Services/Auth.js';
import WebSocketConnection from '../dist/Services/WebSocketConnection.js';

const kitchen = '00000001-0000-0000-0000000000000000';
const office = '00000002-0000-0000-0000000000000000';
const light = '00000003-0000-0000-0000000000000000';
const dimmer = '00000004-0000-0000-0000000000000000';
const heater = '00000005-0000-0000-0000000000000000';
const unassigned = '00000006-0000-0000-0000000000000000';
const active = '00000007-0000-0000-0000000000000000';
const brightness = '00000008-0000-0000-0000000000000000';
const temperature = '00000009-0000-0000-0000000000000000';

function structureFile() {
  return {
    cats: { lighting: { name: 'Lighting' }, heating: { name: 'Heating' } },
    rooms: { [kitchen]: { name: 'Kitchen' }, [office]: { name: 'Office' } },
    controls: {
      [light]: {
        name: 'Ceiling',
        type: 'LightControllerV2',
        uuidAction: light,
        room: kitchen,
        cat: 'lighting',
        states: { active },
        subControls: {
          [dimmer]: {
            name: 'Dimmer',
            type: 'Dimmer',
            uuidAction: dimmer,
            states: { brightness },
          },
        },
      },
      [heater]: {
        name: 'Radiator',
        type: 'IRoomControllerV2',
        uuidAction: heater,
        room: office,
        cat: 'heating',
        states: { temperature },
      },
      [unassigned]: { name: 'Unassigned', type: 'Switch', uuidAction: unassigned },
    },
  };
}

function createClient() {
  return new LoxoneClient('127.0.0.1', 'user', 'pass', { logLevel: LogLevel.NONE });
}

function mockNetwork(t, data = structureFile()) {
  t.mock.method(LoxoneClient.prototype, 'checkVersion', async () => Promise.resolve());
  const connect = t.mock.method(WebSocketConnection.prototype, 'connect', async function () {
    this.emit('connected');
    return Promise.resolve();
  });
  const authenticate = t.mock.method(Auth.prototype, 'authenticate', async () => Promise.resolve());
  t.mock.method(WebSocketConnection.prototype, 'enableKeepAlive', () => null);
  const fetch = t.mock.method(WebSocketConnection.prototype, 'sendUnencryptedFileCommand', async () => Promise.resolve({ data }));
  return { connect, authenticate, fetch };
}

/** @type {Array<[string, string[], string[]]>} */
const searchCases = [
  ['cEiL', [light, dimmer], [active, brightness]],
  ['KITchen', [light, dimmer], [active, brightness]],
  ['lIgHtInG', [light, dimmer], [active, brightness]],
  ['dimmer', [dimmer], [brightness]],
  ['BRIGHT', [], [brightness]],
  ['HEATING', [heater], [temperature]],
  ['<N/A>', [unassigned], []],
  ['', [light, dimmer, heater, unassigned], [active, brightness, temperature]],
  ['*', [light, dimmer, heater, unassigned], [active, brightness, temperature]],
  ['missing', [], []],
  ['Ceil*', [], []],
  ['.*', [], []],
];

for (const [query, controlIds, stateIds] of searchCases) {
  void test(`find(${JSON.stringify(query)}) returns matching original objects`, async (t) => {
    const client = createClient();
    client.structureFile = structureFile();
    const connect = t.mock.method(client, 'connect');
    const disconnect = t.mock.method(client, 'disconnect');
    const result = await client.find(query);

    assert.deepEqual(Object.keys(result).toSorted(), ['controls', 'states']);
    assert.deepEqual(
      result.controls,
      controlIds.map((id) => client.controls.get(id)),
    );
    assert.deepEqual(
      result.states,
      stateIds.map((id) => client.states.get(id)),
    );
    for (const control of result.controls) {
      assert.strictEqual(control, client.controls.get(control.uuid));
    }
    for (const state of result.states) {
      assert.strictEqual(state, client.states.get(state.uuid.stringValue));
    }
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(disconnect.mock.callCount(), 0);
  });
}

void test('describe() returns category, room and parent/subcontrol path', async () => {
  const client = createClient();
  client.structureFile = structureFile();

  const [state] = (await client.find('brightness')).states;

  assert.equal(state.uuid.stringValue, brightness);
  assert.equal(state.name, 'brightness');
  assert.deepEqual(client.describe(state.parentControl), { category: 'Lighting', room: 'Kitchen', control: 'Ceiling/Dimmer' });
});

void test("a subcontrol's own category overrides its parent's category", async () => {
  const client = createClient();
  client.structureFile = structureFile();
  client.structureFile.controls[light].subControls[dimmer].cat = 'heating';

  const result = await client.find('heating');

  assert.deepEqual(
    result.controls.map((control) => control.uuid),
    [dimmer, heater],
  );
  assert.deepEqual(
    result.states.map((state) => state.uuid.stringValue),
    [brightness, temperature],
  );
});

void test('missing category definitions do not prevent other fields from matching', async () => {
  const client = createClient();
  client.structureFile = structureFile();
  delete client.structureFile.cats;

  assert.equal((await client.find('kitchen')).controls.length, 2);
  assert.equal((await client.find('lighting')).controls.length, 0);
});

for (const state of [LoxoneClientState.disconnected, LoxoneClientState.connecting, LoxoneClientState.reconnecting, LoxoneClientState.authenticated]) {
  void test(`rejects without connecting when the structure must be downloaded while ${state}`, async (t) => {
    const network = mockNetwork(t);
    const client = createClient();
    Reflect.set(Reflect.get(client, 'stateMachine'), '_current', state);
    const connect = t.mock.method(client, 'connect');
    const disconnect = t.mock.method(client, 'disconnect');

    await assert.rejects(client.find('*'), (error) => error instanceof LoxoneStateError && /Not connected and authenticated, cannot find/.test(error.message));

    assert.equal(connect.mock.callCount(), 0);
    assert.equal(disconnect.mock.callCount(), 0);
    assert.equal(network.fetch.mock.callCount(), 0);
    assert.equal(client.state, state);
  });
}

void test('ready clients remain connected and reuse the parsed structure on subsequent finds', async (t) => {
  const network = mockNetwork(t);
  const client = createClient();
  Reflect.set(Reflect.get(client, 'stateMachine'), '_current', LoxoneClientState.ready);
  const connect = t.mock.method(client, 'connect');
  const disconnect = t.mock.method(client, 'disconnect');
  const parse = t.mock.method(client, 'parseStructureFile');

  const first = await client.find('ceiling');
  const second = await client.find('ceiling');

  assert.deepEqual(second, first);
  assert.strictEqual(second.controls[0], first.controls[0]);
  assert.equal(network.fetch.mock.callCount(), 1);
  assert.equal(parse.mock.callCount(), 1);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(disconnect.mock.callCount(), 0);
  assert.equal(client.state, LoxoneClientState.ready);
});

void test('fetch failure rejects and leaves the connection open', async (t) => {
  const cause = new Error('Download failed');
  mockNetwork(t);
  const client = createClient();
  Reflect.set(Reflect.get(client, 'stateMachine'), '_current', LoxoneClientState.ready);
  t.mock.method(client, 'getStructureFile', async () => Promise.reject(cause));
  const disconnect = t.mock.method(client, 'disconnect');

  await assert.rejects(client.find('*'), (error) => {
    assert.strictEqual(error.cause, cause);
    return true;
  });
  assert.equal(disconnect.mock.callCount(), 0);
  assert.equal(client.state, LoxoneClientState.ready);
});

void test('parse failure rejects and leaves the connection open', async (t) => {
  const data = structureFile();
  data.controls[light].room = 'unknown-room';
  mockNetwork(t, data);
  const client = createClient();
  Reflect.set(Reflect.get(client, 'stateMachine'), '_current', LoxoneClientState.ready);

  await assert.rejects(client.find('*'), /Could not find room/);

  assert.equal(client.state, LoxoneClientState.ready);
});

void test('disconnect still cleans up if token invalidation fails', async (t) => {
  mockNetwork(t);
  const client = createClient();
  const cause = new Error('Token invalidation failed');
  t.mock.method(Reflect.get(client, 'session').auth.tokenHandler, 'killToken', async () => Promise.reject(cause));
  const cleanup = t.mock.method(WebSocketConnection.prototype, 'cleanupAfterDisconnectOrError');
  const log = t.mock.method(AnsiLogger.prototype, 'error', () => null);

  await client.connect();
  await client.disconnect();

  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(log.mock.callCount(), 1);
  assert.strictEqual(log.mock.calls[0].arguments[1], cause);
  assert.equal(client.state, LoxoneClientState.disconnected);
});
