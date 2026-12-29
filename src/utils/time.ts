/**
 * Timestamp unit helpers.
 *
 * Timestamps in this codebase are stored in several units (seconds, milliseconds,
 * ISO-8601 strings). To make units explicit at the type level, use the branded
 * types below instead of bare `number` for any timestamp value.
 *
 * - `UnixSeconds` – whole seconds since the Unix epoch (e.g. `Math.floor(Date.now() / 1000)`).
 * - `UnixMillis`  – milliseconds since the Unix epoch (e.g. `Date.now()`).
 *
 * Because the brands are nominal, passing a `UnixSeconds` where a `UnixMillis` is
 * expected (or vice versa) is a compile-time error. Convert explicitly with
 * `secondsToMillis()` / `millisToSeconds()`.
 */

declare const unixSecondsBrand: unique symbol;
declare const unixMillisBrand: unique symbol;

/** Whole seconds since the Unix epoch (1970-01-01T00:00:00Z). */
export type UnixSeconds = number & { readonly [unixSecondsBrand]: 'UnixSeconds' };

/** Milliseconds since the Unix epoch (1970-01-01T00:00:00Z). */
export type UnixMillis = number & { readonly [unixMillisBrand]: 'UnixMillis' };

/**
 * Assert that a number is a valid `UnixSeconds` value.
 * Throws if the value is not a finite number.
 */
export function asUnixSeconds(value: number): UnixSeconds {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected a finite UnixSeconds value, got ${value}`);
  }
  return value as UnixSeconds;
}

/**
 * Assert that a number is a valid `UnixMillis` value.
 * Throws if the value is not a finite number.
 */
export function asUnixMillis(value: number): UnixMillis {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected a finite UnixMillis value, got ${value}`);
  }
  return value as UnixMillis;
}

/** Current time in whole seconds since the Unix epoch. */
export function nowSeconds(): UnixSeconds {
  return Math.floor(Date.now() / 1000) as UnixSeconds;
}

/** Current time in milliseconds since the Unix epoch. */
export function nowMillis(): UnixMillis {
  return Date.now() as UnixMillis;
}

/** Convert seconds to milliseconds. */
export function secondsToMillis(seconds: UnixSeconds): UnixMillis {
  return (seconds * 1000) as UnixMillis;
}

/** Convert milliseconds to whole seconds (floored). */
export function millisToSeconds(millis: UnixMillis): UnixSeconds {
  return Math.floor(millis / 1000) as UnixSeconds;
}

/** Convert a `UnixSeconds` value to a `Date`. */
export function secondsToDate(seconds: UnixSeconds): Date {
  return new Date(seconds * 1000);
}

/** Convert a `UnixMillis` value to a `Date`. */
export function millisToDate(millis: UnixMillis): Date {
  return new Date(millis);
}

/** Convert a `Date` to `UnixSeconds`. */
export function dateToSeconds(date: Date): UnixSeconds {
  return Math.floor(date.getTime() / 1000) as UnixSeconds;
}

/** Convert a `Date` to `UnixMillis`. */
export function dateToMillis(date: Date): UnixMillis {
  return date.getTime() as UnixMillis;
}

/** Convert `UnixSeconds` to an ISO-8601 string. */
export function secondsToIso(seconds: UnixSeconds): string {
  return new Date(seconds * 1000).toISOString();
}

/** Convert `UnixMillis` to an ISO-8601 string. */
export function millisToIso(millis: UnixMillis): string {
  return new Date(millis).toISOString();
}

/** Parse an ISO-8601 string into `UnixMillis`. Throws on invalid input. */
export function isoToMillis(iso: string): UnixMillis {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid ISO-8601 timestamp: ${iso}`);
  }
  return ms as UnixMillis;
}

/** Parse an ISO-8601 string into `UnixSeconds`. Throws on invalid input. */
export function isoToSeconds(iso: string): UnixSeconds {
  return millisToSeconds(isoToMillis(iso));
}

export function nowMs(): number {
  return Date.now();
}

export function secondsAgo(n: number): number {
  return nowSeconds() - n;
}

export function daysAgoSeconds(n: number): number {
  return secondsAgo(n * 24 * 60 * 60);
}
