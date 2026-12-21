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

/** `type` values of parts that stand for an image, a file or a link, in any spelling. */
const FILE_PARTS = new Set([
  'blob', 'uri', 'url', 'base64', 'file', 'image', 'document', 'audio', 'video',
  'image_url', 'input_image', 'input_file', 'input_audio', 'resource', 'resource_link',
]);
/** Where such a part carries its bytes or its link. */
const BYTES = ['data', 'file_data', 'content', 'blob'];
const LINKS = ['uri', 'url', 'file_url', 'image_url', 'file_uri', 'file_id', 'source', 'file', 'input_audio', 'resource'];
const WHOLE_DATA_URL = /^data:[^,\s]*;base64,[\w+/=-]*$/;

/** The part reduced to what it is and how big, or undefined when it carries no file or link. */
function filePart(part: Record<string, unknown>): AiPart | undefined {
  if (typeof part.type !== 'string' || !FILE_PARTS.has(part.type)) return undefined;
  if (![...BYTES, ...LINKS].some((key) => part[key] !== undefined)) return undefined;
  // the bytes may sit one level down: `source`, `file`, `image_url`, ...
  const holders = [part, ...LINKS.map((key) => part[key])].filter(
    (v): v is Record<string, unknown> => !!v && typeof v === 'object',
  );
  let mimeType: unknown;
  let size: number | undefined;
  for (const holder of holders) {
    mimeType ??= holder.mime_type ?? holder.media_type ?? holder.mimeType;
    for (const value of [...BYTES, 'url', 'image_url'].map((key) => holder[key])) {
      if (size !== undefined || typeof value !== 'string') continue;
      if (value.startsWith('data:')) {
        const blob = urlPart('file', value);
        mimeType ??= blob.mime_type;
        size = blob.size as number | undefined;
      } else if (holder.url !== value && holder.image_url !== value) {
        // the `data` of a text source is the text itself, not base64
        size = holder.type === 'text' ? new TextEncoder().encode(value).length : (blobPart('file', undefined, value).size as number);
      }
    }
  }
  if (typeof part.image_url === 'string' && part.image_url.startsWith('data:')) {
    const blob = urlPart('image', part.image_url);
    mimeType ??= blob.mime_type;
    size ??= blob.size as number | undefined;
  }
  return {
    type: part.type,
    ...(typeof part.modality === 'string' ? { modality: part.modality } : {}),
    ...(typeof mimeType === 'string' ? { mime_type: mimeType } : {}),
    ...(typeof part.size === 'number' ? { size: part.size } : size !== undefined ? { size } : {}),
  };
}

/** Run `fn` on each item of a list; an item it cannot read is dropped, not the rest. */
export function each<T>(items: unknown, fn: (item: any) => T[]): T[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (!item) return [];
    try {
      return fn(item);
    } catch {
      return [];
    }
  });
}

/**
 * Content written by hand, or returned by a tool, may still carry file bytes or
 * links at any depth. A URL inside ordinary text stays. With `parts` false (the
 * arguments of a tool) only values that are a whole `data:` URL are replaced.
 *
 * The result can always be written as JSON: a value that cannot be is replaced
 * or left out, alone.
 */
function scrub(value: unknown, parts = true, above = new Set<object>()): unknown {
  if (typeof value === 'string') return WHOLE_DATA_URL.test(value) ? urlPart('file', value) : value;
  if (typeof value === 'bigint') return String(value);
  if (!value || typeof value !== 'object') return value;
  if (above.has(value)) return '[circular]';
  above.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrub(v, parts, above)).filter((v) => v !== undefined);
    if (ArrayBuffer.isView(value)) return { type: 'blob', modality: 'file', size: value.byteLength };
    const object = value as Record<string, unknown>;
    if (typeof object.toJSON === 'function') return scrub(object.toJSON(), parts, above);
    const reduced = parts ? filePart(object) : undefined;
    if (reduced) return reduced;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(object)) {
      try {
        out[key] = scrub(object[key], parts && key !== 'arguments', above);
      } catch {
        // this value alone cannot be read
      }
    }
    return out;
  } catch {
    return undefined;
  } finally {
    above.delete(value);
  }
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
  const messages = (scrub(input) as AiMessage[]).filter((m) => m && typeof m === 'object');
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
  const parts = (scrub(input) as AiPart[]).filter((p) => p && typeof p === 'object');
  const json = JSON.stringify(parts);
  if (json.length <= MAX_CONTENT_LENGTH) return json;
  return shrink(parts, [{ type: 'text', content: '[truncated]' }]);
}

export function clampText(value: string): string {
  return value.length <= MAX_CONTENT_LENGTH ? value : (clamp(value, MAX_CONTENT_LENGTH - CUT.length) as string);
}

/** Tool arguments or a tool result: text as it is, anything else as JSON. */
export function valueJson(input: unknown, kind: 'arguments' | 'result'): string | undefined {
  const value = scrub(parseArguments(input), kind === 'result');
  if (typeof value === 'string') return clampText(value);
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined || json.length <= MAX_CONTENT_LENGTH) return json;
  return shrink(value, '[truncated]');
}
