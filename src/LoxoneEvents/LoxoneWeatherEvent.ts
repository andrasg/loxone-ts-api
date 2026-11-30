import { LoxoneEvent } from './LoxoneEvent.js';

class LoxoneWeatherEvent extends LoxoneEvent {
  readonly typeName = LoxoneWeatherEvent.name;
  readonly lastUpdate: number;
  readonly entries: number;
  readonly entry: {
    timestamp: number;
    weatherType: number;
    windDirection: number;
    solarRadiation: number;
    relativeHumidity: number;
    temperature: number;
    perceivedTemperature: number;
    dewPoint: number;
    precipitation: number;
    windSpeed: number;
    barometricPressure: number;
  }[];

  constructor(binaryData: Buffer, offset: number) {
    super(binaryData, offset);

    let position = offset;
    position += this.uuid.dataLength;
    this.lastUpdate = binaryData.readUInt32LE(position);
    position += 4;
    this.entries = binaryData.readInt32LE(position);
    position += 4;

    this.entry = [];

    for (let i = 0; i < this.entries; i++) {
      this.entry.push({
        timestamp: binaryData.readInt32LE(position),
        weatherType: binaryData.readInt32LE(position + 4),
        windDirection: binaryData.readInt32LE(position + 8),
        solarRadiation: binaryData.readInt32LE(position + 12),
        relativeHumidity: binaryData.readInt32LE(position + 16),
        temperature: binaryData.readDoubleLE(position + 20),
        perceivedTemperature: binaryData.readDoubleLE(position + 28),
        dewPoint: binaryData.readDoubleLE(position + 36),
        precipitation: binaryData.readDoubleLE(position + 44),
        windSpeed: binaryData.readDoubleLE(position + 52),
        barometricPressure: binaryData.readDoubleLE(position + 60),
      });
      position += 68;
    }
  }

  override dataLength(): number {
    return this.uuid.dataLength + 4 + 4 + this.entries * 68;
  }

  override valueString(): string {
    return `lastUpdate=${this.lastUpdate}, entries=${this.entries}`;
  }
}

export default LoxoneWeatherEvent;
