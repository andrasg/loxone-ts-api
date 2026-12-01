import type State from '../Structure/State.js';
import UUID from '../WebSocketMessages/UUID.js';

abstract class LoxoneEvent {
  readonly uuid: UUID;
  readonly date: Date;
  abstract readonly typeName: string;

  constructor(binaryData: Buffer, offset: number) {
    this.uuid = new UUID(binaryData, offset);
    this.date = new Date();
  }

  /**
   * The number of bytes of the event in its event table
   * @returns {number} the number of bytes
   */
  abstract dataLength(): number;

  /**
   * The segments of toPath()
   * @returns {string[]} the segments, by default the UUID only
   */
  pathSegments(): string[] {
    return [this.uuid.stringValue];
  }

  /**
   * Identifies the source of the event, e.g. "Kitchen/Ceiling/active" for enriched events, otherwise the UUID
   * @returns {string} the path
   */
  toPath(): string {
    return this.pathSegments().join('/');
  }

  /**
   * The value of the event as shown by toString()
   * @returns {string} the value
   */
  abstract valueString(): string;

  /**
   * Describes the event as "path = value"
   * @returns {string} the description
   */
  toString(): string {
    return `${this.toPath()} = ${this.valueString()}`;
  }
}

type LoxoneEventCtor<T extends LoxoneEvent> = new (binaryData: Buffer, offset: number, resolveState?: (uuid: string) => State | undefined) => T;

export { LoxoneEvent, LoxoneEventCtor };
