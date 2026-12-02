import { type AnsiLogger, nf, YELLOW } from 'node-ansi-logger';

import { LoxoneStateError } from '../Errors/LoxoneStateError.js';
import LoxoneClientState from '../LoxoneClient/LoxoneClientState.js';

const S = LoxoneClientState;

// the states an attempt in progress can be left for: retrying, failing, cancelled by a signal or disconnect()
const LEAVE_ATTEMPT = [S.reconnecting, S.error, S.disconnected, S.disconnecting];

/** The states each state can change to */
const TRANSITIONS: Readonly<Record<LoxoneClientState, readonly LoxoneClientState[]>> = {
  [S.disconnected]: [S.connecting, S.disconnecting],
  [S.error]: [S.connecting, S.disconnecting],
  [S.connecting]: [S.connected, ...LEAVE_ATTEMPT],
  [S.reconnecting]: [S.connected, S.error, S.disconnected, S.disconnecting],
  [S.connected]: [S.authenticating, ...LEAVE_ATTEMPT],
  [S.authenticating]: [S.waitingForMfaCode, S.authenticated, ...LEAVE_ATTEMPT],
  [S.waitingForMfaCode]: [S.authenticating, ...LEAVE_ATTEMPT],
  [S.authenticated]: [S.ready, ...LEAVE_ATTEMPT],
  [S.ready]: [S.reconnecting, S.disconnected, S.disconnecting],
  [S.disconnecting]: [S.disconnected],
};

/**
 * The state of the client. Only the transitions in the table are allowed, each one is passed to the onTransition
 * callback.
 */
class ClientStateMachine {
  private _current: LoxoneClientState = S.disconnected;

  constructor(
    private readonly log: AnsiLogger,
    private readonly onTransition: (from: LoxoneClientState, to: LoxoneClientState) => void,
  ) {}

  /**
   * The current state
   * @returns {LoxoneClientState} the current state
   */
  get current(): LoxoneClientState {
    return this._current;
  }

  /**
   * Whether the current state can change to a state
   * @param {LoxoneClientState} to The new state
   * @returns {boolean} true if the transition is allowed, or the state is the current one
   */
  canTransition(to: LoxoneClientState): boolean {
    return this._current === to || TRANSITIONS[this._current].includes(to);
  }

  /**
   * Changes the state, does nothing if it is the current one
   * @param {LoxoneClientState} to The new state
   * @throws {LoxoneStateError} if the current state cannot change to the new state
   */
  transition(to: LoxoneClientState): void {
    const from = this._current;
    if (from === to) return;
    if (!TRANSITIONS[from].includes(to)) throw new LoxoneStateError(`Illegal state transition from ${from} to ${to}`, from);
    this._current = to;
    this.log.info(`State changed to: ${YELLOW}${to}${nf}`);
    this.onTransition(from, to);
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
