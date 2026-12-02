import type { LoxoneEvent } from '../Events/LoxoneEvent.js';
import type Control from './Control.js';
import type UUID from './UUID.js';

class State {
  uuid: UUID;
  name: string;
  parentControl: Control;
  latestEvent: LoxoneEvent | undefined;

  constructor(uuid: UUID, name: string, parentControl: Control) {
    this.uuid = uuid;
    this.name = name;
    this.parentControl = parentControl;
  }
}

export default State;
