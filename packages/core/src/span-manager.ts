import type {
  Span,
  SpanAttributes,
  SpanEvent,
  SpanKind,
  SpanLink,
  SpanStatus,
} from '@logtide/types';
import { generateSpanId, generateTraceId } from './utils/trace-id';
import { nowMs } from './utils/clock';
import { exceptionAttributes, exceptionMessage } from './utils/exception';

export interface StartSpanOptions {
  name: string;
  traceId?: string;
  parentSpanId?: string;
  attributes?: SpanAttributes;
  /** Defaults to `internal`. */
  kind?: SpanKind;
  links?: SpanLink[];
  /** W3C tracestate to carry on the span. Inherited from the parent when absent. */
  traceState?: string;
  /**
   * Sampling verdict of the trace. Absent: inherited from the parent span, and
   * decided by `tracesSampleRate` (by trace id) at a root.
   */
  sampled?: boolean;
}

export interface FinishSpanOptions {
  extraAttributes?: SpanAttributes;
  events?: SpanEvent[];
  /** When the work really ended, in milliseconds since the epoch. Default: now. */
  endTime?: number;
  /** Rename the span, for example once the route template is known. */
  name?: string;
  /** Reason shown with an `error` status. */
  statusMessage?: string;
  /** A thrown value: adds an `exception` event and marks the span as errored. */
  exception?: unknown;
}

/** Upper bound on spans that were started and never finished. */
const MAX_OPEN_SPANS = 10_000;

export class SpanManager {
  private activeSpans = new Map<string, Span>();

  startSpan(options: StartSpanOptions): Span {
    const span: Span = {
      traceId: options.traceId ?? generateTraceId(),
      spanId: generateSpanId(),
      parentSpanId: options.parentSpanId,
      name: options.name,
      status: 'unset',
      startTime: nowMs(),
      attributes: options.attributes ?? {},
    };
    if (options.kind) span.kind = options.kind;
    if (options.links && options.links.length > 0) span.links = [...options.links];
    if (options.traceState) span.traceState = options.traceState;
    if (options.sampled === false) span.sampled = false;

    if (this.activeSpans.size >= MAX_OPEN_SPANS) {
      // Drop the oldest span that never finished instead of growing forever.
      const oldest = this.activeSpans.keys().next();
      if (!oldest.done) this.activeSpans.delete(oldest.value);
    }
    this.activeSpans.set(span.spanId, span);
    return span;
  }

  finishSpan(
    spanId: string,
    status: SpanStatus = 'ok',
    options?: FinishSpanOptions,
  ): Span | undefined {
    const span = this.activeSpans.get(spanId);
    if (!span) return undefined;

    span.endTime = options?.endTime ?? nowMs();
    span.status = status;

    if (options) {
      if (options.name) span.name = options.name;
      if (options.extraAttributes) {
        Object.assign(span.attributes, options.extraAttributes);
      }
      if (options.events && options.events.length > 0) {
        span.events = (span.events ?? []).concat(options.events);
      }
      if (options.exception !== undefined) {
        this.addException(span, options.exception);
        span.status = 'error';
        span.statusMessage = options.statusMessage ?? exceptionMessage(options.exception);
      } else if (options.statusMessage) {
        span.statusMessage = options.statusMessage;
      }
    }

    this.activeSpans.delete(spanId);
    return span;
  }

  setAttributes(spanId: string, attributes: SpanAttributes): void {
    const span = this.activeSpans.get(spanId);
    if (span) Object.assign(span.attributes, attributes);
  }

  addEvent(spanId: string, name: string, attributes?: SpanAttributes, timestamp?: number): void {
    const span = this.activeSpans.get(spanId);
    if (!span) return;
    const event: SpanEvent = { name, timestamp: timestamp ?? nowMs() };
    if (attributes) event.attributes = attributes;
    (span.events ??= []).push(event);
  }

  recordException(spanId: string, error: unknown, attributes?: SpanAttributes): void {
    const span = this.activeSpans.get(spanId);
    if (span) this.addException(span, error, attributes);
  }

  private addException(span: Span, error: unknown, attributes?: SpanAttributes): void {
    (span.events ??= []).push({
      name: 'exception',
      timestamp: nowMs(),
      attributes: { ...exceptionAttributes(error), ...attributes },
    });
  }

  getSpan(spanId: string): Span | undefined {
    return this.activeSpans.get(spanId);
  }

  getActiveSpans(): Span[] {
    return Array.from(this.activeSpans.values());
  }
}
