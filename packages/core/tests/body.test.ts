import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import {
  captureBody,
  captureBodySize,
  captureRequestBody,
  captureResponseBody,
  isCapturableContentType,
} from '../src/utils/body';

describe('captureBody', () => {
  it('keeps a body at or under the limit untouched', () => {
    expect(captureBody('{"a":1}')).toBe('{"a":1}');
    const exact = 'x'.repeat(4096);
    expect(captureBody(exact)).toBe(exact);
  });

  it('replaces an oversized body by a valid JSON marker with size and preview', () => {
    const body = JSON.stringify({ data: 'y'.repeat(10_000) });
    const out = captureBody(body)!;
    const parsed = JSON.parse(out);
    expect(parsed._truncated).toBe(true);
    expect(parsed._size).toBe(body.length);
    expect(parsed._preview).toBe(body.slice(0, 512));
  });

  it('honours maxBodyLength and bodyPreviewLength', () => {
    const parsed = JSON.parse(captureBody('abcdefghij', { maxBodyLength: 5, bodyPreviewLength: 3 })!);
    expect(parsed).toEqual({ _truncated: true, _size: 10, _preview: 'abc' });
  });

  it('leaves the preview out at 0', () => {
    const parsed = JSON.parse(captureBody('abcdefghij', { maxBodyLength: 5, bodyPreviewLength: 0 })!);
    expect(parsed).toEqual({ _truncated: true, _size: 10 });
  });

  it('never previews more than the limit', () => {
    const parsed = JSON.parse(captureBody('abcdefghij', { maxBodyLength: 4, bodyPreviewLength: 100 })!);
    expect(parsed._preview).toBe('abcd');
  });

  it('escapes quotes and control characters in the preview', () => {
    const out = captureBody('"\n\\' + 'z'.repeat(20), { maxBodyLength: 5, bodyPreviewLength: 4 })!;
    expect(JSON.parse(out)._preview).toBe('"\n\\z');
  });

  it('does not cut a surrogate pair in half', () => {
    const out = captureBody('ab😀cdef', { maxBodyLength: 4, bodyPreviewLength: 3 })!;
    expect(JSON.parse(out)._preview).toBe('ab');
  });

  it('decodes bytes, counting characters', () => {
    expect(captureBody(Buffer.from('héllo'))).toBe('héllo');
    const parsed = JSON.parse(captureBody(Buffer.from('é'.repeat(20)), { maxBodyLength: 10, bodyPreviewLength: 2 })!);
    expect(parsed).toEqual({ _truncated: true, _size: 20, _preview: 'éé' });
  });

  it('does not decode a huge buffer whole', () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 'a');
    const parsed = JSON.parse(captureBody(big, { bodyPreviewLength: 4 })!);
    expect(parsed).toEqual({ _truncated: true, _size: big.length, _preview: 'aaaa' });
  });

  it('returns undefined for an empty body and falls back on invalid limits', () => {
    expect(captureBody('')).toBeUndefined();
    expect(captureBody('x'.repeat(5000), { maxBodyLength: -1, bodyPreviewLength: NaN })).toContain('"_size":5000');
  });
});

describe('isCapturableContentType', () => {
  it('accepts JSON and text, ignoring parameters and case', () => {
    for (const t of ['application/json', 'Application/JSON; charset=utf-8', 'application/vnd.api+json', 'application/problem+json', 'text/plain', 'text/html; charset=utf-8', 'text/csv'])
      expect(isCapturableContentType(t), t).toBe(true);
  });

  it('rejects event streams, binary, forms and a missing type', () => {
    for (const t of ['text/event-stream', 'text/event-stream; charset=utf-8', 'application/pdf', 'application/octet-stream', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'image/png', '', undefined, null, 5])
      expect(isCapturableContentType(t), String(t)).toBe(false);
  });
});

describe('captureRequestBody', () => {
  const json = 'application/json';

  it('serializes a parsed object and keeps it whole when small', () => {
    expect(captureRequestBody({ body: { a: 1 }, contentType: json })).toBe('{"a":1}');
  });

  it('skips empty bodies and other content types', () => {
    expect(captureRequestBody({ body: {}, contentType: json })).toBeUndefined();
    expect(captureRequestBody({ body: undefined, contentType: json })).toBeUndefined();
    expect(captureRequestBody({ body: { a: 1 }, contentType: 'application/x-www-form-urlencoded' })).toBeUndefined();
    expect(captureRequestBody({ body: { a: 1 } })).toBeUndefined();
  });

  it('goes to the marker from content-length without serializing', () => {
    const body = { toJSON: () => { throw new Error('serialized'); } };
    const out = captureRequestBody({ body, contentType: json, contentLength: '60000000' }, { maxBodyLength: 4096 })!;
    expect(JSON.parse(out)).toEqual({ _truncated: true, _size: 60000000 });
  });

  it('serializes when content-length is within the limit or missing', () => {
    expect(captureRequestBody({ body: { a: 1 }, contentType: json, contentLength: '7' })).toBe('{"a":1}');
    const big = captureRequestBody({ body: { d: 'x'.repeat(5000) }, contentType: json }, { bodyPreviewLength: 3 })!;
    expect(JSON.parse(big)._preview).toBe('{"d');
  });

  it('never serializes a Buffer as JSON; decodes it as text for JSON/text types', () => {
    expect(captureRequestBody({ body: Buffer.from('{"a":1}'), contentType: json })).toBe('{"a":1}');
    expect(captureRequestBody({ body: Buffer.from('hi'), contentType: 'text/plain' })).toBe('hi');
    expect(captureRequestBody({ body: Buffer.from('abc'), contentType: 'application/octet-stream' })).toBeUndefined();
    const big = JSON.parse(captureRequestBody({ body: Buffer.alloc(50_000, 'a'), contentType: 'text/plain' }, { maxBodyLength: 100 })!);
    expect(big._size).toBe(50_000);
  });

  it('never captures a stream', () => {
    expect(captureRequestBody({ body: Readable.from(['x']), contentType: json })).toBeUndefined();
    expect(captureRequestBody({ body: new ReadableStream(), contentType: json })).toBeUndefined();
  });

  it('survives a body that cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(captureRequestBody({ body: circular, contentType: json })).toBeUndefined();
  });
});

describe('captureResponseBody', () => {
  it('captures strings and Buffers of JSON/text types', () => {
    expect(captureResponseBody({ body: '{"ok":true}', contentType: 'application/json; charset=utf-8' })).toBe('{"ok":true}');
    expect(captureResponseBody({ body: Buffer.from('hello'), contentType: 'text/html' })).toBe('hello');
  });

  it('skips binary types, event streams, streams, objects and compressed bytes', () => {
    expect(captureResponseBody({ body: Buffer.from('%PDF'), contentType: 'application/pdf' })).toBeUndefined();
    expect(captureResponseBody({ body: 'data: x', contentType: 'text/event-stream' })).toBeUndefined();
    expect(captureResponseBody({ body: Readable.from(['x']), contentType: 'application/json' })).toBeUndefined();
    expect(captureResponseBody({ body: { a: 1 }, contentType: 'application/json' })).toBeUndefined();
    expect(captureResponseBody({ body: Buffer.from('x'), contentType: 'application/json', contentEncoding: 'gzip' })).toBeUndefined();
    expect(captureResponseBody({ body: 'x' })).toBeUndefined();
  });
});

describe('captureBodySize', () => {
  it('is the marker without a preview', () => {
    expect(captureBodySize(42)).toBe('{"_truncated":true,"_size":42}');
  });
});
