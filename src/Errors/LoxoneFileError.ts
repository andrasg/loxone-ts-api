import type TextMessage from '../WebSocketMessages/TextMessage.js';
import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown by sendFileCommand() when the Miniserver answers with a text response instead of the file, e.g. 400 when the
 * file does not exist
 */
class LoxoneFileError extends LoxoneError {
  constructor(
    /** The requested file */
    readonly filename: string,
    /** The response of the Miniserver */
    readonly response: TextMessage,
  ) {
    super(`${filename} - Miniserver answered without the file (response.code = ${response.code}, response.value = ${JSON.stringify(response.value)})`);
    this.name = 'LoxoneFileError';
  }
}

export { LoxoneFileError };
