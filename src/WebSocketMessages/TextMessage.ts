import { GREEN, GREY, RED } from "node-ansi-logger";
import { maskEnc, maskProperties } from "../Utils/Masker.js";

class TextMessage {
  private json;
  type: "json" | "control" | "text";
  data: string | undefined;
  control: string | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any
  value: any;
  code: number | undefined;
  reason: string | undefined;

  constructor(utf8Data: string) {
    try {
      this.json = JSON.parse(utf8Data);
      this.type = "json";
      this.data = this.json;
      if (this.json.LL) {
        if (this.json.LL.code || this.json.LL.Code)
          this.code = Number.parseInt(this.json.LL.Code ?? this.json.LL.code);
        if (typeof this.json.LL.reason === "string") this.reason = this.json.LL.reason;

        if (this.json.LL.control) {
          this.type = "control";
          this.control = this.json.LL.control;
          this.value = this.json.LL.value;
        }
      }
    } catch {
      this.type = "text";
      this.data = utf8Data;
    }
  }

  toString(): string {
    switch (this.type) {
      case "text":
        return `${this.formatCode(this.code)} - ${this.data ?? ""}`;
      case "json": {
        const jsonText = JSON.stringify(this.data ?? {});
        return maskProperties(jsonText, ["token", "key", "salt"]);
      }
      case "control": {
        let jsonText = JSON.stringify(this.value);
        if (jsonText === '"1"') jsonText = `${GREEN}"1"`;
        if (jsonText === '"0"') jsonText = `${RED}"0"`;
        const reason = this.reason ? ` (reason: ${this.reason})` : "";
        return `${this.formatCode(this.code)}${GREY} - ${maskEnc(this.control)} = ${maskProperties(jsonText, ["token", "key", "salt"])}${reason}`;
      }
      default:
        throw new Error(`Unknown message type`);
    }
  }

  private formatCode(code: number | undefined): string {
    let color = GREEN;
    if (!code || code !== 200) color = RED;
    return `${color}${code}${GREY}`;
  }
}

export default TextMessage;
