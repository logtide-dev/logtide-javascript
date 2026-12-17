import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { resolveDSN } from '@logtide/core';
import { enableLogCorrelation } from './active-span';
import { createSampler } from './sampler';

export { TraceIdThresholdSampler, createSampler } from './sampler';
export { activeSpanContext, enableLogCorrelation } from './active-span';

type Instrumentations = Parameters<typeof registerInstrumentations>[0]['instrumentations'];

export interface ConfigureTracingOptions {
  /** DSN string: https://lp_APIKEY@api.logtide.dev */
  dsn?: string;
  /** API base URL (alternative to `dsn`). */
  apiUrl?: string;
  /** API key (alternative to `dsn`). */
  apiKey?: string;
  /** `service.name` of the resource. */
  service: string;
  /** `deployment.environment` of the resource. */
  environment?: string;
  /** `service.version` of the resource. */
  release?: string;
  /** Fraction of traces to keep, 0 to 1 (default 1). Applied once per trace, at the root. */
  tracesSampleRate?: number;
  /**
   * OpenTelemetry instrumentations to enable, for example
   * `[new HttpInstrumentation(), new ExpressInstrumentation()]`. Create them
   * before the instrumented modules are imported.
   */
  instrumentations?: Instrumentations;
  /** Register the provider, context manager and W3C propagator globally (default true). */
  setGlobal?: boolean;
  /** Extra span processors, for example a console exporter while debugging. */
  spanProcessors?: SpanProcessor[];
  /** Extra resource attributes. */
  resourceAttributes?: Record<string, string>;
}

/**
 * Set up the OpenTelemetry Node SDK to export traces to LogTide.
 *
 * Builds a `NodeTracerProvider` with the LogTide resource identity, a parent
 * based sampler (roots are decided by trace id, with the `ot=th` tracestate on
 * kept roots when `tracesSampleRate` is below 1), and a batching OTLP/HTTP
 * exporter posting to `{api}/v1/otlp/traces` with the `X-API-Key` header. It
 * registers the provider, the async context manager and the W3C trace context
 * propagator globally, enables the given instrumentations, and makes LogTide
 * logs captured inside a span carry its trace id and span id.
 *
 * Returns the provider; call `provider.shutdown()` on exit to flush spans.
 */
export function configureTracing(options: ConfigureTracingOptions): NodeTracerProvider {
  if (!options.service) throw new Error('configureTracing: `service` is required');
  const rate = options.tracesSampleRate ?? 1;
  if (!(rate >= 0 && rate <= 1)) {
    throw new Error('configureTracing: `tracesSampleRate` must be between 0 and 1');
  }

  const dsn = resolveDSN({ dsn: options.dsn, apiUrl: options.apiUrl, apiKey: options.apiKey });

  const attributes: Record<string, string> = {
    ...options.resourceAttributes,
    'service.name': options.service,
  };
  if (options.environment) attributes['deployment.environment'] = options.environment;
  if (options.release) attributes['service.version'] = options.release;

  const exporter = new OTLPTraceExporter({
    url: `${dsn.apiUrl.replace(/\/+$/, '')}/v1/otlp/traces`,
    headers: { 'X-API-Key': dsn.apiKey },
  });

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes(attributes),
    sampler: createSampler(rate),
    spanProcessors: [new BatchSpanProcessor(exporter), ...(options.spanProcessors ?? [])],
  });

  if (options.setGlobal !== false) {
    provider.register({ propagator: new W3CTraceContextPropagator() });
  }

  if (options.instrumentations && options.instrumentations.length > 0) {
    registerInstrumentations({
      instrumentations: options.instrumentations,
      tracerProvider: provider,
    });
  }

  const disableCorrelation = enableLogCorrelation();
  const shutdown = provider.shutdown.bind(provider);
  provider.shutdown = async () => {
    disableCorrelation();
    await shutdown();
  };

  return provider;
}
