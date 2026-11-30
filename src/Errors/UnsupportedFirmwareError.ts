/**
 * Thrown when the Miniserver firmware is older than the client supports, auto-reconnect is suspended then
 */
class UnsupportedFirmwareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedFirmwareError';
  }
}

export { UnsupportedFirmwareError };
