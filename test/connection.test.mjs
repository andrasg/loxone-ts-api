import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnsiLogger, LogLevel } from 'node-ansi-logger';

import WebSocketConnection from '../dist/Services/WebSocketConnection.js';
import { fakeNetwork } from './network.mjs';

function openConnection(t) {
  const connection = new WebSocketConnection(new AnsiLogger({ logName: 'test', logLevel: LogLevel.NONE }), 1000, false, fakeNetwork(t));
  Reflect.set(connection, 'ws', { readyState: 1, send: () => null });
  return connection;
}

function receive(connection, messageType, payload, isBinary) {
  const header = Buffer.alloc(8);
  header.writeUInt8(0x03, 0);
  header.writeUInt8(messageType, 1);
  header.writeUInt32LE(payload.length, 4);
  connection.handleMessage(header, true);
  connection.handleMessage(payload, isBinary);
}

void test('file responses are matched to concurrent file requests in the order they were sent', async (t) => {
  const connection = openConnection(t);
  const structure = connection.sendUnencryptedFileCommand('data/LoxAPP3.json');
  const icon = connection.sendUnencryptedFileCommand('icon.svg');

  receive(connection, 1, Buffer.from('{"lastModified":"x"}'), false);
  receive(connection, 1, Buffer.from('<svg/>'), false);

  const [json, svg] = await Promise.all([structure, icon]);
  assert.equal(json.filename, 'data/LoxAPP3.json');
  assert.deepEqual(json.data, { lastModified: 'x' });
  assert.equal(svg.filename, 'icon.svg');
  assert.equal(svg.data, '<svg/>');
});

void test('a file response that cannot be decoded rejects its request', async (t) => {
  const connection = openConnection(t);
  const structure = connection.sendUnencryptedFileCommand('data/LoxAPP3.json');
  receive(connection, 1, Buffer.from('not json'), false);
  await assert.rejects(structure, SyntaxError);
});
