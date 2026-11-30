import type { AnsiLogger } from 'node-ansi-logger';

class AutoReconnect {
  autoReconnectEnabled: boolean;
  autoReconnectingInProgress = false;
  reconnectTimeout: NodeJS.Timeout | undefined;
  private readonly reconnect: (existingToken?: string) => Promise<void>;
  log: AnsiLogger;
  // resolve function for the pending sleep so we can cancel it
  reconnectResolve: undefined | ((value: boolean | PromiseLike<boolean>) => void);
  reconnectDelayMs = 1000;
  // set when retrying can't succeed (e.g. wrong password), until the next explicit connect
  private suspended = false;

  /**
   * @param {(existingToken?: string) => Promise<void>} reconnect Connects again, e.g. LoxoneClient.connect
   * @param {AnsiLogger} log The logger
   * @param {boolean} autoReconnectEnabled Whether reconnecting is enabled
   */
  constructor(reconnect: (existingToken?: string) => Promise<void>, log: AnsiLogger, autoReconnectEnabled: boolean) {
    this.autoReconnectEnabled = autoReconnectEnabled;
    this.reconnect = reconnect;
    this.log = log;
  }

  async startAutoReconnect(existingToken?: string): Promise<void> {
    if (this.autoReconnectingInProgress) return;
    if (!this.autoReconnectEnabled) return;
    if (this.suspended) return;

    this.autoReconnectingInProgress = true;

    // run a cancelable loop that attempts to reconnect every 30s
    while (this.autoReconnectEnabled && this.autoReconnectingInProgress) {
      const delay = this.getNextReconnectDelay();
      this.log.info(`Waiting ${delay / 1000} seconds before reconnecting`);

      // allow aborting
      const shouldReturn = await new Promise<boolean>((resolve) => {
        this.reconnectResolve = resolve;
        this.reconnectTimeout = setTimeout(() => {
          this.reconnectTimeout = undefined;
          this.reconnectResolve = undefined;
          resolve(false);
        }, delay);
      });
      if (shouldReturn) return;

      this.log.info(`Reconnecting after disconnect...`);
      try {
        await this.reconnect(existingToken);
      } catch (err) {
        this.log.error(`Reconnect attempt failed: ${String(err)}`, String(err));
      }
    }
  }

  private getNextReconnectDelay(): number {
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30000);
    return delay;
  }

  stopAutoReconnect(): void {
    this.autoReconnectingInProgress = false;
    // reset delay
    this.reconnectDelayMs = 1000;

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    // if a sleep is pending, resolve it so the loop can exit promptly
    if (this.reconnectResolve) {
      this.log.info('Stopping pending reconnect');
      try {
        this.reconnectResolve(true);
      } catch {
        /* ignore */
      }
      this.reconnectResolve = undefined;
    }
  }

  suspend(): void {
    this.suspended = true;
    this.stopAutoReconnect();
  }

  resume(): void {
    this.suspended = false;
  }

  disableAutoReconnect(): void {
    this.autoReconnectEnabled = false;
    this.stopAutoReconnect();
  }
}

export default AutoReconnect;
