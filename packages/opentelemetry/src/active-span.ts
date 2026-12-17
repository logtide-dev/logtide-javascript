import { trace, SpanStatusCode } from '@opentelemetry/api';
import { registerActiveSpanProvider, type ActiveSpanContext } from '@logtide/core';

/** The active OpenTelemetry span as the context LogTide logs and middleware read. */
export function activeSpanContext(): ActiveSpanContext | undefined {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const ctx = span.spanContext();
  if (!trace.isSpanContextValid(ctx)) return undefined;

  const traceState = ctx.traceState?.serialize();
  return {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    sampled: (ctx.traceFlags & 1) === 1,
    ...(traceState ? { traceState } : {}),
    setAttributes: (attributes) => {
      if (span.isRecording()) span.setAttributes(attributes);
    },
    updateName: (name) => {
      if (span.isRecording()) span.updateName(name);
    },
    recordException: (error) => {
      if (span.isRecording()) span.recordException(error as Error);
    },
    setStatus: (status, message) => {
      if (span.isRecording() && status === 'error') {
        span.setStatus({ code: SpanStatusCode.ERROR, message });
      }
    },
  };
}

/**
 * Make LogTide logs captured inside an OpenTelemetry span carry its trace id
 * and span id, and let the framework middleware use that span instead of
 * starting a second server span. Returns a function that removes it again.
 */
export function enableLogCorrelation(): () => void {
  registerActiveSpanProvider(activeSpanContext);
  return () => registerActiveSpanProvider(null);
}
