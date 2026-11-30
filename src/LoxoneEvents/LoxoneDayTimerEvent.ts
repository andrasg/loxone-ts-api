import { LoxoneEvent } from './LoxoneEvent.js';

class LoxoneDayTimerEvent extends LoxoneEvent {
  readonly typeName = LoxoneDayTimerEvent.name;
  readonly defValue: number;
  readonly entries: number;
  readonly entry: { mode: number; from: number; to: number; needActivate: number; value: number }[];

  constructor(binaryData: Buffer, offset: number) {
    super(binaryData, offset);

    let position = offset;
    position += this.uuid.dataLength;
    this.defValue = binaryData.readDoubleLE(position);
    position += 8;
    this.entries = binaryData.readInt32LE(position);
    position += 4;

    this.entry = [];

    for (let i = 0; i < this.entries; i++) {
      this.entry.push({
        mode: binaryData.readInt32LE(position),
        from: binaryData.readInt32LE(position + 4),
        to: binaryData.readInt32LE(position + 8),
        needActivate: binaryData.readInt32LE(position + 12),
        value: binaryData.readDoubleLE(position + 16),
      });
      position += 24;
    }
  }

  override dataLength(): number {
    return this.uuid.dataLength + 8 + 4 + this.entries * 24;
  }

  override valueString(): string {
    return `defValue=${this.defValue}, entries=${this.entries}`;
  }
}

export default LoxoneDayTimerEvent;
