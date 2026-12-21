/**
 * Message content in the OpenTelemetry GenAI JSON shape, with files replaced by
 * their type and size and each attribute kept under a length limit. Nothing here
 * runs unless content capture is on.
 */

export interface AiPart {
  type: string;
  [key: string]: unknown;
}

export interface AiMessage {
  role: string;
  parts: AiPart[];
  finish_reason?: string;
}

/** Longest content attribute, in characters: the 10 KiB per field the SDKs allow. */
export const MAX_CONTENT_LENGTH = 10_240;

export function textPart(content: unknown): AiPart[] {
  return typeof content === 'string' && content !== '' ? [{ type: 'text', content }] : [];
}

/** Tool arguments arrive as JSON text from some providers; store them as JSON. */
export function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function base64Size(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** A file sent inline: its type and size, never its bytes. */
export function blobPart(modality: string, mimeType: unknown, data: unknown): AiPart {
  return {
    type: 'blob',
    modality,
    ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
    ...(typeof data === 'string' ? { size: base64Size(data) } : {}),
  };
}

/** A `data:` URL becomes a blob; any other URL is left out, only its kind stays. */
export function urlPart(modality: string, url: unknown): AiPart {
  if (typeof url === 'string' && url.startsWith('data:')) {
    const comma = url.indexOf(',');
    const header = url.slice(5, comma);
    const data = url.slice(comma + 1);
    const mimeType = header.split(';')[0];
    if (header.endsWith(';base64')) return blobPart(modality, mimeType, data);
    return { type: 'blob', modality, ...(mimeType ? { mime_type: mimeType } : {}), size: data.length };
  }
  return { type: 'uri', modality };
}

/**
 * Content written by hand, or returned by a tool, may still carry file bytes or
 * links at any depth.
 */
function scrub(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.startsWith('data:') && value.includes(';base64,') ? urlPart('file', value) : value;
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return { type: 'blob', modality: 'file', size: value.byteLength };
  const object = value as Record<string, unknown>;
  if (typeof object.toJSON === 'function') return scrub(object.toJSON());
  if (object.type === 'blob' && 'content' in object) {
    return blobPart(String(object.modality), object.mime_type, object.content);
  }
  const entries = Object.entries(object).filter(([key]) => !(object.type === 'uri' && key === 'uri'));
  return Object.fromEntries(entries.map(([key, v]) => [key, scrub(v)]));
}

const CUT = '…[truncated]';

function clamp(value: unknown, max: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= max) return value;
    // do not leave half of a surrogate pair behind
    const end = /[\uD800-\uDBFF]/.test(value[max - 1]) ? max - 1 : max;
    return value.slice(0, end) + CUT;
  }
  if (Array.isArray(value)) return value.map((v) => clamp(v, max));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clamp(v, max)]));
  }
  return value;
}

/** Shorten the strings of `value` until its JSON fits; the result is always valid JSON. */
function shrink(value: unknown, fallback: unknown): string {
  for (let max = MAX_CONTENT_LENGTH >> 1; max >= 32; max >>= 1) {
    const json = JSON.stringify(clamp(value, max));
    if (json.length <= MAX_CONTENT_LENGTH) return json;
  }
  return JSON.stringify(fallback);
}

/** Messages as JSON: the oldest go first, then long strings are shortened. */
export function messagesJson(input: AiMessage[]): string {
  const messages = scrub(input) as AiMessage[];
  const json = JSON.stringify(messages);
  if (json.length <= MAX_CONTENT_LENGTH) return json;

  const sizes = messages.map((m) => JSON.stringify(m).length + 1);
  let total = sizes.reduce((a, b) => a + b, 1);
  let dropped = 0;
  // room for the note that replaces the dropped messages
  while (dropped < messages.length - 1 && total + 128 > MAX_CONTENT_LENGTH) total -= sizes[dropped++];
  const kept = messages.slice(dropped);
  if (dropped > 0) {
    kept.unshift({ role: 'system', parts: textPart(`[${dropped} earlier messages omitted]`) });
  }
  const trimmed = JSON.stringify(kept);
  if (trimmed.length <= MAX_CONTENT_LENGTH) return trimmed;
  return shrink(kept, [{ role: kept[kept.length - 1].role, parts: textPart('[truncated]') }]);
}

export function partsJson(input: AiPart[]): string {
  const parts = scrub(input) as AiPart[];
  const json = JSON.stringify(parts);
  if (json.length <= MAX_CONTENT_LENGTH) return json;
  return shrink(parts, [{ type: 'text', content: '[truncated]' }]);
}

export function clampText(value: string): string {
  return value.length <= MAX_CONTENT_LENGTH ? value : (clamp(value, MAX_CONTENT_LENGTH - CUT.length) as string);
}

/** Tool arguments or a tool result: text as it is, anything else as JSON. */
export function valueJson(input: unknown): string | undefined {
  const value = scrub(parseArguments(input));
  if (typeof value === 'string') return clampText(value);
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined || json.length <= MAX_CONTENT_LENGTH) return json;
  return shrink(value, '[truncated]');
}
