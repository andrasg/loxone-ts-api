import type State from '../Structure/State.js';
import LoxoneStateEvent from './LoxoneStateEvent.js';

class LoxoneValueEvent extends LoxoneStateEvent {
  readonly typeName = LoxoneValueEvent.name;
  readonly value: number;

  constructor(binaryData: Buffer, offset: number, resolveState?: (uuid: string) => State | undefined) {
    super(binaryData, offset, resolveState);

    this.value = binaryData.readDoubleLE(offset + this.uuid.dataLength);
  }

  override dataLength(): number {
    return 8 + this.uuid.dataLength; // should always be 24
  }

  override valueString(): string {
    return `${this.value}`;
  }
}

export default LoxoneValueEvent;
