import LoxoneEnrichableEvent, { type StateResolver } from './LoxoneEnrichableEvent.js';

class LoxoneValueEvent extends LoxoneEnrichableEvent {
  readonly typeName = LoxoneValueEvent.name;
  readonly value: number;

  constructor(binaryData: Buffer, offset: number, resolveState?: StateResolver) {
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
