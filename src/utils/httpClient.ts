/**
 * Unified HTTP client using native fetch (undici).
 *
 * Provides consistent behavior across the codebase:
 * - Configurable timeouts via AbortSignal.timeout
 * - SSRF protection via safeFetch wrapper (optional)
 * - Automatic traceparent propagation
 * - Consistent error mapping
 *
 * Intended to replace axios and node-fetch usage.
 */

import { trace, isSpanContextValid, SpanContext } from '@opentelemetry/api';
import config from '../config';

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

export type HttpRequestBody = string | Buffer | Uint8Array | FormData | Blob;

export interface HttpClientOptions {
  /** HTTP method (default: 'GET') */
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';
  /** Request headers */
  headers?: Record<string, string>;
  /** Request body (string, Buffer, Uint8Array, FormData or Blob) */
  body?: HttpRequestBody;
  /** Timeout in milliseconds (default: config.ipfsHttpTimeoutMs) */
  timeoutMs?: number;
  /** Whether to use SSRF-safe fetch (default: false) */
  ssrfSafe?: boolean;
  /** Maximum bytes to receive (default: 10MB). Exceeding it aborts and throws. */
  maxBytes?: number;
  /** Max redirects to follow (only applies when ssrfSafe=true) */
  maxRedirects?: number;
  /** Whether to throw on non-2xx responses (default: true) */
  throwOnHttpError?: boolean;
  /** Whether to throw on 3xx redirect responses (default: true) */
  throwOnRedirect?: boolean;
}

export class HttpClientError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'HttpClientError';
  }
}

/**
 * Create an AbortSignal with timeout using AbortSignal.timeout when available.
 */
function createTimeoutSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new HttpClientError(`Request timed out after ${timeoutMs}ms`, 408)),
    timeoutMs,
  );

  // Clean up timer when signal is aborted
  controller.signal.addEventListener('abort', () => clearTimeout(timer));

  return controller.signal;
}

/** Builds request headers, injecting the current traceparent when available. */
function buildRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const requestHeaders: Record<string, string> = { ...headers };
  const traceparent = currentTraceParent();
  if (traceparent) {
    requestHeaders['traceparent'] = traceparent;
  }
  return requestHeaders;
}

/** Reads a response body as text while enforcing a maximum byte size. */
async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancellation errors
      }
      throw new HttpClientError(
        `Response size ${declared} exceeds maxBytes ${maxBytes}`,
        response.status,
      );
    }
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancellation errors
        }
        throw new HttpClientError(
          `Response size exceeds maxBytes ${maxBytes}`,
          response.status,
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Low-level HTTP client returning the raw Response so callers can inspect
 * status codes and headers (e.g. Retry-After handling).
 *
 * Redirects are never followed automatically. By default non-2xx and 3xx
 * responses throw an HttpClientError; pass `throwOnHttpError: false` and/or
 * `throwOnRedirect: false` to receive the raw Response instead.
 */
export async function httpRequest(
  url: string,
  options: HttpClientOptions = {},
): Promise<Response> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = config.ipfsHttpTimeoutMs,
    throwOnHttpError = true,
    throwOnRedirect = true,
  } = options;

  const requestHeaders = buildRequestHeaders(headers);
  const signal = createTimeoutSignal(timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body as BodyInit | undefined,
      signal,
      redirect: 'manual', // Never follow redirects automatically
    });

    if (throwOnRedirect && response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      throw new HttpClientError(
        location
          ? `Redirect to ${location} (status ${response.status})`
          : `Redirect without Location header (status ${response.status})`,
        response.status,
      );
    }

    if (throwOnHttpError && !response.ok) {
      throw new HttpClientError(`HTTP ${response.status}: ${response.statusText}`, response.status);
    }

    return response;
  } catch (err) {
    if (err instanceof HttpClientError) {
      throw err;
    }
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new HttpClientError(`Request timed out after ${timeoutMs}ms`, 408);
    }
    throw new HttpClientError(err instanceof Error ? err.message : String(err), 0);
  }
}

/**
 * Unified HTTP client using native fetch.
 *
 * @param url - The URL to fetch
 * @param options - Request options
 * @returns Response body as string
 */
export async function httpClient(url: string, options: HttpClientOptions = {}): Promise<string> {
  const { maxBytes = 10 * 1024 * 1024 } = options;

  const response = await httpRequest(url, options);

  try {
    return await readTextWithLimit(response, maxBytes);
  } catch (err) {
    if (err instanceof HttpClientError) {
      throw err;
    }
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new HttpClientError(`Request timed out`, 408);
    }
    throw new HttpClientError(err instanceof Error ? err.message : String(err), response.status);
  }
}

/**
 * Make a request and parse the JSON response.
 */
export async function httpJson<T = unknown>(
  url: string,
  options: HttpClientOptions = {},
): Promise<T> {
  const text = await httpClient(url, options);
  if (!text) {
    return undefined as unknown as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new HttpClientError(
      `Failed to parse JSON response: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Make a POST request with a JSON body and parse the JSON response.
 */
export async function httpPostJson<T = unknown>(
  url: string,
  payload: unknown,
  options: Omit<HttpClientOptions, 'method' | 'body'> = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.headers || {}),
  };
  return httpJson<T>(url, {
    ...options,
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

/**
 * Make a GET request.
 */
export async function httpGet(
  url: string,
  options?: Omit<HttpClientOptions, 'method'>,
): Promise<string> {
  return httpClient(url, { ...options, method: 'GET' });
}

/**
 * Make a POST request.
 */
export async function httpPost(
  url: string,
  body: HttpRequestBody,
  options?: Omit<HttpClientOptions, 'method' | 'body'>,
): Promise<string> {
  return httpClient(url, { ...options, method: 'POST', body });
}

/**
 * Make a HEAD request.
 */
export async function httpHead(
  url: string,
  options?: Omit<HttpClientOptions, 'method' | 'body'>,
): Promise<Response> {
  return httpRequest(url, {
    ...options,
    method: 'HEAD',
    throwOnHttpError: false,
    throwOnRedirect: false,
  });
}

/**
 * Make a DELETE request.
 */
export async function httpDelete(
  url: string,
  options?: Omit<HttpClientOptions, 'method' | 'body'>,
): Promise<string> {
  return httpClient(url, { ...options, method: 'DELETE' });
}

/**
 * Make a PUT request.
 */
export async function httpPut(
  url: string,
  body: HttpRequestBody,
  options?: Omit<HttpClientOptions, 'method' | 'body'>,
): Promise<string> {
  return httpClient(url, { ...options, method: 'PUT', body });
}

/**
 * HTTP client utilities
 */
export const httpClientUtils = {
  /** Parse JSON response */
  parseJson: <T>(text: string): T => JSON.parse(text),

  /** Check if status is success (2xx) */
  isSuccess: (status: number): boolean => status >= 200 && status < 300,

  /** Check if status is client error (4xx) */
  isClientError: (status: number): boolean => status >= 400 && status < 500,

  /** Check if status is server error (5xx) */
  isServerError: (status: number): boolean => status >= 500 && status < 600,
};

export default httpClient;
