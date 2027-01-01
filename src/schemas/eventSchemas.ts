/**
 * Versioning of the published event payload schemas (`schemas/events/`).
 *
 * SSE frames carry the version as a string, webhook envelopes as the integer
 * major version (see docs/events.md and docs/webhooks.md).
 */

/** Schema version stamped on SSE frames. */
export const EVENT_SCHEMA_VERSION = '1.0';

/**
 * Event types whose payload schema has moved past v1. When a breaking
 * `<eventType>.v2.json` is published, add `<eventType>: 2` here.
 */
const EVENT_SCHEMA_VERSION_OVERRIDES: Readonly<Record<string, number>> = {};

/** Integer schema version stamped on webhook envelopes for `eventType`. */
export function getEventSchemaVersion(eventType: string): number {
  return EVENT_SCHEMA_VERSION_OVERRIDES[eventType] ?? 1;
}
