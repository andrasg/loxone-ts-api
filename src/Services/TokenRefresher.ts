import type { AnsiLogger } from 'node-ansi-logger';

import { describeError } from '../Utils/ErrorFormatter.js';

// refresh this long before the expiry, or at half of the remaining time if it is shorter
const REFRESH_BUFFER_MS = 2 * 3600 * 1000;
// never refresh back-to-back, e.g. when the Miniserver returns a token expiring soon
const MIN_REFRESH_DELAY_MS = 10_000;
// timers are capped, longer delays are re-evaluated when the timer fires
const MAX_TIMER_MS = 7 * 24 * 3600 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;

/**
 * Renews the token of a connection before it expires, retrying failed renewals until it expires. Stopped when the
 * connection closes.
 */
class TokenRefresher {
  private timer: NodeJS.Timeout | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private notifiedExpiry: number | undefined;
  private retries = 0;
  private readonly stopped = new AbortController();

  /**
   * @param {AnsiLogger} log The logger
   * @param {() => Date | undefined} expiry Returns the expiry of the current token
   * @param {(signal: AbortSignal) => Promise<void>} renew Refreshes the token, rejects if it expired
   * @param {(expiredAt: Date) => void} [expired] (optional) called when the current token expires
   */
  constructor(
    private readonly log: AnsiLogger,
    private readonly expiry: () => Date | undefined,
    private readonly renew: (signal: AbortSignal) => Promise<void>,
    private readonly expired?: (expiredAt: Date) => void,
  ) {}

  /** Schedules the renewal of the current token */
  start(): void {
    this.notifiedExpiry = undefined;
    this.scheduleExpiry();
    this.schedule();
  }

  /**
   * Whether the refresher was stopped, e.g. as the token was killed
   * @returns {boolean} true once stopped
   */
  get isStopped(): boolean {
    return this.stopped.signal.aborted;
  }

  /** Stops renewing, a renewal in progress does not save its token or reschedule */
  stop(): void {
    this.stopped.abort(new Error('Token refresh stopped'));
    this.clearTimer();
    this.clearExpiryTimer();
  }

  private schedule(delayMs?: number): void {
    this.clearTimer();
    if (this.stopped.signal.aborted) return;
    const expiry = this.expiry();
    if (!expiry) return;
    const remainingMs = expiry.getTime() - Date.now();
    if (remainingMs <= 0) {
      this.notifyExpired(expiry);
      return;
    }
    let refreshInMs = delayMs;
    if (refreshInMs === undefined) {
      refreshInMs = Math.max(remainingMs - Math.min(REFRESH_BUFFER_MS, remainingMs / 2), MIN_REFRESH_DELAY_MS);
      const at = new Date(Date.now() + refreshInMs).toLocaleString();
      this.log.info(`Scheduling token refresh at ${at}`);
    }
    refreshInMs = Math.min(refreshInMs, remainingMs);
    const due = refreshInMs <= MAX_TIMER_MS;
    this.timer = setTimeout(
      () => {
        if (due) void this.run();
        else this.schedule(delayMs === undefined ? undefined : delayMs - MAX_TIMER_MS);
      },
      Math.min(refreshInMs, MAX_TIMER_MS),
    );
  }

  private async run(): Promise<void> {
    if (this.stopped.signal.aborted) return;
    const expiry = this.expiry();
    if (expiry && expiry.getTime() <= Date.now()) {
      this.notifyExpired(expiry);
      return;
    }
    const signal = this.stopped.signal;
    try {
      this.log.info('Reached scheduled token refresh time');
      await this.renew(signal);
      if (signal.aborted) return;
      this.retries = 0;
      this.schedule();
    } catch (error: unknown) {
      if (signal.aborted) {
        this.log.debug(`Token refresh failed after it was stopped, not retrying: ${describeError(error)}`);
        return;
      }
      this.retries++;
      this.log.error(`Token refresh failed (attempt ${this.retries}):`, error);
      this.schedule(RETRY_DELAY_MS * this.retries);
    }
  }

  private scheduleExpiry(): void {
    this.clearExpiryTimer();
    const expiry = this.expiry();
    if (!expiry || this.stopped.signal.aborted) return;
    const remainingMs = expiry.getTime() - Date.now();
    const delayMs = Math.max(remainingMs, 0);
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = undefined;
        if (delayMs > MAX_TIMER_MS) {
          this.scheduleExpiry();
          return;
        }
        this.notifyExpired(expiry);
      },
      Math.min(delayMs, MAX_TIMER_MS),
    );
  }

  private notifyExpired(expectedExpiry: Date): void {
    const expired = this.expired;
    const expiry = this.expiry();
    if (!expired || !expiry || this.stopped.signal.aborted) return;
    if (expiry.getTime() !== expectedExpiry.getTime()) {
      this.start();
      return;
    }
    if (this.notifiedExpiry === expiry.getTime()) return;
    this.notifiedExpiry = expiry.getTime();
    this.clearTimer();
    this.clearExpiryTimer();
    this.log.warn(`Token expired at ${expiry.toLocaleString()}`);
    expired(expiry);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }
}

export default TokenRefresher;
