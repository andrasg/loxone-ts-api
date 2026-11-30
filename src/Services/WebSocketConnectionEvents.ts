import type LoxoneDayTimerEvent from '../LoxoneEvents/LoxoneDayTimerEvent.js';
import type LoxoneTextEvent from '../LoxoneEvents/LoxoneTextEvent.js';
import type LoxoneValueEvent from '../LoxoneEvents/LoxoneValueEvent.js';
import type LoxoneWeatherEvent from '../LoxoneEvents/LoxoneWeatherEvent.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type ParsedHeader from '../WebSocketMessages/ParsedHeader.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';

interface WebSocketConnectionEvents {
  connected: () => void;
  disconnected: (reason: string) => void;
  error: (err: Error) => void;
  header: (header: ParsedHeader) => void;
  keepalive: (header: ParsedHeader) => void;
  textMessage: (text: TextMessage) => void;
  fileMessage: (file: FileMessage) => void;
  valueEvents: (eventTable: LoxoneValueEvent[]) => void;
  textEvents: (eventTable: LoxoneTextEvent[]) => void;
  dayTimerEvents: (eventTable: LoxoneDayTimerEvent[]) => void;
  weatherEvents: (eventTable: LoxoneWeatherEvent[]) => void;
}

export default WebSocketConnectionEvents;
