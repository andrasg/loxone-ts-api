import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ControlCommand, LoxoneStructure } from '../dist/Structure/index.js';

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

void test('controls create ControlCommands holding the command', () => {
  const structure = new LoxoneStructure();
  structure.load(file());

  const command = structure.controls.get(channel).command('pulse');
  assert.ok(command instanceof ControlCommand);
  assert.equal(command.command, 'pulse');
  assert.equal(command.toCommandString(), 'pulse');
});
