/**
 * Wall-clock time in milliseconds since the epoch, with sub-millisecond
 * precision where the platform has a monotonic high-resolution clock
 * (`performance.timeOrigin + performance.now()`); otherwise `Date.now()`.
 */
export function nowMs(): number {
  try {
    const perf = (globalThis as { performance?: Performance }).performance;
    if (perf && typeof perf.now === 'function' && typeof perf.timeOrigin === 'number') {
      return perf.timeOrigin + perf.now();
    }
  } catch {
    // fall through to Date.now()
  }
  return Date.now();
}

/** Convert epoch milliseconds (possibly fractional) to a decimal nanosecond string. */
export function msToUnixNano(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const whole = Math.floor(safe);
  // A double holds ~0.2 microseconds at epoch magnitude, so round to microseconds
  const nanos = Math.round((safe - whole) * 1e3) * 1000;
  return (BigInt(whole) * 1_000_000n + BigInt(nanos)).toString();
}
