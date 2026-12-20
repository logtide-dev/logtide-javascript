import { describe, it, expect } from 'vitest';
import { captureBody } from '../src/utils/body';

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
