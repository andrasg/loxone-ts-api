import type { AnsiLogger } from 'node-ansi-logger';

/**
 * Reconnects with an increasing delay after the connection drops or connecting fails
 */
class AutoReconnect {
  private enabled: boolean;
  private inProgress = false;
  private reconnectTimeout: NodeJS.Timeout | undefined;
  private readonly reconnect: (existingToken?: string) => Promise<void>;
  private readonly log: AnsiLogger;
  // resolve function for the pending sleep so we can cancel it
  private reconnectResolve: undefined | ((value: boolean | PromiseLike<boolean>) => void);
  private reconnectDelayMs = 1000;
  // set when retrying can't succeed (e.g. wrong password), until the next explicit connect
  private suspended = false;

  /**
   * @param {(existingToken?: string) => Promise<void>} reconnect Connects again, e.g. LoxoneClient.connect
   * @param {AnsiLogger} log The logger
   * @param {boolean} autoReconnectEnabled Whether reconnecting is enabled
   */
  constructor(reconnect: (existingToken?: string) => Promise<void>, log: AnsiLogger, autoReconnectEnabled: boolean) {
    this.enabled = autoReconnectEnabled;
    this.reconnect = reconnect;
    this.log = log;
  }

  /**
   * Whether reconnecting is enabled
   * @returns {boolean} true if enabled
   */
  get autoReconnectEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Whether the reconnect loop is running
   * @returns {boolean} true while waiting for or attempting a reconnect
   */
  get autoReconnectingInProgress(): boolean {
    return this.inProgress;
  }

  /**
   * Runs an operation with reconnecting disabled, e.g. a one-shot connection that must not be retried, and restores
   * the setting afterwards
   * @param {() => Promise<T>} run The operation
   * @returns {Promise<T>} the result of the operation
   */
  async withoutAutoReconnect<T>(run: () => Promise<T>): Promise<T> {
    const enabled = this.enabled;
    this.disableAutoReconnect();
    try {
      return await run();
    } finally {
      this.enabled = enabled;
    }
  }

  async startAutoReconnect(existingToken?: string): Promise<void> {
    if (this.inProgress) return;
    if (!this.enabled) return;
    if (this.suspended) return;

    this.inProgress = true;

    // run a cancelable loop that attempts to reconnect every 30s
    while (this.enabled && this.inProgress) {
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
    this.inProgress = false;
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
    this.enabled = false;
    this.stopAutoReconnect();
  }
}

export default AutoReconnect;
