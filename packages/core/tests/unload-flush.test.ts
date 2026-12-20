import { describe, it, expect, vi, afterEach } from 'vitest';
import { LogtideClient } from '../src/client';

describe('default transport flushSpansOnUnload', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('exports pending spans with keepalive and leaves the logs alone', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    let captured: { flushSpansOnUnload?: () => void } | undefined;
    const client = new LogtideClient({
      dsn: 'https://lp_k@api.logtide.dev',
      service: 's',
      flushInterval: 60_000,
      transportWrapper: (inner) => { captured = inner as never; return inner; },
    });
    const span = client.startSpan({ name: 'work' });
    client.finishSpan(span.spanId, 'ok');
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    captured!.flushSpansOnUnload!();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.logtide.dev/v1/otlp/traces');
    expect(init.keepalive).toBe(true);

    captured!.flushSpansOnUnload!(); // nothing left
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await client.close();
  });
});
