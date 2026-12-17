const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;

type Headers = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Trace id of an incoming request: the one in a valid W3C `traceparent`
 * header, otherwise the legacy `X-Trace-ID` header. All-zero ids and malformed
 * values are ignored.
 */
export function resolveInboundTraceId(headers: Headers): string | undefined {
  const traceparent = first(headers['traceparent'])?.trim();
  if (traceparent) {
    const match = traceparent.match(TRACEPARENT);
    if (
      match &&
      match[1] !== 'ff' &&
      !(match[1] === '00' && traceparent.length !== 55) &&
      !/^0+$/.test(match[2]) &&
      !/^0+$/.test(match[3])
    ) {
      return match[2];
    }
  }
  return first(headers['x-trace-id']);
}
