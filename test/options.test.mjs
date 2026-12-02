import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnsiLogger, LogLevel } from 'node-ansi-logger';

import { LoxoneClient } from '../dist/index.js';

void test('an injected logger is used, its log level is only changed by the logLevel option', () => {
  const logger = new AnsiLogger({ logName: 'app', logLevel: LogLevel.WARN });

  const client = new LoxoneClient('127.0.0.1', 'user', 'pass', { logger });
  assert.strictEqual(Reflect.get(client, 'log'), logger);
  assert.equal(logger.logLevel, LogLevel.WARN);
  assert.equal(client.options.logLevel, LogLevel.WARN);

  const quiet = new LoxoneClient('127.0.0.1', 'user', 'pass', { logger, logLevel: LogLevel.NONE });
  assert.strictEqual(Reflect.get(quiet, 'log'), logger);
  assert.equal(logger.logLevel, LogLevel.NONE);
});

void test('options are validated and defaulted', () => {
  assert.throws(() => new LoxoneClient('127.0.0.1', 'user', 'pass', { tokenType: 'admin' }), /Invalid tokenType 'admin'/);
  for (const commandTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new LoxoneClient('127.0.0.1', 'user', 'pass', { commandTimeout }), /Invalid commandTimeout/);
  }
  const { options } = new LoxoneClient('127.0.0.1', 'user', 'pass', { keepAliveEnabled: false });
  assert.equal(options.keepAliveEnabled, false);
  assert.equal(options.autoReconnectEnabled, true);
  assert.equal(options.tokenType, 'web');
});

void test('log levels are accepted by name or LogLevel, in the options and setLogLevel', () => {
  const client = new LoxoneClient('127.0.0.1', 'user', 'pass', { logLevel: 'debug' });
  assert.equal(client.options.logLevel, LogLevel.DEBUG);
  assert.equal(Reflect.get(client, 'log').logLevel, LogLevel.DEBUG);

  // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- names are case-insensitive
  client.setLogLevel(' Warn ');
  assert.equal(Reflect.get(client, 'log').logLevel, LogLevel.WARN);
  client.setLogLevel(LogLevel.NONE);
  assert.equal(Reflect.get(client, 'log').logLevel, LogLevel.NONE);

  assert.throws(() => Reflect.construct(LoxoneClient, ['127.0.0.1', 'user', 'pass', { logLevel: 'verbose' }]), /Invalid log level: verbose/);
  // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- invalid on purpose
  assert.throws(() => client.setLogLevel('verbose'), /Invalid log level: verbose/);
});
