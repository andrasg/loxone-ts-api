import { type AnsiLogger, nf, YELLOW } from 'node-ansi-logger';

import { LoxoneStateError } from '../Errors/LoxoneStateError.js';
import LoxoneClientState from '../LoxoneClient/LoxoneClientState.js';

/**
 * The state of the client, notifying about changes
 */
class ClientStateMachine {
  private _current: LoxoneClientState = LoxoneClientState.disconnected;
  private readonly log: AnsiLogger;
  private readonly onChange: (state: LoxoneClientState) => void;

  constructor(log: AnsiLogger, onChange: (state: LoxoneClientState) => void) {
    this.log = log;
    this.onChange = onChange;
  }

  /**
   * The current state
   * @returns {LoxoneClientState} the current state
   */
  get current(): LoxoneClientState {
    return this._current;
  }

  /**
   * Changes the state, notifying if it differs from the current one
   * @param {LoxoneClientState} state The new state
   */
  set(state: LoxoneClientState): void {
    if (this._current === state) return;
    this._current = state;
    this.log.info(`State changed to: ${YELLOW}${state}${nf}`);
    this.onChange(state);
  }

  /**
   * Whether the current state is one of the states
   * @param {LoxoneClientState[]} states The states
   * @returns {boolean} true if the current state is one of them
   */
  is(...states: LoxoneClientState[]): boolean {
    return states.includes(this._current);
  }

  /**
   * Throws if the current state is none of the allowed states
   * @param {LoxoneClientState[]} allowed The allowed states
   * @param {string} reason The reason included in the error
   * @throws {LoxoneStateError} if the current state is none of the allowed states
   */
  require(allowed: LoxoneClientState[], reason: string): void {
    if (!this.is(...allowed)) throw new LoxoneStateError(`Client is not in an expected state - ${reason}`, this._current);
  }
}

export default ClientStateMachine;
