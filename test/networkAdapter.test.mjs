import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';

import { NodeNetworkAdapter } from '../dist/Services/NetworkAdapter.js';

void test('a websocket closes promptly when the Miniserver sends a close frame but keeps the connection open', async (t) => {
  const sockets = [];
  // like the Miniserver after killtoken: closes the websocket, but not the TCP connection
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    socket.once('data', (request) => {
      const key = /^Sec-WebSocket-Key: (.+)$/im.exec(request.toString())[1].trim();
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: remotecontrol\r\n\r\n`,
      );
      const reason = Buffer.from('normally closed');
      socket.write(Buffer.concat([Buffer.from([0x88, reason.length + 2, 0x03, 0xe8]), reason]));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  const started = Date.now();
  const ws = new NodeNetworkAdapter().openWebSocket(new URL(`ws://127.0.0.1:${server.address().port}/ws/rfc6455`), 'remotecontrol');
  const [code, reason] = await once(ws, 'close');

  assert.equal(code, 1000);
  assert.equal(reason.toString(), 'normally closed');
  assert.ok(Date.now() - started < 5000, `closed after ${Date.now() - started}ms`);
});
