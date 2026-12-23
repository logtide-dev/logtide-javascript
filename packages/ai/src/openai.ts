import type { AiMessage, AiPart } from './content';
import { blobPart, each, parseArguments, textPart, urlPart } from './content';
import type { Endpoint } from './observe';

const list = (v: unknown): any[] => (Array.isArray(v) ? v.filter(Boolean) : []);

/** A content part of the chat completions or responses API. */
function part(block: any): AiPart[] {
  switch (block.type) {
    case 'text':
    case 'input_text':
    case 'output_text':
      return textPart(block.text);
    case 'refusal':
      return textPart(block.refusal);
    case 'image_url':
      return [urlPart('image', block.image_url?.url)];
    case 'input_image':
      return block.image_url ? [urlPart('image', block.image_url)] : [{ type: 'file', modality: 'image' }];
    case 'input_audio':
      return [blobPart('audio', `audio/${block.input_audio?.format}`, block.input_audio?.data)];
    case 'file':
    case 'input_file': {
      const data = block.file?.file_data ?? block.file_data;
      if (typeof data === 'string') {
        return [data.startsWith('data:') ? urlPart('file', data) : blobPart('file', undefined, data)];
      }
      return [{ type: block.file_url ? 'uri' : 'file', modality: 'file' }];
    }
    default:
      return [{ type: String(block.type) }];
  }
}

const parts = (content: unknown): AiPart[] =>
  typeof content === 'string' ? textPart(content) : each(content, part);

const text = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);
const isText = (value: unknown): value is string => typeof value === 'string';

const toolCall = (id: unknown, name: unknown, args: unknown): AiPart => ({
  type: 'tool_call',
  id,
  name,
  arguments: parseArguments(args),
});

const toolResponse = (id: unknown, response: unknown): AiPart => ({
  type: 'tool_call_response',
  id,
  response: Array.isArray(response) ? parts(response) : response,
});

function chatMessage(message: any): AiMessage {
  const role = text(message.role, 'unknown');
  if (role === 'tool' || role === 'function') {
    return { role, parts: [toolResponse(message.tool_call_id ?? message.name, message.content)] };
  }
  const out = [...parts(message.content), ...textPart(message.refusal)];
  if (message.audio) {
    if (message.audio.data) out.push(blobPart('audio', undefined, message.audio.data), ...textPart(message.audio.transcript));
    else out.push({ type: 'file', modality: 'audio' });
  }
  out.push(
    ...each(message.tool_calls, (call) => {
      const fn = call.function ?? call.custom;
      return [toolCall(call.id, fn?.name, fn?.arguments ?? fn?.input)];
    }),
  );
  if (message.function_call) out.push(toolCall(undefined, message.function_call.name, message.function_call.arguments));
  return { role, parts: out };
}

/** An item of the responses API input or output. */
function item(entry: any): AiMessage {
  switch (entry.type) {
    case undefined:
    case 'message':
      return { role: text(entry.role, 'unknown'), parts: parts(entry.content) };
    case 'function_call':
    case 'custom_tool_call':
      return { role: 'assistant', parts: [toolCall(entry.call_id, entry.name, entry.arguments ?? entry.input)] };
    case 'function_call_output':
    case 'custom_tool_call_output':
      return { role: 'tool', parts: [toolResponse(entry.call_id, entry.output)] };
    case 'reasoning':
      return {
        role: 'assistant',
        parts: each(entry.summary, (s) => (s.text ? [{ type: 'reasoning', content: s.text }] : [])),
      };
    default:
      // other tools and references: only their kind
      return { role: 'assistant', parts: [{ type: String(entry.type) }] };
  }
}

export const chatCompletions: Endpoint = {
  operation: 'chat',
  request: (body, capture) => (capture ? { inputMessages: each(body.messages, (m) => [chatMessage(m)]) } : {}),
  response(call, data) {
    const usage = data.usage;
    if (usage) {
      call.recordUsage({
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        cacheReadInputTokens: usage.prompt_tokens_details?.cached_tokens,
        cacheWriteInputTokens: usage.prompt_tokens_details?.cache_write_tokens,
      });
    }
    const choices = list(data.choices);
    call.recordResponse({
      model: data.model,
      id: data.id,
      finishReasons: choices.map((c) => c.finish_reason),
      outputMessages: call.captureContent
        ? each(choices, (c) => {
            if (!c.message) return [];
            const message = chatMessage({ ...c.message, role: text(c.message.role, 'assistant') });
            return message.parts.length
              ? [{ ...message, ...(isText(c.finish_reason) ? { finish_reason: c.finish_reason } : {}) }]
              : [];
          })
        : undefined,
    });
  },
  stream(capture) {
    const data: any = {};
    const choices: any[] = [];
    return {
      add(chunk) {
        if (chunk.id) data.id = chunk.id;
        if (chunk.model) data.model = chunk.model;
        if (chunk.usage) data.usage = chunk.usage;
        for (const c of list(chunk.choices)) {
          const choice = (choices[c.index ?? 0] ??= { message: { role: 'assistant', tool_calls: [] } });
          if (c.finish_reason) choice.finish_reason = c.finish_reason;
          if (!capture || !c.delta) continue;
          const { message } = choice;
          if (isText(c.delta.content) && c.delta.content) message.content = (message.content ?? '') + c.delta.content;
          if (isText(c.delta.refusal) && c.delta.refusal) message.refusal = (message.refusal ?? '') + c.delta.refusal;
          for (const t of list(c.delta.tool_calls)) {
            const tool = (message.tool_calls[t.index ?? 0] ??= { function: { arguments: '' } });
            if (t.id) tool.id = t.id;
            if (isText(t.function?.name)) tool.function.name = t.function.name;
            if (isText(t.function?.arguments)) tool.function.arguments += t.function.arguments;
          }
        }
      },
      result: () => ({ ...data, choices: choices.filter(Boolean) }),
    };
  },
};

export const responses: Endpoint = {
  operation: 'chat',
  request(body, capture) {
    if (!capture) return {};
    return {
      systemInstructions: textPart(body.instructions),
      inputMessages:
        typeof body.input === 'string'
          ? [{ role: 'user', parts: textPart(body.input) }]
          : each(body.input, (entry) => [item(entry)]),
    };
  },
  response(call, data) {
    const usage = data.usage;
    if (usage) {
      call.recordUsage({
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        cacheReadInputTokens: usage.input_tokens_details?.cached_tokens,
        cacheWriteInputTokens: usage.input_tokens_details?.cache_write_tokens,
      });
    }
    // the API has no finish reason: an incomplete answer says why, a finished one that it is
    const reason: string | undefined =
      data.status === 'incomplete'
        ? (data.incomplete_details?.reason ?? data.status)
        : data.status === 'completed'
          ? data.status
          : undefined;
    let outputMessages: AiMessage[] | undefined;
    if (call.captureContent) {
      const out = each(data.output, (entry) => item(entry).parts);
      if (out.length) outputMessages = [{ role: 'assistant', parts: out, ...(reason ? { finish_reason: reason } : {}) }];
    }
    call.recordResponse({ model: data.model, id: data.id, finishReasons: [reason], outputMessages });
    // a failure the API reports inside a successful answer
    if (data.status === 'failed' || data.error) {
      const code = data.error?.code;
      // a short code is safe to record; anything longer could be free text
      const type = typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? code : 'response_failed';
      const message = data.error?.message;
      call.fail(type, call.captureContent && typeof message === 'string' ? { 'exception.message': message } : {});
    }
  },
  stream(capture) {
    let response: any = {};
    const items: any[] = [];
    const append = (event: any, type: string, field: string) => {
      if (!isText(event.delta)) return;
      const entry = (items[event.output_index] ??= { type: 'message', role: 'assistant' });
      const content = (entry.content ??= []);
      const block = (content[event.content_index] ??= { type, [field]: '' });
      block[field] += event.delta;
    };
    return {
      add(event) {
        if (event.response) response = event.response;
        else if (event.type === 'error') response = { ...response, status: 'failed', error: event };
        if (!capture) return;
        if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
          // copied: the client's helpers build on the objects they receive
          items[event.output_index] = structuredClone(event.item);
        } else if (event.type === 'response.output_text.delta') {
          append(event, 'output_text', 'text');
        } else if (event.type === 'response.refusal.delta') {
          append(event, 'refusal', 'refusal');
        } else if (event.type === 'response.function_call_arguments.delta') {
          const entry = items[event.output_index];
          if (entry && isText(event.delta)) entry.arguments = (entry.arguments ?? '') + event.delta;
        }
      },
      result: () => ({
        ...response,
        output: list(response.output).length ? response.output : items.filter(Boolean),
      }),
    };
  },
};

export const embeddings: Endpoint = {
  operation: 'embeddings',
  // the input of an embedding is not a conversation: never recorded
  request: () => ({}),
  response(call, data) {
    if (data.usage) call.recordUsage({ inputTokens: data.usage.prompt_tokens });
    call.recordResponse({ model: data.model });
  },
};
