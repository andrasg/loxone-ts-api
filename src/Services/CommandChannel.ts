import { LoxoneFileError } from '../Errors/LoxoneFileError.js';
import { LoxoneTimeoutError } from '../Errors/LoxoneTimeoutError.js';
import type FileMessage from '../WebSocketMessages/FileMessage.js';
import type ParsedHeader from '../WebSocketMessages/ParsedHeader.js';
import TextMessage from '../WebSocketMessages/TextMessage.js';

type CommandResponse = TextMessage | FileMessage | ParsedHeader;

interface PendingCommand {
  kind: 'text' | 'file';
  command: string;
  // the controls the Miniserver may echo in its response
  keys: Set<string>;
  resolve: (response: CommandResponse) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * The controls the Miniserver may echo for the commands: it drops the query string, e.g. getjwt without "?otp=", and
 * may answer jdev commands as dev, e.g. getkey2 once authenticated.
 * @param {string[]} commands The command as sent and, for encrypted commands, the encrypted command
 * @returns {Set<string>} the controls a response to the command may have
 */
export function commandKeys(...commands: string[]): Set<string> {
  const keys = new Set<string>();
  for (const command of commands) {
    for (const variant of [command, command.split('?')[0]]) {
      keys.add(variant);
      keys.add(variant.replace('jdev', 'dev'));
    }
  }
  return keys;
}

/**
 * The commands waiting for their response. Text responses are matched by the control they echo, file responses do not
 * tell the file name and answer the file requests in the order they were sent.
 */
class CommandChannel {
  private pending: PendingCommand[] = [];

  /**
   * Waits for the response to a command
   * @param {'text' | 'file'} kind Whether a text or file response is expected
   * @param {string} command The command, the file name for file requests
   * @param {Set<string>} keys The controls the response may echo, see commandKeys
   * @param {number} timeoutMs Time in milliseconds to wait for the response
   * @param {() => void} send Sends the command, after it is registered to receive its response
   * @returns {Promise<T>} The response
   */
  async request<T extends CommandResponse>(kind: 'text' | 'file', command: string, keys: Set<string>, timeoutMs: number, send: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = {
        kind,
        command,
        keys,
        // the caller expects the response type of its kind of command
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        resolve: resolve as (response: CommandResponse) => void,
        reject,
        timer: setTimeout(() => {
          this.remove(entry);
          reject(new LoxoneTimeoutError(command, timeoutMs));
        }, timeoutMs),
      };
      this.pending.push(entry);
      try {
        send();
      } catch (error: unknown) {
        clearTimeout(entry.timer);
        this.remove(entry);
        reject(error);
      }
    });
  }

  /**
   * Resolves the oldest command waiting for a response echoing the control. A file request answered with text, e.g. 400
   * for a missing file, is rejected.
   * @param {string} control The control echoed by the response
   * @param {TextMessage | ParsedHeader} response The response
   * @returns {boolean} true if a command was waiting for the response
   */
  resolve(control: string, response: TextMessage | ParsedHeader): boolean {
    const entry = this.pending.find((pending) => pending.keys.has(control));
    if (!entry) return false;
    const settled = this.settle(entry);
    if (entry.kind === 'file' && response instanceof TextMessage) settled.reject(new LoxoneFileError(entry.command, response));
    else settled.resolve(response);
    return true;
  }

  /**
   * Resolves the oldest file request with the file decoded for its file name
   * @param {(filename: string) => FileMessage} decode Decodes the file for the requested file name, '' if none
   * @returns {FileMessage | undefined} the file if no request was waiting for it
   */
  resolveFile(decode: (filename: string) => FileMessage): FileMessage | undefined {
    const entry = this.pending.find((pending) => pending.kind === 'file');
    if (!entry) return decode('');
    this.settle(entry);
    try {
      entry.resolve(decode(entry.command));
    } catch (error: unknown) {
      entry.reject(error);
    }
    return undefined;
  }

  /**
   * Rejects all commands waiting for a response
   * @param {string} reason The reason
   */
  rejectAll(reason: string): void {
    const error = new Error(`Failing pending request because ${reason}`);
    const pending = this.pending;
    this.pending = [];
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private settle(entry: PendingCommand): PendingCommand {
    clearTimeout(entry.timer);
    this.remove(entry);
    return entry;
  }

  private remove(entry: PendingCommand): void {
    const index = this.pending.indexOf(entry);
    if (index !== -1) this.pending.splice(index, 1);
  }
}

export default CommandChannel;
