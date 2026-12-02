import type { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';
import type LoxoneDayTimerEvent from '../Events/LoxoneDayTimerEvent.js';
import type LoxoneTextEvent from '../Events/LoxoneTextEvent.js';
import type LoxoneValueEvent from '../Events/LoxoneValueEvent.js';
import type LoxoneWeatherEvent from '../Events/LoxoneWeatherEvent.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import type LoxoneClientState from './LoxoneClientState.js';

interface LoxoneClientEvents {
  connected: () => void;
  disconnected: (reason: string) => void;
  authenticated: () => void;
  ready: () => void;
  authenticationFailed: (err: LoxoneAuthError) => void;
  textMessage: (text: TextMessage) => void;
  fileMessage: (file: FileMessage) => void;
  stateChanged: (newState: LoxoneClientState) => void;
  valueEvent: (event: LoxoneValueEvent) => void;
  textEvent: (event: LoxoneTextEvent) => void;
  dayTimerEvent: (event: LoxoneDayTimerEvent) => void;
  weatherEvent: (event: LoxoneWeatherEvent) => void;
  tokenExpired: (expiredAt: Date) => void;
  tokenChanged: (token: string, validUntil: Date) => void;
}

export default LoxoneClientEvents;
