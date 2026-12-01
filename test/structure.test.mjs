import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ControlCommand, DimmerControl, LoxoneStructure, SwitchControl } from '../dist/index.js';

const kitchen = '00000001-0000-0000-0000000000000000';
const light = '00000003-0000-0000-0000000000000000';
const dimmer = '00000004-0000-0000-0000000000000000';
const channel = '00000005-0000-0000-0000000000000000';
const level = '00000008-0000-0000-0000000000000000';

const file = () => ({
  rooms: { [kitchen]: { name: 'Kitchen' } },
  cats: { c: { name: 'Lighting' } },
  controls: {
    [light]: {
      name: 'Ceiling',
      type: 'LightControllerV2',
      uuidAction: light,
      room: kitchen,
      cat: 'c',
      subControls: {
        [dimmer]: {
          name: 'Dimmer',
          type: 'Dimmer',
          uuidAction: dimmer,
          subControls: { [channel]: { name: 'Channel', type: 'Switch', uuidAction: channel, states: { level } } },
        },
      },
    },
  },
});

void test('nested subcontrols are parsed with their path, room and inherited category', () => {
  const structure = new LoxoneStructure();
  structure.load(file());

  const state = structure.states.get(level);
  assert.deepEqual(state.parentControl.path, ['Ceiling', 'Dimmer', 'Channel']);
  assert.deepEqual(structure.describe(state.parentControl), { category: 'Lighting', room: 'Kitchen', control: 'Ceiling/Dimmer/Channel' });
  assert.deepEqual(
    structure.find('channel').states.map((found) => found.name),
    ['level'],
  );
});

void test('loading again replaces the previous contents, a failed load leaves it empty', () => {
  const structure = new LoxoneStructure();
  structure.load(file());
  const reloaded = file();
  delete reloaded.controls[light].subControls;
  structure.load(reloaded);
  assert.deepEqual([...structure.controls.keys()], [light]);
  assert.equal(structure.states.size, 0);

  reloaded.controls[light].room = 'unknown';
  assert.throws(() => structure.load(reloaded), /Could not find room with UUID unknown/);
  assert.equal(structure.isLoaded, false);
  assert.equal(structure.controls.size, 0);
  assert.equal(structure.rooms.size, 1);
});

void test('Switch controls are parsed as SwitchControl, creating on and off commands for their uuidAction', () => {
  const structure = new LoxoneStructure();
  const loaded = file();
  loaded.controls[light].subControls[dimmer].subControls[channel].uuidAction = `${light}/AI1`;
  structure.load(loaded);

  const channelSwitch = structure.controls.get(channel);
  assert.ok(channelSwitch instanceof SwitchControl);
  assert.ok(!(structure.controls.get(dimmer) instanceof SwitchControl));
  const on = channelSwitch.on();
  assert.ok(on instanceof ControlCommand);
  assert.equal(on.uuidAction, `${light}/AI1`);
  assert.equal(on.command, 'on');
  assert.equal(channelSwitch.off().toString(), `${light}/AI1/off`);
});

void test('Dimmer controls are parsed as DimmerControl, creating on, off and position commands', () => {
  const structure = new LoxoneStructure();
  structure.load(file());

  const ceilingDimmer = structure.controls.get(dimmer);
  assert.ok(ceilingDimmer instanceof DimmerControl);
  assert.deepEqual(
    [ceilingDimmer.on(), ceilingDimmer.off(), ceilingDimmer.setPosition(42.5), ceilingDimmer.setPosition(0)].map((command) => command.command),
    ['on', 'off', '42.5', '0'],
  );
  for (const position of [Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => ceilingDimmer.setPosition(position), RangeError);
});
