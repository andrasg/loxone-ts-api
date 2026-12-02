import type State from '../Structure/State.js';
import UUID from '../Structure/UUID.js';
import LoxoneStateEvent from './LoxoneStateEvent.js';

class LoxoneTextEvent extends LoxoneStateEvent {
  readonly typeName = LoxoneTextEvent.name;
  readonly uuidIcon: UUID;
  readonly textLength: number;
  readonly text: string;

  constructor(binaryData: Buffer, offset: number, resolveState?: (uuid: string) => State | undefined) {
    super(binaryData, offset, resolveState);

    let position = offset;
    position += this.uuid.dataLength;
    this.uuidIcon = new UUID(binaryData, position);
    position += this.uuidIcon.dataLength;
    this.textLength = binaryData.readUInt32LE(position);
    position += 4;
    this.text = binaryData.toString('utf8', position, position + this.textLength);
  }

  override dataLength(): number {
    return (Math.floor((4 + this.textLength + this.uuid.dataLength + this.uuidIcon.dataLength - 1) / 4) + 1) * 4;
  }

  override valueString(): string {
    return this.text;
  }
}

export default LoxoneTextEvent;
