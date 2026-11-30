import type { WebSocket } from 'ws';

import LoxoneDayTimerEvent from '../LoxoneEvents/LoxoneDayTimerEvent.js';
import type { StateResolver } from '../LoxoneEvents/LoxoneEnrichableEvent.js';
import type { LoxoneEvent, LoxoneEventCtor } from '../LoxoneEvents/LoxoneEvent.js';
import LoxoneTextEvent from '../LoxoneEvents/LoxoneTextEvent.js';
import LoxoneValueEvent from '../LoxoneEvents/LoxoneValueEvent.js';
import LoxoneWeatherEvent from '../LoxoneEvents/LoxoneWeatherEvent.js';
import { rawDataToString } from '../Utils/RawData.js';
import MessageType from '../WebSocketMessages/MessageType.js';
import ParsedHeader from '../WebSocketMessages/ParsedHeader.js';
import TextMessage from '../WebSocketMessages/TextMessage.js';

export type DecodedMessage =
  | { kind: 'header'; header: ParsedHeader }
  | { kind: 'text'; message: TextMessage }
  // file responses do not tell the file name, the payload is decoded once the request is known
  | { kind: 'file'; data: WebSocket.RawData; isBinary: boolean }
  | { kind: 'event_table_values'; events: LoxoneValueEvent[] }
  | { kind: 'event_table_text'; events: LoxoneTextEvent[] }
  | { kind: 'event_table_day_timer'; events: LoxoneDayTimerEvent[] }
  | { kind: 'event_table_weather'; events: LoxoneWeatherEvent[] }
  | { kind: 'unexpected'; messageType: MessageType };

/**
 * Decodes the websocket messages of the Miniserver: every payload is preceded by a binary header announcing its type.
 */
class MessageDecoder {
  private nextExpectedMessageType: MessageType = MessageType.HEADER;
  private readonly resolveState: StateResolver | undefined;

  /**
   * @param {StateResolver} [resolveState] (optional) looks up the states of value and text events
   */
  constructor(resolveState?: StateResolver) {
    this.resolveState = resolveState;
  }

  /**
   * Decodes a websocket message
   * @param {WebSocket.RawData} data The message data
   * @param {boolean} isBinary Whether the message is binary
   * @returns {DecodedMessage} The decoded message
   */
  decode(data: WebSocket.RawData, isBinary: boolean): DecodedMessage {
    const messageType = this.nextExpectedMessageType;
    if (messageType === MessageType.HEADER) {
      if (!isBinary) throw new Error('Expected binary data for header');
      const header = ParsedHeader.fromWsMessage(data, isBinary);
      this.nextExpectedMessageType = header.getNextExpectedMessageType();
      return { kind: 'header', header };
    }

    this.nextExpectedMessageType = MessageType.HEADER;
    switch (messageType) {
      case MessageType.TEXT:
        if (isBinary) throw new Error('Expected non-binary data for text');
        return { kind: 'text', message: new TextMessage(rawDataToString(data)) };
      case MessageType.BINARY_FILE:
        return { kind: 'file', data, isBinary };
      case MessageType.ETABLE_VALUES:
        return { kind: 'event_table_values', events: parseEventTable(LoxoneValueEvent, data, isBinary, this.resolveState) };
      case MessageType.ETABLE_TEXT:
        return { kind: 'event_table_text', events: parseEventTable(LoxoneTextEvent, data, isBinary, this.resolveState) };
      case MessageType.ETABLE_DAYTIMER:
        return { kind: 'event_table_day_timer', events: parseEventTable(LoxoneDayTimerEvent, data, isBinary, this.resolveState) };
      case MessageType.ETABLE_WEATHER:
        return { kind: 'event_table_weather', events: parseEventTable(LoxoneWeatherEvent, data, isBinary, this.resolveState) };
      default:
        // stay in the unexpected state, as before the decoder was extracted
        this.nextExpectedMessageType = messageType;
        return { kind: 'unexpected', messageType };
    }
  }

  /** Expects a header next, e.g. after the websocket was closed in the middle of a message */
  reset(): void {
    this.nextExpectedMessageType = MessageType.HEADER;
  }
}

function parseEventTable<T extends LoxoneEvent>(ctorType: LoxoneEventCtor<T>, raw: WebSocket.RawData, isBinary: boolean, resolveState: StateResolver | undefined): T[] {
  if (!isBinary) throw new Error('Expected binary data for event table');
  if (!Buffer.isBuffer(raw)) throw new Error('data is not buffer');

  const items: T[] = [];
  let idx = 0;
  while (idx < raw.length) {
    const event = new ctorType(raw, idx, resolveState);
    items.push(event);
    idx += event.dataLength();
  }
  return items;
}

export default MessageDecoder;
