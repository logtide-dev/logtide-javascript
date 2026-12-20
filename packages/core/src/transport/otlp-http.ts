import type { InternalLogEntry, Span, SpanAttributes, SpanKind, Transport } from '@logtide/types';
import type { DSN } from '@logtide/types';
import { SDK_VERSION } from '../version';
import { msToUnixNano } from '../utils/clock';
import { withoutTracing } from '../active-span';

type OtlpValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: OtlpValue[] } };

interface OtlpKeyValue {
  key: string;
  value: OtlpValue;
}

const KIND_CODES: Record<SpanKind, number> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
};

function serializeValue(value: unknown): OtlpValue | undefined {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) return { intValue: String(value) };
    // JSON cannot carry NaN or Infinity as numbers
    if (!Number.isFinite(value)) return { stringValue: String(value) };
    return { doubleValue: value };
  }
  if (Array.isArray(value)) {
    const values = value.map(serializeValue).filter((v): v is OtlpValue => v !== undefined);
    return { arrayValue: { values } };
  }
  return undefined;
}

function serializeAttrs(attrs: SpanAttributes | undefined): OtlpKeyValue[] {
  const out: OtlpKeyValue[] = [];
  if (!attrs) return out;
  for (const [key, raw] of Object.entries(attrs)) {
    const value = serializeValue(raw);
    if (value) out.push({ key, value });
  }
  return out;
}

/**
 * Convert internal spans to OTLP JSON trace format.
 * Follows the OpenTelemetry Protocol (OTLP/HTTP) JSON specification.
 */
export function toOtlpTracePayload(
  spans: Span[],
  serviceName: string,
  options?: { environment?: string; release?: string; hostname?: string },
) {
  const resourceAttributes: OtlpKeyValue[] = [
    { key: 'service.name', value: { stringValue: serviceName } },
  ];

  if (options?.environment) {
    resourceAttributes.push({
      key: 'deployment.environment',
      value: { stringValue: options.environment },
    });
  }

  if (options?.release) {
    resourceAttributes.push({
      key: 'service.version',
      value: { stringValue: options.release },
    });
  }

  if (options?.hostname) {
    resourceAttributes.push({ key: 'host.name', value: { stringValue: options.hostname } });
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: resourceAttributes,
        },
        scopeSpans: [
          {
            scope: { name: '@logtide/core', version: SDK_VERSION },
            spans: spans.map((s) => {
              const end = Math.max(s.endTime ?? s.startTime, s.startTime);
              const status: { code: number; message?: string } = {
                code: s.status === 'error' ? 2 : s.status === 'ok' ? 1 : 0,
              };
              if (s.statusMessage && s.status === 'error') status.message = s.statusMessage;
              return {
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                ...(s.traceState ? { traceState: s.traceState } : {}),
                name: s.name,
                kind: KIND_CODES[s.kind ?? 'internal'] ?? 1,
                startTimeUnixNano: msToUnixNano(s.startTime),
                endTimeUnixNano: msToUnixNano(end),
                attributes: serializeAttrs(s.attributes),
                status,
                events: (s.events ?? []).map((e) => ({
                  name: e.name,
                  timeUnixNano: msToUnixNano(e.timestamp),
                  attributes: serializeAttrs(e.attributes),
                })),
                ...(s.links && s.links.length > 0
                  ? {
                      links: s.links.map((l) => ({
                        traceId: l.traceId,
                        spanId: l.spanId,
                        attributes: serializeAttrs(l.attributes),
                      })),
                    }
                  : {}),
              };
            }),
          },
        ],
      },
    ],
  };
}

/** OTLP/HTTP transport that sends traces to /v1/otlp/traces. */
export class OtlpHttpTransport implements Transport {
  private dsn: DSN;
  private serviceName: string;
  private environment?: string;
  private release?: string;
  private hostname?: string;

  constructor(
    dsn: DSN,
    serviceName: string,
    options?: { environment?: string; release?: string; hostname?: string },
  ) {
    this.dsn = dsn;
    this.serviceName = serviceName;
    this.environment = options?.environment;
    this.release = options?.release;
    this.hostname = options?.hostname;
  }

  async sendLogs(_logs: InternalLogEntry[]): Promise<void> {
    // OTLP transport only handles spans; logs go via LogtideHttpTransport.
  }

  async sendSpans(spans: Span[]): Promise<void> {
    // Spans of an unsampled trace only exist to propagate ids; never export them.
    const exportable = spans.filter((s) => s.sampled !== false);
    if (exportable.length === 0) return;

    const payload = toOtlpTracePayload(exportable, this.serviceName, {
      environment: this.environment,
      release: this.release,
      hostname: this.hostname,
    });

    const response = await withoutTracing(() =>
      fetch(`${this.dsn.apiUrl}/v1/otlp/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.dsn.apiKey,
        },
        body: JSON.stringify(payload),
      }),
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OTLP trace export failed: HTTP ${response.status}: ${text}`);
    }
  }

  async flush(): Promise<void> {
    // No-op: batching is handled by BatchTransport wrapper.
  }
}
