import type TextMessage from '../WebSocketMessages/TextMessage.js';
import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown by control() when the Miniserver answers with a code other than 200 or the value "0"
 */
class LoxoneControlError extends LoxoneError {
  constructor(
    message: string,
    public readonly response: TextMessage,
  ) {
    super(message);
    this.name = 'LoxoneControlError';
  }
}

export { LoxoneControlError };
