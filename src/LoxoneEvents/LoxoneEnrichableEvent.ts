import type State from '../Structure/State.js';
import { LoxoneEvent } from './LoxoneEvent.js';

abstract class LoxoneEnrichableEvent extends LoxoneEvent {
  state: State | undefined;
  isEnriched: boolean | undefined;

  /**
   * The names of the room, control and state, e.g. "Kitchen/Ceiling/active", or "Kitchen/Ceiling/Dimmer/brightness"
   * for a subcontrol. The path is the UUID until the event is enriched with the parsed structure file.
   * @returns {string[]} the names, or the UUID
   */
  override pathSegments(): string[] {
    const control = this.state?.parentControl;
    if (!this.isEnriched || !control || !this.state) return [this.uuid.stringValue];
    return [control.room.name, ...control.path, this.state.name];
  }
}

export default LoxoneEnrichableEvent;
