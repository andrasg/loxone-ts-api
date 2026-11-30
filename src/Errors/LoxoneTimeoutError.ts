import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown when the Miniserver does not answer a command in time
 */
class LoxoneTimeoutError extends LoxoneError {
  constructor(
    /** The command that was not answered */
    readonly command: string,
    /** The time waited for the answer, in milliseconds */
    readonly timeoutMs: number,
  ) {
    super(`No answer for command=${command} after ${timeoutMs}ms`);
    this.name = 'LoxoneTimeoutError';
  }
}

export { LoxoneTimeoutError };
