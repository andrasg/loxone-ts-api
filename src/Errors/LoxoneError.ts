/**
 * Base class of the errors thrown by the client, public methods rethrow them as is and wrap other errors
 */
class LoxoneError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LoxoneError';
  }
}

export { LoxoneError };
