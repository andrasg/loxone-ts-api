import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { LogLevel } from 'node-ansi-logger';

import { DimmerControl, LoxoneClient, SwitchControl } from '../dist/index.js';
import MessageType from '../dist/WebSocketMessages/MessageType.js';

const kitchen = '00000001-0000-0000-0000000000000000';
const light = '00000003-0000-0000-0000000000000000';
const dimmer = '00000004-0000-0000-0000000000000000';
const active = '00000007-0000-0000-0000000000000000';
const brightness = '00000008-0000-0000-0000000000000000';

function createClient() {
  const client = new LoxoneClient('localhost', 'user', 'pass', {
    logLevel: LogLevel.NONE,
    autoReconnectEnabled: false,
  });
  Reflect.get(client, 'wireUpEvents').call(client);
  return client;
}

// UUIDs are sent with their first three groups little endian
function uuidBytes(uuid) {
  const [data1, data2, data3, data4] = uuid.split('-').map((part) => Buffer.from(part, 'hex'));
  return Buffer.concat([data1.toReversed(), data2.toReversed(), data3.toReversed(), data4]);
}

function int32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(value);
  return buffer;
}

function double(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleLE(value);
  return buffer;
}

function receiveEventTable(client, messageType, payload) {
  const connection = Reflect.get(client, 'webSocketConnection');
  const header = Buffer.alloc(8);
  header.writeUInt8(0x03, 0);
  header.writeUInt8(messageType, 1);
  header.writeUInt32LE(payload.length, 4);
  connection.handleMessage(header, true);
  connection.handleMessage(payload, true);
}

void test('emits day timer events', () => {
  const client = createClient();
  const events = [];
  client.on('dayTimerEvent', (event) => events.push(event));

  receiveEventTable(client, MessageType.ETABLE_DAYTIMER, Buffer.concat([uuidBytes(active), double(21.5), int32(0)]));

  assert.equal(events.length, 1);
  assert.equal(events[0].uuid.stringValue, active);
  assert.equal(events[0].defValue, 21.5);
});

void test('emits weather events', () => {
  const client = createClient();
  const events = [];
  client.on('weatherEvent', (event) => events.push(event));

  receiveEventTable(client, MessageType.ETABLE_WEATHER, Buffer.concat([uuidBytes(active), int32(1234), int32(0)]));

  assert.equal(events.length, 1);
  assert.equal(events[0].uuid.stringValue, active);
  assert.equal(events[0].lastUpdate, 1234);
});

void test('enriched event paths name the control once and subcontrols with their parent', async () => {
  const client = createClient();
  client.structureFile = {
    rooms: { [kitchen]: { name: 'Kitchen' } },
    controls: {
      [light]: {
        name: 'Ceiling',
        type: 'LightControllerV2',
        room: kitchen,
        states: { active },
        subControls: { [dimmer]: { name: 'Dimmer', type: 'Dimmer', states: { brightness } } },
      },
    },
  };
  await client.parseStructureFile();
  const paths = [];
  client.on('valueEvent', (event) => paths.push(stripVTControlCharacters(event.toPath())));

  receiveEventTable(client, MessageType.ETABLE_VALUES, Buffer.concat([uuidBytes(active), double(1), uuidBytes(brightness), double(50)]));

  assert.deepEqual(paths, ['Kitchen/Ceiling/active', 'Kitchen/Ceiling/Dimmer/brightness']);
});

void test('SwitchControl.active follows the latest value of its active state', async () => {
  const client = createClient();
  client.structureFile = {
    rooms: { [kitchen]: { name: 'Kitchen' } },
    controls: { [light]: { name: 'Fan', type: 'Switch', uuidAction: light, room: kitchen, states: { active } } },
  };
  await client.parseStructureFile();
  const fan = client.controls.get(light);
  assert.ok(fan instanceof SwitchControl);
  assert.equal(fan.active, undefined);

  receiveEventTable(client, MessageType.ETABLE_VALUES, Buffer.concat([uuidBytes(active), double(1)]));
  assert.equal(fan.active, true);

  receiveEventTable(client, MessageType.ETABLE_VALUES, Buffer.concat([uuidBytes(active), double(0)]));
  assert.equal(fan.active, false);
});

void test('DimmerControl reads position, min, max and step from the latest values of its states', async () => {
  const [position, min, max, step] = [active, brightness, '00000009-0000-0000-0000000000000000', '0000000a-0000-0000-0000000000000000'];
  const client = createClient();
  client.structureFile = {
    rooms: { [kitchen]: { name: 'Kitchen' } },
    controls: { [dimmer]: { name: 'Spots', type: 'Dimmer', uuidAction: dimmer, room: kitchen, states: { position, min, max, step } } },
  };
  await client.parseStructureFile();
  const spots = client.controls.get(dimmer);
  assert.ok(spots instanceof DimmerControl);
  assert.equal(spots.position, undefined);

  receiveEventTable(
    client,
    MessageType.ETABLE_VALUES,
    Buffer.concat([uuidBytes(position), double(40), uuidBytes(min), double(0), uuidBytes(max), double(100), uuidBytes(step), double(1)]),
  );
  assert.deepEqual([spots.position, spots.min, spots.max, spots.step], [40, 0, 100, 1]);
});

void test('the latest event is kept for every control sharing the state', async () => {
  const client = createClient();
  const [first, second] = [dimmer, '00000009-0000-0000-0000000000000000'];
  client.structureFile = {
    rooms: { [kitchen]: { name: 'Kitchen' } },
    controls: {
      [first]: { name: 'Spots', type: 'Dimmer', uuidAction: first, room: kitchen, states: { max: brightness } },
      [second]: { name: 'Strip', type: 'Dimmer', uuidAction: second, room: kitchen, states: { max: brightness } },
    },
  };
  await client.parseStructureFile();

  receiveEventTable(client, MessageType.ETABLE_VALUES, Buffer.concat([uuidBytes(brightness), double(80)]));
  assert.deepEqual([client.controls.get(first).max, client.controls.get(second).max], [80, 80]);
});
