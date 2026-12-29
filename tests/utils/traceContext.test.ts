import {
  context,
  propagation,
  trace,
  SpanKind,
  SpanStatusCode,
  type SpanContext,
} from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  injectTraceHeaders,
  encodeTracedMessage,
  extractTraceContext,
  consumeTracedMessage,
} from '../../src/utils/traceContext';

describe('traceContext helpers', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  const tracer = trace.getTracer('traceContext-test');

  afterEach(() => {
    exporter.reset();
  });

  afterAll(async () => {
    await provider.shutdown();
  });

  describe('injectTraceHeaders', () => {
    it('adds traceparent when a span is active', () => {
      tracer.startActiveSpan('producer', (span) => {
        const headers = injectTraceHeaders();
        expect(headers.traceparent).toBeDefined();
        expect(headers.traceparent).toContain(span.spanContext().traceId);
        span.end();
      });
    });

    it('returns the carrier unchanged without an active span', () => {
      const carrier = { existing: 'value' };
      const result = injectTraceHeaders(carrier);
      expect(result).toBe(carrier);
      expect(result).toEqual({ existing: 'value' });
    });
  });

  describe('encodeTracedMessage / consumeTracedMessage', () => {
    it('round-trips payload and links consumer span to producer trace id', async () => {
      let encoded = '';
      let producerTraceId = '';
      tracer.startActiveSpan('producer', (span) => {
        producerTraceId = span.spanContext().traceId;
        encoded = encodeTracedMessage({ hello: 'world' });
        span.end();
      });

      const received = await consumeTracedMessage(encoded, 'consumer', (data) => data);
      expect(received).toEqual({ hello: 'world' });

      const spans = exporter.getFinishedSpans();
      const consumer = spans.find((s) => s.name === 'consumer');
      expect(consumer).toBeDefined();
      expect(consumer?.spanContext().traceId).toBe(producerTraceId);
      expect(consumer?.kind).toBe(SpanKind.CONSUMER);
      expect(consumer?.links?.[0]?.context.traceId).toBe(producerTraceId);
    });

    it('handles legacy messages without trace metadata', async () => {
      const legacy = JSON.stringify({ hello: 'legacy' });
      const received = await consumeTracedMessage(legacy, 'legacy-consumer', (data) => data);
      expect(received).toEqual({ hello: 'legacy' });
      expect(exporter.getFinishedSpans().find((s) => s.name === 'legacy-consumer')).toBeUndefined();
    });

    it('throws on malformed JSON', async () => {
      await expect(
        consumeTracedMessage('{not-json', 'bad-consumer', (data) => data),
      ).rejects.toThrow(SyntaxError);
    });

    it('records errors from the consumer callback', async () => {
      let encoded = '';
      tracer.startActiveSpan('producer', (span) => {
        encoded = encodeTracedMessage({ fail: true });
        span.end();
      });

      await expect(
        consumeTracedMessage(encoded, 'failing-consumer', () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const failing = exporter.getFinishedSpans().find((s) => s.name === 'failing-consumer');
      expect(failing?.status.code).toBe(SpanStatusCode.ERROR);
    });
  });

  describe('extractTraceContext', () => {
    it('returns undefined for an empty carrier', () => {
      expect(extractTraceContext({})).toBeUndefined();
    });

    it('returns undefined for an invalid carrier', () => {
      expect(extractTraceContext({ traceparent: 'invalid' })).toBeUndefined();
    });

    it('extracts a valid span context', () => {
      const traceId = '0af7651916cd43dd8448eb211c80319c';
      const spanId = 'b7ad6b7169203331';
      const carrier = { traceparent: `00-${traceId}-${spanId}-01` };
      const extracted: SpanContext | undefined = extractTraceContext(carrier);
      expect(extracted?.traceId).toBe(traceId);
      expect(extracted?.spanId).toBe(spanId);
    });
  });
});
