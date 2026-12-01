import type LoxoneClientState from '../LoxoneClient/LoxoneClientState.js';
import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown when the client is not in a state the method can be called in, e.g. sending a command before connecting
 */
class LoxoneStateError extends LoxoneError {
  constructor(
    message: string,
    /** The state of the client when the method was called */
    readonly state: LoxoneClientState,
  ) {
    super(message);
    this.name = 'LoxoneStateError';
  }
}

export { LoxoneStateError };
