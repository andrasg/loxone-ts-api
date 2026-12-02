import { GREY, YELLOW } from 'node-ansi-logger';

import type { LoxoneEvent } from './LoxoneEvent.js';

/**
 * Formats an event like toString(), highlighted for the terminal
 * @param {LoxoneEvent} event the event
 * @returns {string} the event with ANSI colors
 */
function formatEvent(event: LoxoneEvent): string {
  const path = event
    .pathSegments()
    .map((segment) => `${YELLOW}${segment}`)
    .join(`${GREY}/`);
  return `${path}${GREY} = ${YELLOW}${event.valueString()}`;
}

export { formatEvent };
