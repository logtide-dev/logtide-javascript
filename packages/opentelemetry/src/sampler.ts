import type { Context, Link, SpanKind, Attributes } from '@opentelemetry/api';
import { TraceState } from '@opentelemetry/core';
import {
  ParentBasedSampler,
  SamplingDecision,
  type Sampler,
  type SamplingResult,
} from '@opentelemetry/sdk-trace-base';
import { rateTraceState, shouldSampleTrace } from '@logtide/core';

/**
 * Root sampler: keeps a trace when the last 14 hex digits of its trace id, read
 * as an integer, are >= ceil((1 - rate) * 2^56). Every service applying the
 * same rule reaches the same verdict, so a kept trace is complete. When
 * 0 < rate < 1 the kept root carries `tracestate: ot=th:<threshold>` so LogTide
 * can scale counts back up.
 */
export class TraceIdThresholdSampler implements Sampler {
  private readonly traceState?: string;

  constructor(private readonly rate: number) {
    this.traceState = rateTraceState(rate);
  }

  shouldSample(
    _context: Context,
    traceId: string,
    _spanName?: string,
    _spanKind?: SpanKind,
    _attributes?: Attributes,
    _links?: Link[],
  ): SamplingResult {
    if (!shouldSampleTrace(traceId, this.rate)) {
      return { decision: SamplingDecision.NOT_RECORD };
    }
    return {
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      ...(this.traceState ? { traceState: new TraceState(this.traceState) } : {}),
    };
  }

  toString(): string {
    return `TraceIdThresholdSampler{rate=${this.rate}}`;
  }
}

/**
 * Parent based sampler: a root is decided by trace id (see
 * `TraceIdThresholdSampler`); every other span follows its parent, so the
 * sample rate is applied once per trace and a remote parent's flag is honoured.
 */
export function createSampler(rate: number): Sampler {
  return new ParentBasedSampler({ root: new TraceIdThresholdSampler(rate) });
}
