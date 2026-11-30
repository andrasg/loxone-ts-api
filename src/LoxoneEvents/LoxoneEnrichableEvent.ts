import { GREY, YELLOW } from 'node-ansi-logger';

import type State from '../Structure/State.js';
import { LoxoneEvent } from './LoxoneEvent.js';

abstract class LoxoneEnrichableEvent extends LoxoneEvent {
  state: State | undefined;
  isEnriched: boolean | undefined;

  override toPath(): string {
    const control = this.state?.parentControl;
    if (!this.isEnriched || !control) return this.uuid.stringValue;
    // subcontrols are shown as "parent/subcontrol"
    const controlString = control.parent ? `${control.parent.name}${GREY}/${YELLOW}${control.name}` : control.name;
    return `${YELLOW}${control.room.name}${GREY}/${YELLOW}${controlString}${GREY}/${YELLOW}${this.state?.name}${GREY}`;
  }
}

export default LoxoneEnrichableEvent;
