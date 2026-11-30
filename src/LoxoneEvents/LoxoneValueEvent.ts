import LoxoneEnrichableEvent from './LoxoneEnrichableEvent.js';

class LoxoneValueEvent extends LoxoneEnrichableEvent {
  typeName = LoxoneValueEvent.name;
  value: number;

  constructor(binaryData: Buffer, offset: number) {
    super(binaryData, offset);

    this.value = binaryData.readDoubleLE(offset + this.uuid.data_length);
  }

  override data_length(): number {
    return 8 + this.uuid.data_length; // should always be 24
  }

  override valueString(): string {
    return `${this.value}`;
  }
}

export default LoxoneValueEvent;
