import { describe, it, expect } from 'vitest';
import { samplingThreshold, shouldSampleTrace, rateTraceState } from '../src/utils/sampling';
import { parseTraceparent, createTraceparent } from '../src/utils/w3c-trace-context';

const tid = (tail: string) => 'a'.repeat(32 - tail.length) + tail;

describe('sampling by trace id', () => {
  it('computes T = ceil((1 - rate) * 2^56)', () => {
    expect(samplingThreshold(0.5)).toBe(2n ** 55n);
    expect(samplingThreshold(0.25)).toBe(3n * 2n ** 54n);
    expect(samplingThreshold(1)).toBe(0n);
    expect(samplingThreshold(0)).toBe(2n ** 56n);
  });

  it('keeps when the last 14 hex digits are >= T', () => {
    expect(shouldSampleTrace(tid('80000000000000'), 0.5)).toBe(true);
    expect(shouldSampleTrace(tid('7fffffffffffff'), 0.5)).toBe(false);
    expect(shouldSampleTrace(tid('ffffffffffffff'), 0.01)).toBe(true);
    expect(shouldSampleTrace(tid('00000000000000'), 0.99)).toBe(false);
  });

  it('only looks at the last 14 digits', () => {
    expect(shouldSampleTrace('0'.repeat(18) + '80000000000000', 0.5)).toBe(true);
    expect(shouldSampleTrace('f'.repeat(18) + '7fffffffffffff', 0.5)).toBe(false);
  });

  it('rate >= 1 keeps everything and rate <= 0 nothing', () => {
    expect(shouldSampleTrace(tid('00000000000000'), 1)).toBe(true);
    expect(shouldSampleTrace(tid('00000000000000'), 2)).toBe(true);
    expect(shouldSampleTrace(tid('ffffffffffffff'), 0)).toBe(false);
    expect(shouldSampleTrace(tid('ffffffffffffff'), -1)).toBe(false);
  });

  it('is deterministic for a trace id', () => {
    const id = 'f'.repeat(32);
    expect(shouldSampleTrace(id, 0.3)).toBe(shouldSampleTrace(id, 0.3));
  });

  it('keeps roughly `rate` of random traces', () => {
    let kept = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) {
      const id = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
      if (shouldSampleTrace(id, 0.25)) kept++;
    }
    expect(kept / n).toBeGreaterThan(0.2);
    expect(kept / n).toBeLessThan(0.3);
  });

  it('builds the ot=th tracestate only for 0 < rate < 1, trailing zeros removed', () => {
    expect(rateTraceState(0.5)).toBe('ot=th:8');
    expect(rateTraceState(0.25)).toBe('ot=th:c');
    expect(rateTraceState(1)).toBeUndefined();
    expect(rateTraceState(0)).toBeUndefined();
    expect(rateTraceState(0.1)).toMatch(/^ot=th:e6666666666668$/);
  });
});

describe('traceparent', () => {
  it('rejects all-zero trace and span ids', () => {
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${'b'.repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent(`00-${'a'.repeat(32)}-${'0'.repeat(16)}-01`)).toBeNull();
  });

  it('rejects version ff and uppercase', () => {
    expect(parseTraceparent(`ff-${'a'.repeat(32)}-${'b'.repeat(16)}-01`)).toBeNull();
  });

  it('reads the sampled flag', () => {
    expect(parseTraceparent(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`)?.sampled).toBe(false);
    expect(parseTraceparent(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`)?.sampled).toBe(true);
  });

  it('writes the flag from the sampled argument', () => {
    expect(createTraceparent('a'.repeat(32), 'b'.repeat(16), false)).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`);
  });
});
