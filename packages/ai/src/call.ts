import { exceptionAttributes, exceptionMessage, getActiveSpanContext, hub, nowMs, type LogtideClient, type Scope } from '@logtide/core';
import type { Span, SpanAttributes, SpanEvent } from '@logtide/types';
import { currentConversation } from './context';
import { clampText, messagesJson, partsJson, type AiMessage, type AiPart } from './content';

export type AiOperation = 'chat' | 'text_completion' | 'generate_content' | 'embeddings' | 'execute_tool';

export interface AiCallInfo {
  /** Default `chat`. Record a tool run by your code with `execute_tool`. */
  operation?: AiOperation;
  /** For example `mistral`, `google`, `cohere`. */
  provider?: string;
  model?: string;
  /** Wins over `withConversation`. */
  conversationId?: string;
  /** For `execute_tool`. */
  toolName?: string;
  /** Record messages, system instructions and error messages. Default false. */
  captureContent?: boolean;
  /** Only recorded with `captureContent`. */
  inputMessages?: AiMessage[];
  /** Only recorded with `captureContent`. */
  systemInstructions?: AiPart[];
  /** Make the call a child of this scope's span (for example `req.logtideScope`). */
  scope?: Scope;
}

export interface AiUsage {
  /** All input tokens, cached ones included. */
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
}

export interface AiResponse {
  model?: string | null;
  id?: string | null;
  finishReasons?: Array<string | null | undefined>;
  /** Only recorded with `captureContent`. */
  outputMessages?: AiMessage[];
}

export interface AiCall {
  recordUsage(usage: AiUsage): void;
  recordResponse(response: AiResponse): void;
  recordError(error: unknown): void;
  /** Finish the span. Later calls on the handle do nothing. */
  end(): void;
}

const USAGE_KEYS: Array<[keyof AiUsage, string]> = [
  ['inputTokens', 'gen_ai.usage.input_tokens'],
  ['outputTokens', 'gen_ai.usage.output_tokens'],
  ['cacheReadInputTokens', 'gen_ai.usage.cache_read.input_tokens'],
  ['cacheCreationInputTokens', 'gen_ai.usage.cache_creation.input_tokens'],
];

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** Telemetry must never break the caller. */
export function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // nothing is logged: the message of a failure here could quote content
  }
}

/** Class name of what was thrown; never text taken from the provider's answer. */
function errorType(error: unknown): string {
  const name = (error as { constructor?: { name?: unknown } } | null | undefined)?.constructor?.name;
  return isText(name) && name !== 'Object' && name !== 'String' ? name : 'Error';
}

export class Call implements AiCall {
  private attributes: SpanAttributes = {};
  private events: SpanEvent[] = [];
  private failed = false;
  private statusMessage?: string;
  private ended = false;

  constructor(
    private client: LogtideClient,
    private span: Span,
    readonly captureContent: boolean,
  ) {}

  recordUsage(usage: AiUsage): void {
    safe(() => {
      for (const [field, key] of USAGE_KEYS) {
        const n = usage[field];
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) this.attributes[key] = n;
      }
    });
  }

  recordResponse(response: AiResponse): void {
    safe(() => {
      if (isText(response.model)) this.attributes['gen_ai.response.model'] = response.model;
      if (isText(response.id)) this.attributes['gen_ai.response.id'] = response.id;
      const reasons = response.finishReasons?.filter(isText);
      if (reasons?.length) this.attributes['gen_ai.response.finish_reasons'] = reasons;
      if (this.captureContent && response.outputMessages?.length) {
        this.attributes['gen_ai.output.messages'] = messagesJson(response.outputMessages);
      }
    });
  }

  recordError(error: unknown): void {
    safe(() => {
      const status = (error as { status?: unknown } | null | undefined)?.status;
      if (typeof status === 'number') this.attributes['http.response.status_code'] = status;
      const content: SpanAttributes = {};
      if (this.captureContent) {
        const full = exceptionAttributes(error);
        content['exception.message'] = clampText(exceptionMessage(error));
        const stack = full['exception.stacktrace'];
        if (typeof stack === 'string') content['exception.stacktrace'] = clampText(stack);
      }
      this.fail(errorType(error), content);
    });
  }

  /** Mark the call failed with a given type; `content` holds what may quote the prompt. */
  fail(type: string, content: SpanAttributes = {}): void {
    if (this.ended || this.failed) return;
    this.failed = true;
    this.attributes['error.type'] = type;
    this.events.push({ name: 'exception', timestamp: nowMs(), attributes: { 'exception.type': type, ...content } });
    const message = content['exception.message'];
    this.statusMessage = typeof message === 'string' ? message : type;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    safe(() =>
      this.client.finishSpan(this.span.spanId, this.failed ? 'error' : 'ok', {
        extraAttributes: this.attributes,
        events: this.events,
        statusMessage: this.statusMessage,
      }),
    );
  }
}

const NOOP: AiCall = {
  recordUsage() {},
  recordResponse() {},
  recordError() {},
  end() {},
};

/** Where the span goes: the given scope, an external (OpenTelemetry) span, or the global scope's span. */
function parentOf(scope: Scope | undefined) {
  const from = (s: Scope) => ({ traceId: s.traceId, parentSpanId: s.spanId, sampled: s.sampled, traceState: s.traceState });
  if (scope?.spanId) return from(scope);
  const active = getActiveSpanContext();
  if (active) {
    return { traceId: active.traceId, parentSpanId: active.spanId, sampled: active.sampled !== false, traceState: active.traceState };
  }
  if (scope) return from(scope);
  const global = hub.getScope();
  // without a span the global scope's trace id would put every call of the process in one trace
  return global.spanId ? from(global) : {};
}

/** A call on an initialised SDK, or undefined. */
export function beginCall(info: AiCallInfo): Call | undefined {
  const client = hub.getClient();
  if (!client) return undefined;

  const operation = info.operation ?? 'chat';
  const subject = operation === 'execute_tool' ? info.toolName : info.model;
  const conversationId = info.conversationId ?? currentConversation();
  const attributes: SpanAttributes = { 'gen_ai.operation.name': operation };
  if (isText(info.provider)) attributes['gen_ai.provider.name'] = info.provider;
  if (isText(info.model)) attributes['gen_ai.request.model'] = info.model;
  if (isText(info.toolName)) attributes['gen_ai.tool.name'] = info.toolName;
  if (isText(conversationId)) attributes['gen_ai.conversation.id'] = conversationId;
  if (info.captureContent === true) {
    safe(() => {
      if (info.systemInstructions?.length) {
        attributes['gen_ai.system_instructions'] = partsJson(info.systemInstructions);
      }
      if (info.inputMessages?.length) attributes['gen_ai.input.messages'] = messagesJson(info.inputMessages);
    });
  }

  const span = client.startSpan({
    name: isText(subject) ? `${operation} ${subject}` : operation,
    kind: 'client',
    attributes,
    ...parentOf(info.scope),
  });
  return new Call(client, span, info.captureContent === true);
}

/**
 * Record a model call made without a wrapped client. Without an initialised SDK
 * the handle does nothing.
 */
export function startAiCall(info: AiCallInfo): AiCall {
  try {
    return beginCall(info) ?? NOOP;
  } catch {
    return NOOP;
  }
}
