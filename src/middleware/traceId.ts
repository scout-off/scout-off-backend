/**
 * Attaches the current OpenTelemetry trace-id as an `X-Trace-Id` response
 * header so clients can correlate requests with distributed traces (#344).
 *
 * Also propagates the active trace context downstream: outgoing HTTP calls
 * made through src/utils/httpClient.ts — to Pinata/IPFS
 * (src/services/ipfs.ts), webhooks (src/services/webhooks.ts) and Soroban
 * RPC (src/services/stellar.ts) — get a standard W3C `traceparent` header,
 * so those calls appear as child spans of the originating request in any
 * trace backend.
 *
 * When tracing is disabled (no OTLP endpoint / Noop exporter) the
 * active span is an invalid span whose trace-id is all-zeros; in that case
 * both the response header and the outgoing traceparent header are omitted
 * to avoid noise.
 */

import { Request, Response, NextFunction } from 'express';
import { trace, isSpanContextValid, SpanContext } from '@opentelemetry/api';

const TRACEPARENT_VERSION = '00';

/** Formats a span context as a W3C Trace Context `traceparent` header value. */
function formatTraceParent(ctx: SpanContext): string {
  const flags = ctx.traceFlags.toString(16).padStart(2, '0');
  return `${TRACEPARENT_VERSION}-${ctx.traceId}-${ctx.spanId}-${flags}`;
}

/** Returns the current request's traceparent, or null when tracing is disabled/inactive. */
function currentTraceParent(): string | null {
  const span = trace.getActiveSpan();
  if (!span) return null;
  const ctx = span.spanContext();
  if (!isSpanContextValid(ctx)) return null;
  return formatTraceParent(ctx);
}

export function traceId(req: Request, res: Response, next: NextFunction): void {
  const span = trace.getActiveSpan();
  if (span) {
    const ctx = span.spanContext();
    if (isSpanContextValid(ctx)) {
      res.setHeader('X-Trace-Id', ctx.traceId);
    }
  }
  next();
}

/**
 * Returns the `traceparent` header value for the active span, or null when
 * tracing is disabled/inactive. Used by src/utils/httpClient.ts to inject
 * W3C trace context into every outgoing fetch request.
 */
export function getTraceParentHeader(): string | null {
  return currentTraceParent();
}

/**
 * Injects `traceparent` into a fetch-compatible header set when a valid span
 * is active. Accepts a `Headers` instance or a plain record of headers and
 * returns the (possibly mutated) header collection.
 */
export function propagateTraceParent<T extends Headers | Record<string, string>>(
  headers: T,
): T {
  const traceparent = currentTraceParent();
  if (!traceparent) return headers;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.set('traceparent', traceparent);
  } else {
    (headers as Record<string, string>)['traceparent'] = traceparent;
  }
  return headers;
}
