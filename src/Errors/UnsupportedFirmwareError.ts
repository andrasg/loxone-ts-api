import { LoxoneError } from './LoxoneError.js';

/**
 * Thrown when the Miniserver firmware is older than the client supports, auto-reconnect is suspended then
 */
class UnsupportedFirmwareError extends LoxoneError {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedFirmwareError';
  }
}

export { UnsupportedFirmwareError };
