import type State from '../Structure/State.js';
import { LoxoneEvent } from './LoxoneEvent.js';

/** Looks up the state of an event in the parsed structure file */
export type StateResolver = (uuid: string) => State | undefined;

/**
 * An event about a state of a control, e.g. a value or text event, carrying the State from the parsed structure
 */
abstract class LoxoneStateEvent extends LoxoneEvent {
  /** The state of the event, undefined if the structure file was not parsed or does not contain the UUID */
  readonly state: State | undefined;

  constructor(binaryData: Buffer, offset: number, resolveState?: (uuid: string) => State | undefined) {
    super(binaryData, offset);
    this.state = resolveState?.(this.uuid.stringValue);
  }

  /**
   * The names of the room, control and state, e.g. "Kitchen/Ceiling/active", or "Kitchen/Ceiling/Dimmer/brightness"
   * for a subcontrol. The path is the UUID if the state is unknown.
   * @returns {string[]} the names, or the UUID
   */
  override pathSegments(): string[] {
    const control = this.state?.parentControl;
    if (!control || !this.state) return [this.uuid.stringValue];
    return [control.room.name, ...control.path, this.state.name];
  }
}

export default LoxoneStateEvent;
