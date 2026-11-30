import type { AnsiLogger } from 'node-ansi-logger';

import type LoxoneStructure from '../Structure/LoxoneStructure.js';
import { formatEvent } from './EventFormatter.js';
import LoxoneEnrichableEvent from './LoxoneEnrichableEvent.js';
import type { LoxoneEvent } from './LoxoneEvent.js';

interface EventDispatcherOptions {
  maintainLatestEvents: boolean;
  messageLogEnabled: boolean;
  logAllEvents: boolean;
}

/**
 * Filters the events of event tables by the UUID watch list, enriches them with the parsed structure, keeps the latest
 * event of each state and passes them on
 */
class EventDispatcher {
  private readonly watchlist = new Set<string>();

  constructor(
    private readonly structure: LoxoneStructure,
    private readonly log: AnsiLogger,
    private readonly options: EventDispatcherOptions,
  ) {}

  /**
   * Adds UUIDs to the watch list, once it is not empty only events of watched UUIDs are dispatched
   * @param {string[]} uuids the UUIDs to watch
   */
  watch(uuids: string[]): void {
    for (const uuid of uuids) {
      if (this.structure.isLoaded && !this.structure.states.has(uuid)) {
        this.log.warn(`UUID ${uuid} is not present in the structure file`);
      }
      this.watchlist.add(uuid);
    }
  }

  /**
   * Removes UUIDs from the watch list
   * @param {string[]} uuids the UUIDs to stop watching
   */
  unwatch(uuids: string[]): void {
    for (const uuid of uuids) this.watchlist.delete(uuid);
  }

  /**
   * Dispatches the events of an event table
   * @param {T[]} events the events of the table
   * @param {(event: T) => void} emit called with each event passing the watch list
   */
  dispatch<T extends LoxoneEvent>(events: T[], emit: (event: T) => void): void {
    const watched = this.watchlist.size > 0 ? events.filter((event) => this.watchlist.has(event.uuid.stringValue)) : events;
    const logEvents = this.options.messageLogEnabled && (this.options.logAllEvents || this.watchlist.size > 0);
    for (const event of watched) {
      if (this.structure.isLoaded) {
        const state = this.structure.states.get(event.uuid.stringValue);
        if (state && event instanceof LoxoneEnrichableEvent) {
          event.state = state;
          event.isEnriched = true;
        }
        if (state && this.options.maintainLatestEvents) state.latestEvent = event;
      }
      if (logEvents) this.log.debug(`Loxone event: ${formatEvent(event)}`);
      emit(event);
    }
  }
}

export default EventDispatcher;
