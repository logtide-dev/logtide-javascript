export interface BodyCaptureOptions {
  /** Largest body kept as is, in characters. Default 4096. */
  maxBodyLength?: number;
  /** Characters of the start of an oversized body kept in the marker; 0 keeps none. Default 512. */
  bodyPreviewLength?: number;
}

export const DEFAULT_MAX_BODY_LENGTH = 4096;
export const DEFAULT_BODY_PREVIEW_LENGTH = 512;

/** Binary bodies above this are not decoded whole just to count their characters. */
const MAX_DECODE_BYTES = 1024 * 1024;

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** A cut must not leave half of a surrogate pair at the end. */
function safeSlice(text: string, length: number): string {
  let end = Math.min(length, text.length);
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Keep a captured body whole while it fits, and otherwise replace it by a marker
 * that is itself valid JSON, so the server can still parse the attribute:
 *
 *     {"_truncated":true,"_size":<chars>,"_preview":"<first N chars>"}
 *
 * `_preview` is user data, so it is short by default and left out at 0.
 * Bytes are decoded as UTF-8; for a body over 1 MiB `_size` counts bytes.
 */
export function captureBody(
  body: string | Uint8Array,
  options: BodyCaptureOptions = {},
): string | undefined {
  const max = positiveInt(options.maxBodyLength, DEFAULT_MAX_BODY_LENGTH);
  const previewLength = Math.min(
    nonNegativeInt(options.bodyPreviewLength, DEFAULT_BODY_PREVIEW_LENGTH),
    max,
  );

  let text: string | undefined;
  let size: number;
  let preview: string;

  if (typeof body === 'string') {
    text = body;
    size = body.length;
    preview = '';
  } else if (body.byteLength > MAX_DECODE_BYTES) {
    const decoder = new TextDecoder('utf-8');
    size = body.byteLength;
    // a character is at most 4 bytes
    preview = decoder.decode(body.subarray(0, previewLength * 4 + 3)).replace(/\uFFFD+$/, '');
  } else {
    text = new TextDecoder('utf-8').decode(body);
    size = text.length;
    preview = '';
  }

  if (text !== undefined) {
    if (size === 0) return undefined;
    if (size <= max) return text;
    preview = text;
  }

  return JSON.stringify({
    _truncated: true,
    _size: size,
    ...(previewLength > 0 ? { _preview: safeSlice(preview, previewLength) } : {}),
  });
}

/**
 * True for the content types whose body is worth capturing: JSON
 * (`application/json`, any `…+json`) and text (`text/*`, except the
 * `text/event-stream` stream). Parameters such as `; charset=utf-8` are ignored.
 */
export function isCapturableContentType(contentType: unknown): boolean {
  const value = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof value !== 'string') return false;
  const type = value.split(';', 1)[0].trim().toLowerCase();
  if (type === 'application/json' || /^[a-z0-9.!#$&^_-]+\/[a-z0-9.!#$&^_+-]*\+json$/.test(type)) return true;
  return type.startsWith('text/') && type !== 'text/event-stream';
}

/**
 * The marker for a body that was never serialized or decoded because its size
 * is already known to be over the limit: `{"_truncated":true,"_size":<size>}`,
 * without a preview.
 */
export function captureBodySize(size: number): string {
  return JSON.stringify({ _truncated: true, _size: size });
}

function isStreamLike(value: object): boolean {
  const v = value as { pipe?: unknown; getReader?: unknown; [Symbol.asyncIterator]?: unknown };
  return typeof v.pipe === 'function' || typeof v.getReader === 'function' || typeof v[Symbol.asyncIterator] === 'function';
}

function parseContentLength(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface RequestBodyInput {
  /** What the framework parsed: an object, a string, or a Buffer. */
  body: unknown;
  contentType?: unknown;
  /** The `content-length` header, in bytes. */
  contentLength?: unknown;
}

/**
 * Capture the parsed body of a request, deciding as cheaply as possible:
 * only JSON and text content types, never a stream, a declared length over the
 * limit goes straight to the marker (no `JSON.stringify`), and a Buffer is
 * decoded as text rather than serialized as `{"type":"Buffer",…}`.
 */
export function captureRequestBody(input: RequestBodyInput, options: BodyCaptureOptions = {}): string | undefined {
  const { body } = input;
  if (body === undefined || body === null) return undefined;
  if (!isCapturableContentType(input.contentType)) return undefined;

  if (typeof body === 'string' || body instanceof Uint8Array) return captureBody(body, options);
  if (typeof body === 'object' && (isStreamLike(body) || ArrayBuffer.isView(body) || body instanceof ArrayBuffer)) {
    return undefined;
  }

  const max = positiveInt(options.maxBodyLength, DEFAULT_MAX_BODY_LENGTH);
  const declared = parseContentLength(input.contentLength);
  if (declared !== undefined && declared > max) return captureBodySize(declared);

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(body);
  } catch {
    return undefined; // circular structure, BigInt…
  }
  if (!serialized || serialized === '{}' || serialized === 'null') return undefined;
  return captureBody(serialized, options);
}

export interface ResponseBodyInput {
  /** The payload handed to the response: only a string or Buffer is captured. */
  body: unknown;
  contentType?: unknown;
  contentEncoding?: unknown;
}

/** Capture a response payload: JSON/text content types only, strings and Buffers only, never a stream. */
export function captureResponseBody(input: ResponseBodyInput, options: BodyCaptureOptions = {}): string | undefined {
  const { body } = input;
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) return undefined;
  if (!isCapturableContentType(input.contentType)) return undefined;
  if (typeof body !== 'string') {
    // already compressed bytes are not text
    const enc = Array.isArray(input.contentEncoding) ? input.contentEncoding[0] : input.contentEncoding;
    if (typeof enc === 'string' && enc.trim() !== '' && enc.trim().toLowerCase() !== 'identity') return undefined;
  }
  return captureBody(body, options);
}
