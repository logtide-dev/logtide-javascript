/**
 * Trace-id based sampling. The decision is a pure function of the trace id and
 * the rate, so every service that applies the same rule reaches the same verdict
 * and a sampled trace is complete.
 *
 *   T = ceil((1 - rate) * 2^56)
 *   R = the last 14 hex digits of the trace id, as an integer
 *   keep when R >= T
 */

const TWO_POW_56 = 2 ** 56;

/** Sampling threshold T for a rate (rate >= 1 gives 0, rate <= 0 gives 2^56). */
export function samplingThreshold(rate: number): bigint {
  if (!(rate > 0)) return BigInt(TWO_POW_56);
  if (rate >= 1) return 0n;
  return BigInt(Math.ceil((1 - rate) * TWO_POW_56));
}

/** Decide whether a root trace is kept. */
export function shouldSampleTrace(traceId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (!(rate > 0)) return false;
  const tail = traceId.slice(-14);
  if (!/^[0-9a-fA-F]{14}$/.test(tail)) return false;
  return BigInt(`0x${tail}`) >= samplingThreshold(rate);
}

/**
 * `tracestate` value announcing the threshold, so the backend can scale counts.
 * Only for 0 < rate < 1; kept-everything and kept-nothing carry no threshold.
 */
export function rateTraceState(rate: number): string | undefined {
  if (!(rate > 0) || rate >= 1) return undefined;
  const hex = samplingThreshold(rate).toString(16).padStart(14, '0').replace(/0+$/, '');
  return `ot=th:${hex === '' ? '0' : hex}`;
}
