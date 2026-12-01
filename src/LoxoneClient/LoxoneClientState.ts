/** The connection states of the Loxone client */
const LoxoneClientState = {
  disconnected: 'disconnected',
  disconnecting: 'disconnecting',
  connecting: 'connecting',
  connected: 'connected',
  authenticating: 'authenticating',
  waitingForMfaCode: 'waitingForMfaCode',
  authenticated: 'authenticated',
  ready: 'ready',
  reconnecting: 'reconnecting',
  error: 'error',
} as const;

type LoxoneClientState = (typeof LoxoneClientState)[keyof typeof LoxoneClientState];

export default LoxoneClientState;
