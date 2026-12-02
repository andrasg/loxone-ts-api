import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown by connect() when connecting is cancelled, by disconnect() or by aborting its signal. The cause is the abort
 * reason of the signal.
 */
class LoxoneAbortError extends LoxoneError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LoxoneAbortError';
  }
}

export { LoxoneAbortError };
