import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnsiLogger, LogLevel } from 'node-ansi-logger';

import { LoxoneFileError, LoxoneStateError } from '../dist/Errors/index.js';
import { LoxoneClientState } from '../dist/index.js';
import ClientStateMachine from '../dist/Services/ClientStateMachine.js';
import WebSocketTransport from '../dist/Services/WebSocketTransport.js';
import { fakeNetwork } from './network.mjs';

function openConnection(t) {
  const connection = new WebSocketTransport(new AnsiLogger({ logName: 'test', logLevel: LogLevel.NONE }), 1000, false, fakeNetwork(t));
  Reflect.set(connection, 'ws', { readyState: 1, send: () => null, removeAllListeners: () => null, on: () => null, close: () => null });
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

void test('a file request answered with text rejects with LoxoneFileError, without affecting other file requests', async (t) => {
  const connection = openConnection(t);
  const missing = connection.sendUnencryptedFileCommand('IconsFilled/binders.png');
  const icon = connection.sendUnencryptedFileCommand('icon.svg');

  // recorded from a Miniserver for a file that does not exist
  receive(connection, 0, Buffer.from('{"LL":{"control":"IconsFilled/binders.png","value":"Bad request","Code":"400"}}'), false);
  receive(connection, 1, Buffer.from('<svg/>'), false);

  await assert.rejects(missing, (error) => {
    assert.ok(error instanceof LoxoneFileError);
    assert.equal(error.filename, 'IconsFilled/binders.png');
    assert.equal(error.response.code, 400);
    assert.match(error.message, /response.code = 400/);
    return true;
  });
  assert.equal((await icon).filename, 'icon.svg');
});

void test('a file response that cannot be decoded rejects its request', async (t) => {
  const connection = openConnection(t);
  const structure = connection.sendUnencryptedFileCommand('data/LoxAPP3.json');
  receive(connection, 1, Buffer.from('not json'), false);
  await assert.rejects(structure, SyntaxError);
});

void test('a response is matched to its command when the Miniserver drops the query string', async (t) => {
  const connection = openConnection(t);
  const pendingResponse = connection.sendUnencryptedTextCommand('jdev/sys/getjwt/hash/user/2/uuid/info?otp=abc');

  const control = 'jdev/sys/getjwt/hash/user/2/uuid/info';
  receive(connection, 0, Buffer.from(JSON.stringify({ LL: { control, value: { token: 'jwt' }, code: '200' } })), false);
  assert.equal((await pendingResponse).value.token, 'jwt');
});

void test('a message that cannot be decoded closes the transport and rejects pending commands', async (t) => {
  const connection = openConnection(t);
  const closed = [];
  connection.on('close', (reason) => closed.push(reason));
  const pendingResponse = connection.sendUnencryptedTextCommand('jdev/cfg/version');

  connection.handleMessage(Buffer.from([0xff, 0x00, 0x00]), true);

  await assert.rejects(pendingResponse);
  assert.equal(connection.isClosed, true);
  assert.equal(closed.length, 1);
  assert.match(closed[0], /^Could not decode message/);
});

void test('illegal state transitions throw', () => {
  const machine = new ClientStateMachine(new AnsiLogger({ logName: 'test', logLevel: LogLevel.NONE }), () => null);
  assert.throws(
    () => machine.transition(LoxoneClientState.ready),
    (error) => error instanceof LoxoneStateError && /from disconnected to ready/.test(error.message),
  );
  machine.transition(LoxoneClientState.connecting);
  assert.equal(machine.canTransition(LoxoneClientState.disconnected), true);
  assert.equal(machine.canTransition(LoxoneClientState.ready), false);
});
