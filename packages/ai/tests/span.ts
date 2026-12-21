import { hub } from '@logtide/core';

/** A parent span on its own scope, as a server integration would make one. */
export function startSpan(name: string) {
  const client = hub.getClient()!;
  const scope = client.createScope();
  const span = client.startSpan({ name, traceId: scope.traceId });
  scope.spanId = span.spanId;
  return { scope, span, end: () => client.finishSpan(span.spanId) };
}
