import type { LoxoneAuthError } from './Errors/LoxoneAuthError.js';
import type LoxoneClientState from './LoxoneClientState.js';
import type LoxoneDayTimerEvent from './LoxoneEvents/LoxoneDayTimerEvent.js';
import type LoxoneTextEvent from './LoxoneEvents/LoxoneTextEvent.js';
import type LoxoneValueEvent from './LoxoneEvents/LoxoneValueEvent.js';
import type LoxoneWeatherEvent from './LoxoneEvents/LoxoneWeatherEvent.js';
import type FileMessage from './WebSocketMessages/FileMessage.js';
import type TextMessage from './WebSocketMessages/TextMessage.js';

interface LoxoneClientEvents {
  connected: () => void;
  disconnected: (reason: string) => void;
  authenticated: () => void;
  ready: () => void;
  error: (err: Error) => void;
  authenticationFailed: (err: LoxoneAuthError) => void;
  textMessage: (text: TextMessage) => void;
  fileMessage: (file: FileMessage) => void;
  stateChanged: (newState: LoxoneClientState) => void;
  valueEvent: (event: LoxoneValueEvent) => void;
  textEvent: (event: LoxoneTextEvent) => void;
  dayTimerEvent: (event: LoxoneDayTimerEvent) => void;
  weatherEvent: (event: LoxoneWeatherEvent) => void;
}

export default LoxoneClientEvents;
