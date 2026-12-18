/**
 * Name for a client span of an outgoing HTTP request: the method and the host,
 * for example `GET api.example.com`. The path and query are left out because
 * they carry ids and tokens, which would give every request its own operation;
 * they stay available as attributes.
 */
export function httpClientSpanName(method: string, url: string, fallbackHost?: string): string {
  let host: string | undefined;
  try {
    host = new URL(url, fallbackHost ? `http://${fallbackHost}` : undefined).host || undefined;
  } catch {
    host = undefined;
  }
  host ??= fallbackHost;
  return host ? `${method.toUpperCase()} ${host}` : method.toUpperCase();
}
