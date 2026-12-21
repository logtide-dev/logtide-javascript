import type { AiMessage, AiPart } from './content';
import { blobPart, each, parseArguments, textPart } from './content';
import type { Endpoint } from './observe';

const list = (v: unknown): any[] => (Array.isArray(v) ? v.filter(Boolean) : []);
const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** An image or document block. */
function file(modality: string, source: any): AiPart {
  if (source?.type === 'base64') return blobPart(modality, source.media_type, source.data);
  if (source?.type === 'text') {
    return { type: 'blob', modality, mime_type: source.media_type, size: byteLength(String(source.data)) };
  }
  if (source?.type === 'url') return { type: 'uri', modality };
  if (source?.type === 'file') return { type: 'file', modality };
  return { type: 'blob', modality };
}

function part(block: any): AiPart[] {
  switch (block.type) {
    case 'text':
      return textPart(block.text);
    case 'thinking':
      return block.thinking ? [{ type: 'reasoning', content: block.thinking }] : [];
    case 'tool_use':
    case 'server_tool_use':
    case 'mcp_tool_use':
      return [{ type: 'tool_call', id: block.id, name: block.name, arguments: parseArguments(block.input) }];
    case 'tool_result':
    case 'mcp_tool_result':
      return [
        {
          type: 'tool_call_response',
          id: block.tool_use_id,
          response: Array.isArray(block.content) ? parts(block.content) : block.content,
        },
      ];
    case 'image':
    case 'document':
      return [file(block.type, block.source)];
    default:
      // redacted thinking, server tool results, ...: only their kind
      return [{ type: String(block.type) }];
  }
}

const parts = (content: unknown): AiPart[] =>
  typeof content === 'string' ? textPart(content) : each(content, part);

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

/**
 * With `usage.iterations` (compaction, fallback, advisor) the top-level counts
 * cover only part of the request: the API defines the total as the sum of all.
 */
function totalUsage(usage: any): any {
  const entries = list(usage.iterations);
  const complete = entries.every((e) => typeof e.input_tokens === 'number' && typeof e.output_tokens === 'number');
  if (!entries.length || !complete) return usage;
  const total: Record<string, number> = {};
  for (const entry of entries) {
    for (const field of USAGE_FIELDS) {
      if (typeof entry[field] === 'number') total[field] = (total[field] ?? 0) + entry[field];
    }
  }
  return total;
}

export const messages: Endpoint = {
  operation: 'chat',
  request(body, capture) {
    if (!capture) return {};
    return {
      systemInstructions: parts(body.system),
      inputMessages: each<AiMessage>(body.messages, (m) => [
        { role: typeof m.role === 'string' ? m.role : 'unknown', parts: parts(m.content) },
      ]),
    };
  },
  response(call, data) {
    if (data.usage) {
      const usage = totalUsage(data.usage);
      const read = usage.cache_read_input_tokens;
      const creation = usage.cache_creation_input_tokens;
      call.recordUsage({
        // Anthropic counts cached tokens apart from `input_tokens`
        inputTokens:
          typeof usage.input_tokens === 'number' ? usage.input_tokens + (read ?? 0) + (creation ?? 0) : undefined,
        outputTokens: usage.output_tokens,
        cacheReadInputTokens: read,
        cacheWriteInputTokens: creation,
      });
    }
    let outputMessages: AiMessage[] | undefined;
    if (call.captureContent) {
      const out = parts(data.content);
      if (out.length) {
        outputMessages = [
          { role: 'assistant', parts: out, ...(typeof data.stop_reason === 'string' ? { finish_reason: data.stop_reason } : {}) },
        ];
      }
    }
    call.recordResponse({ model: data.model, id: data.id, finishReasons: [data.stop_reason], outputMessages });
  },
  stream(capture) {
    // everything is copied: the client's MessageStream grows the objects it receives
    const data: any = {};
    const content: any[] = [];
    const json: string[] = [];
    const usage = (next: any) => {
      for (const [key, value] of Object.entries(next ?? {})) {
        if (value !== null && value !== undefined) (data.usage ??= {})[key] = value;
      }
    };
    return {
      add(event) {
        if (event.type === 'message_start') {
          data.id = event.message.id;
          data.model = event.message.model;
          // its `output_tokens` is a placeholder until a later event says otherwise
          const { output_tokens, iterations, ...known } = event.message.usage ?? {};
          usage(known);
        } else if (event.type === 'message_delta') {
          if (event.delta?.stop_reason) data.stop_reason = event.delta.stop_reason;
          usage(event.usage);
        } else if (!capture) {
          return;
        } else if (event.type === 'content_block_start') {
          content[event.index] = { ...event.content_block };
        } else if (event.type === 'content_block_delta') {
          const block = content[event.index];
          const delta = event.delta;
          if (!block) return;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') block.text += delta.text;
          else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') block.thinking += delta.thinking;
          else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            json[event.index] = (json[event.index] ?? '') + delta.partial_json;
          }
        }
      },
      result: () => ({
        ...data,
        content: content.map((block, i) => (json[i] ? { ...block, input: json[i] } : block)).filter(Boolean),
      }),
    };
  },
};
