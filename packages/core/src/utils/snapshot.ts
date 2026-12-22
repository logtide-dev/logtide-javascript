import { serializeError } from './error-serializer';

/** A metadata field, and a whole entry, are trimmed past these sizes (characters of JSON). */
const MAX_FIELD = 10 * 1024;
const MAX_ENTRY = 100 * 1024;
const CUT = '...[truncated]';

/**
 * A copy of `value`, made when it is captured, that JSON can write: what the
 * application changes afterwards does not reach it. Maps and sets become their
 * contents, functions and binary data are described, cycles are cut.
 */
export function snapshot(value: unknown, above = new Set<object>()): unknown {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value !== 'object') return String(value); // bigint, symbol
  if (above.has(value)) return '[circular]';
  above.add(value);
  try {
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
    if (value instanceof Error) return snapshot(serializeError(value), above);
    if (value instanceof Map) {
      return Object.fromEntries([...value].map(([k, v]) => [String(k), snapshot(v, above)]));
    }
    if (value instanceof Set) return [...value].map((v) => snapshot(v, above));
    if (value instanceof WeakMap || value instanceof WeakSet || value instanceof Promise) {
      return `[${value.constructor.name}]`;
    }
    const json = (value as { toJSON?: unknown }).toJSON;
    if (typeof json === 'function') return snapshot(json.call(value), above);
    if (Array.isArray(value)) return value.map((v) => snapshot(v, above));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      try {
        out[key] = snapshot((value as Record<string, unknown>)[key], above);
      } catch {
        out[key] = '[unreadable]';
      }
    }
    return out;
  } catch {
    return '[unreadable]';
  } finally {
    above.delete(value);
  }
}

const size = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

function clamp(value: unknown, max: number): unknown {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) + CUT : value;
  if (Array.isArray(value)) return value.map((v) => clamp(v, max));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clamp(v, max)]));
  }
  return value;
}

/** Shorten the strings of a value until it fits; failing that, say what was there. */
function shrink(value: unknown): unknown {
  for (let max = MAX_FIELD - 64; max >= 32; max = Math.floor(max / 2)) {
    const smaller = clamp(value, max);
    if (size(smaller) <= MAX_FIELD) return smaller;
  }
  return `[trimmed: ${size(value)} characters]`;
}

function trim(key: string, value: any): unknown {
  // breadcrumbs lose the oldest; an exception keeps being one, without the raw text and the innermost frames
  if (key === 'breadcrumbs' && Array.isArray(value)) {
    const kept = [...value];
    while (kept.length > 0 && size(kept) > MAX_FIELD) kept.splice(0, Math.ceil(kept.length / 10));
    return kept;
  }
  if (key === 'exception' && value && typeof value === 'object') {
    const { raw: _raw, ...exception } = value;
    while (Array.isArray(exception.stacktrace) && exception.stacktrace.length > 1 && size(exception) > MAX_FIELD) {
      exception.stacktrace = exception.stacktrace.slice(0, -Math.ceil(exception.stacktrace.length / 10));
    }
    return size(exception) > MAX_FIELD ? shrink(exception) : exception;
  }
  return shrink(value);
}

/** Trim an entry's metadata (a snapshot, changed in place) and mark it `_truncated`. */
export function fitMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(metadata).filter((key) => key !== 'sdk');
  let truncated = false;
  for (const key of keys) {
    if (size(metadata[key]) <= MAX_FIELD) continue;
    metadata[key] = trim(key, metadata[key]);
    truncated = true;
  }
  if (size(metadata) > MAX_ENTRY) {
    // many large fields together: the largest go first, the exception last
    const order = keys.sort(
      (a, b) => Number(a === 'exception') - Number(b === 'exception') || size(metadata[b]) - size(metadata[a]),
    );
    for (const key of order) {
      if (size(metadata) <= MAX_ENTRY) break;
      metadata[key] = '[trimmed]';
      truncated = true;
    }
  }
  if (truncated) metadata._truncated = true;
  return metadata;
}
