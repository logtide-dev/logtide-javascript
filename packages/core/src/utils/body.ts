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
