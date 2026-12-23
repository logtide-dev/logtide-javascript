import type { Span, SpanAttributes, SpanKind, SpanLink, SpanStatus } from '@logtide/types';
import type { FinishSpanOptions } from './span-manager';
import { hub } from './hub';
import type { Scope } from './scope';
import { generateSpanId, generateTraceId } from './utils/trace-id';
import { nowMs } from './utils/clock';

/**
 * Start a child span under the given scope.
 * If no client is registered, returns a span that is never exported (it still
 * has a valid id, so it can be propagated).
 */
export function startChildSpan(
  name: string,
  scope: Scope,
  attributes?: SpanAttributes,
  options?: { kind?: SpanKind; links?: SpanLink[] },
): Span {
  const client = hub.getClient();
  if (!client) {
    return {
      traceId: scope.traceId || generateTraceId(),
      spanId: generateSpanId(),
      parentSpanId: scope.spanId,
      name,
      status: 'unset',
      startTime: nowMs(),
      attributes: attributes ?? {},
      sampled: false,
    };
  }
  return client.startChildSpan(name, scope, attributes, options);
}

/**
 * Finish a child span by ID via the hub client.
 */
export function finishChildSpan(
  spanId: string,
  status: SpanStatus = 'ok',
  options?: FinishSpanOptions,
): void {
  hub.getClient()?.finishChildSpan(spanId, status, options);
}

/**
 * Run `fn` inside a child span of `scope` via the hub client: the span is the
 * scope's active span while it runs, errors are recorded on it, and the
 * previous active span is restored afterwards. Without a client, `fn` just runs.
 */
export function withSpan<T>(
  name: string,
  scope: Scope,
  fn: (span: Span) => T,
  options?: { attributes?: SpanAttributes; kind?: SpanKind; links?: SpanLink[] },
): T {
  const client = hub.getClient();
  if (!client) return fn(startChildSpan(name, scope, options?.attributes, options));
  return client.withSpan(name, scope, fn, options);
}
