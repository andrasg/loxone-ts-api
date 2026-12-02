import assert from 'node:assert/strict';
import { test } from 'node:test';

const subpaths = {
  'loxone-ts-api': ['LoxoneClient', 'LoxoneClientState', 'consoleMfaCodeProvider', 'fileMfaCodeProvider'],
  'loxone-ts-api/errors': [
    'LoxoneError',
    'LoxoneAbortError',
    'LoxoneAuthError',
    'LoxoneControlError',
    'LoxoneFileError',
    'LoxoneStateError',
    'LoxoneTimeoutError',
    'UnsupportedFirmwareError',
  ],
  'loxone-ts-api/events': ['LoxoneEvent', 'LoxoneStateEvent', 'LoxoneValueEvent', 'LoxoneTextEvent', 'LoxoneDayTimerEvent', 'LoxoneWeatherEvent', 'formatEvent'],
  'loxone-ts-api/messages': ['FileMessage', 'TextMessage'],
  'loxone-ts-api/structure': ['Category', 'Control', 'LoxoneStructure', 'Room', 'State', 'ControlCommand', 'UUID'],
};

for (const [specifier, names] of Object.entries(subpaths)) {
  void test(`${specifier} exports exactly ${names.join(', ')}`, async () => {
    const module = await import(specifier);
    assert.deepEqual(Object.keys(module).toSorted(), names.toSorted());
  });
}

void test('deep imports into dist and the network adapters are not exported', async () => {
  await assert.rejects(import('loxone-ts-api/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  await assert.rejects(import('loxone-ts-api/network'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});
