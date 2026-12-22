// Re-export all types
export type {
  LogLevel,
  LogEntry,
  InternalLogEntry,
  Span,
  SpanStatus,
  SpanAttributes,
  SpanEvent,
  SpanKind,
  SpanLink,
  SpanAttributeValue,
  Breadcrumb,
  BreadcrumbType,
  Transport,
  Integration,
  Client,
  ClientOptions,
  DSN,
} from '@logtide/types';

// Core classes
export { LogtideClient } from './client';
export { hub } from './hub';
export { Scope, type ScopeUser } from './scope';
export { SpanManager, type StartSpanOptions, type FinishSpanOptions } from './span-manager';
export { BreadcrumbBuffer } from './breadcrumb-buffer';
export { startChildSpan, finishChildSpan, withSpan } from './child-span';
export {
  registerActiveSpanProvider,
  registerTracingSuppressor,
  withoutTracing,
  getActiveSpanContext,
  type ActiveSpanContext,
  type ActiveSpanProvider,
} from './active-span';

// HTTP server integration helpers
export {
  startServerSpan,
  extractInboundContext,
  traceHeadersFor,
  breadcrumbsToEvents,
  joinRoutePath,
  maskIdSegments,
  getServerSpan,
  isIgnoredPath,
  ServerSpan,
  type ServerSpanInit,
  type ServerSpanFinish,
  type ServerSpanOptions,
  type IncomingRequestInfo,
  type InboundContext,
  type HeaderSource,
} from './server-span';

export { httpClientSpanName } from './http-client';

// DSN
export { parseDSN, resolveDSN } from './dsn';

// Transports
export { LogtideHttpTransport } from './transport/logtide-http';
export { OtlpHttpTransport, toOtlpTracePayload } from './transport/otlp-http';
export { BatchTransport, type BatchTransportOptions, type BatchStats } from './transport/batch';
export type { LogtideMetrics } from './metrics';

// Utils
export { serializeError, type StructuredException, type StructuredStackFrame } from './utils/error-serializer';
export { generateTraceId, generateSpanId } from './utils/trace-id';
export { isBotUserAgent } from './utils/bots';
export { nowMs } from './utils/clock';
export { detectHostname } from './utils/hostname';
export {
  captureBody,
  captureBodySize,
  captureRequestBody,
  captureResponseBody,
  isCapturableContentType,
  DEFAULT_MAX_BODY_LENGTH,
  DEFAULT_BODY_PREVIEW_LENGTH,
  type BodyCaptureOptions,
  type RequestBodyInput,
  type ResponseBodyInput,
} from './utils/body';
export { shouldSampleTrace, samplingThreshold, rateTraceState } from './utils/sampling';
export { exceptionAttributes, exceptionMessage } from './utils/exception';
export { CircuitBreaker } from './utils/circuit-breaker';
export { parseTraceparent, createTraceparent, type TraceContext } from './utils/w3c-trace-context';

// Integrations
export { ConsoleIntegration } from './integrations/console';
export { GlobalErrorIntegration } from './integrations/global-error';
