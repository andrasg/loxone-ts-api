import assert from 'node:assert/strict';
import { test } from 'node:test';

const subpaths = {
  'loxone-ts-api': ['LoxoneClient', 'LoxoneClientState', 'LoxoneAuthError', 'LoxoneStateEvent', 'LoxoneStructure', 'UUID'],
  'loxone-ts-api/errors': ['LoxoneError', 'LoxoneAuthError', 'LoxoneControlError', 'LoxoneStateError', 'LoxoneTimeoutError', 'UnsupportedFirmwareError'],
  'loxone-ts-api/events': ['LoxoneEvent', 'LoxoneStateEvent', 'LoxoneValueEvent', 'LoxoneTextEvent', 'LoxoneDayTimerEvent', 'LoxoneWeatherEvent', 'formatEvent'],
  'loxone-ts-api/messages': ['FileMessage', 'TextMessage', 'UUID'],
  'loxone-ts-api/network': ['NodeNetworkAdapter', 'RecordingNetworkAdapter'],
  'loxone-ts-api/structure': ['Category', 'Control', 'LoxoneStructure', 'Room', 'State', 'SwitchControl', 'DimmerControl', 'ControlCommand'],
};

for (const [specifier, names] of Object.entries(subpaths)) {
  void test(`${specifier} exports ${names.join(', ')}`, async () => {
    const module = await import(specifier);
    for (const name of names) assert.notEqual(module[name], undefined, name);
  });
}

void test('subpaths share the classes of the package root', async () => {
  const root = await import('loxone-ts-api');
  const events = await import('loxone-ts-api/events');
  assert.equal(events.LoxoneValueEvent, root.LoxoneValueEvent);
});

void test('deep imports into dist are not exported', async () => {
  await assert.rejects(import('loxone-ts-api/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});
