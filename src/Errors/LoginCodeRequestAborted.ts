/**
 * Thrown when disconnect() stops waiting for a Multi-Factor Authentication login code
 * @internal
 */
class LoginCodeRequestAborted extends Error {
  constructor() {
    super('Stopped waiting for the login code');
    this.name = 'LoginCodeRequestAborted';
  }
}

export { LoginCodeRequestAborted };
