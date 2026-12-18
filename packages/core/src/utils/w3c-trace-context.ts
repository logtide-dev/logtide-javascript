/**
 * W3C Trace Context (traceparent) parsing and injection.
 * Format: {version}-{traceId}-{parentSpanId}-{traceFlags}
 * Example: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
 */

export interface TraceContext {
  version: string;
  traceId: string;
  parentSpanId: string;
  sampled: boolean;
}

const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;
const ZEROS_32 = '0'.repeat(32);
const ZEROS_16 = '0'.repeat(16);

/** Parse a `traceparent` header. Returns null for malformed values and all-zero ids. */
export function parseTraceparent(header: string): TraceContext | null {
  const match = header.trim().match(TRACEPARENT_REGEX);
  if (!match) return null;
  // version ff is invalid; version 00 must not carry extra fields
  if (match[1] === 'ff') return null;
  if (match[1] === '00' && header.trim().length !== 55) return null;
  if (match[2] === ZEROS_32 || match[3] === ZEROS_16) return null;

  return {
    version: match[1],
    traceId: match[2],
    parentSpanId: match[3],
    sampled: (parseInt(match[4], 16) & 0x01) === 1,
  };
}

export function createTraceparent(traceId: string, spanId: string, sampled: boolean): string {
  const flags = sampled ? '01' : '00';
  return `00-${traceId}-${spanId}-${flags}`;
}
