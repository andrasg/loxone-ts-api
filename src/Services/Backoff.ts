import { setTimeout as delay } from 'node:timers/promises';

/**
 * Exponentially increasing delays between reconnect attempts, with jitter so clients do not retry in lockstep
 */
class Backoff {
  private attempt = 0;

  constructor(
    private readonly initialMs = 1000,
    private readonly maxMs = 30_000,
  ) {}

  /**
   * The delay before the next attempt
   * @returns {number} time in milliseconds, between half and all of the current backoff
   */
  next(): number {
    const base = Math.min(this.initialMs * 2 ** this.attempt, this.maxMs);
    this.attempt = Math.min(this.attempt + 1, 32);
    return Math.round(base / 2 + (Math.random() * base) / 2);
  }

  /** Starts over with the initial delay, e.g. once connected */
  reset(): void {
    this.attempt = 0;
  }
}

/**
 * Waits, rejecting as soon as the signal is aborted
 * @param {number} ms time in milliseconds
 * @param {AbortSignal} signal aborts waiting
 */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

/**
 * Settles with the promise, or rejects with the abort reason as soon as the signal is aborted
 * @param {Promise<T>} promise the promise
 * @param {AbortSignal} signal aborts waiting
 * @returns {Promise<T>} the result of the promise
 */
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export default Backoff;
