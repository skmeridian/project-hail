import type { JsonObject, JsonValue } from "../../core/types.js";
import type { UsageReport } from "../types.js";
import { ProviderApiError, ProviderConnectionError, ProviderProtocolError } from "./errors.js";
import {
  callProvider,
  checkProviderOptions,
  configuredHeaders,
  count,
  DEFAULT_MAX_REPLY_CHARS,
  guardStream,
  joinUrl,
  list,
  parseEventData,
  parseToolArguments,
  prop,
  readJson,
  str,
  streamBody,
} from "./http.js";
import { readSse } from "./sse.js";
import type {
  ChatTurn,
  ModelReply,
  ModelRequest,
  ProviderClient,
  ProviderIo,
  ProviderOptions,
  StopKind,
  ToolCall,
} from "./types.js";

/** The API version sent when configuration names none. A protocol version, not a model. */
export const DEFAULT_ANTHROPIC_VERSION = "2026-10-21";

/** The output limit sent when neither the request nor configuration sets one; the API requires the field. */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

/** Settings of the Anthropic Messages client. */
export interface AnthropicOptions extends ProviderOptions {
  /** The `anthropic-version` header. */
  readonly apiVersion?: string;
  /** The `max_tokens` sent when the request names no output limit. */
  readonly defaultMaxTokens?: number;
}

const RESERVED = ["model", "messages", "tools", "stream", "system", "max_tokens"];

function headers(options: AnthropicOptions, apiKey: string | undefined) {
  return {
    ...configuredHeaders(options),
    "content-type": "application/json",
    "anthropic-version": options.apiVersion ?? DEFAULT_ANTHROPIC_VERSION,
    ...(apiKey === undefined ? {} : { "x-api-key": apiKey }),
  };
}

function turnMessage(turn: ChatTurn): JsonValue | undefined {
  if (turn.role === "user") return { role: "user", content: turn.text };
  if (turn.role === "tool") {
    // Every result of one assistant turn goes in a single user message, results first.
    return {
      role: "user",
      content: turn.results.map((result) => ({
        type: "tool_result",
        tool_use_id: result.callId,
        content: result.output,
        ...(result.isError ? { is_error: true } : {}),
      })),
    };
  }
  // The turn goes back exactly as received: reasoning blocks are signed and must not be rebuilt.
  if (Array.isArray(turn.replay) && turn.replay.length > 0) {
    return { role: "assistant", content: turn.replay as JsonValue[] };
  }
  const content: JsonValue[] = [];
  if (turn.text !== "") content.push({ type: "text", text: turn.text });
  for (const call of turn.toolCalls) {
    content.push({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: (call.input ?? {}) as JsonObject,
    });
  }
  // An assistant turn with no content is invalid; leaving it out merges the user turns around it.
  return content.length === 0 ? undefined : { role: "assistant", content };
}

function buildBody(request: ModelRequest, options: AnthropicOptions): JsonObject {
  const extra: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(options.extraBody ?? {})) {
    if (!RESERVED.includes(key)) extra[key] = value;
  }
  const messages: JsonValue[] = [];
  for (const turn of request.turns) {
    const message = turnMessage(turn);
    if (message !== undefined) messages.push(message);
  }
  return {
    ...extra,
    model: request.model,
    max_tokens: request.maxOutputTokens ?? options.defaultMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages,
    stream: options.stream ?? true,
    ...(request.system === undefined || request.system === "" ? {} : { system: request.system }),
    ...(request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
        }),
    ...(options.sendEffort === true && request.effort !== undefined
      ? { output_config: { effort: request.effort } }
      : {}),
  };
}

/**
 * Total input is the sum of the three input counters; the plain
 * `input_tokens` field alone leaves out everything that touched the cache.
 */
function readUsage(usage: unknown): UsageReport {
  const plain = count(usage, "input_tokens");
  const written = count(usage, "cache_creation_input_tokens");
  const read = count(usage, "cache_read_input_tokens");
  const output = count(usage, "output_tokens");
  return {
    ...(plain === undefined ? {} : { inputTokens: plain + (written ?? 0) + (read ?? 0) }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(read === undefined ? {} : { cachedInputTokens: read }),
  };
}

function stopKind(reason: string | undefined): StopKind {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool-calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "truncated";
    case "refusal":
      return "refused";
    default:
      return "other";
  }
}

/** A finished message in the API's own shape, from a whole response or rebuilt from a stream. */
interface Message {
  readonly content: readonly unknown[];
  readonly stopReason: string | undefined;
  readonly usage: unknown;
  readonly model: string | undefined;
  /** Ids of tool calls whose streamed arguments did not parse. */
  readonly badInput: ReadonlyMap<string, string>;
}

function finishReply(message: Message): ModelReply {
  let text = "";
  const calls: ToolCall[] = [];
  for (const block of message.content) {
    const type = str(block, "type");
    if (type === "text") text += str(block, "text") ?? "";
    if (type !== "tool_use") continue;
    const id = str(block, "id") ?? "";
    const inputError = message.badInput.get(id);
    const parsed =
      inputError === undefined ? parseToolArguments(prop(block, "input")) : { inputError };
    calls.push({
      id,
      name: str(block, "name") ?? "",
      ...("input" in parsed
        ? { input: parsed.input }
        : { input: undefined, inputError: parsed.inputError }),
    });
  }
  const stop = stopKind(message.stopReason);
  return {
    text,
    // Tool calls run only for a `tool_use` stop; a block left in a cut-off answer is not a request.
    toolCalls: stop === "tool-calls" ? calls : [],
    stop,
    ...(message.stopReason === undefined ? {} : { stopDetail: message.stopReason }),
    usage: readUsage(message.usage),
    ...(message.model === undefined ? {} : { model: message.model }),
    replay: message.content,
  };
}

function streamError(data: unknown): ProviderApiError {
  const error = prop(data, "error");
  const type = str(error, "type");
  const code = str(prop(error, "details"), "error_code");
  const message = str(error, "message");
  return new ProviderApiError({
    provider: "anthropic",
    status: null,
    body: {
      ...(type === undefined ? {} : { type }),
      ...(code === undefined ? {} : { code }),
      ...(message === undefined ? {} : { message }),
    },
  });
}

async function fromStream(
  response: Response,
  io: ProviderIo,
  maxReplyChars: number,
): Promise<Message> {
  const blocks: Record<string, unknown>[] = [];
  const partial = new Map<number, string>();
  const badInput = new Map<string, string>();
  const usage: Record<string, unknown> = {};
  let model: string | undefined;
  let stopReason: string | undefined;
  let stopped = false;
  let chars = 0;

  const mergeUsage = (source: unknown): void => {
    if (typeof source !== "object" || source === null) return;
    for (const [key, value] of Object.entries(source)) {
      if (value !== null && value !== undefined) usage[key] = value;
    }
  };
  const closeInput = (index: number): void => {
    const raw = partial.get(index);
    const block = blocks[index];
    if (raw === undefined || block === undefined) return;
    partial.delete(index);
    const parsed = parseToolArguments(raw);
    if ("input" in parsed) block["input"] = parsed.input;
    else badInput.set(str(block, "id") ?? "", parsed.inputError);
  };

  for await (const event of readSse(streamBody(response), () => io.onActivity?.())) {
    const data = parseEventData(event.data);
    const type = str(data, "type") ?? event.event;
    if (type === "error") throw streamError(data);
    if (type === "message_start") {
      const message = prop(data, "message");
      model = str(message, "model");
      mergeUsage(prop(message, "usage"));
    } else if (type === "content_block_start") {
      const index = count(data, "index") ?? blocks.length;
      const block = prop(data, "content_block");
      blocks[index] = typeof block === "object" && block !== null ? { ...block } : {};
      if (str(block, "type") === "tool_use") partial.set(index, "");
    } else if (type === "content_block_delta") {
      const index = count(data, "index") ?? 0;
      const block = blocks[index];
      const delta = prop(data, "delta");
      const kind = str(delta, "type");
      if (block === undefined) continue;
      if (kind === "text_delta") {
        const piece = str(delta, "text") ?? "";
        block["text"] = (str(block, "text") ?? "") + piece;
        chars += piece.length;
        if (chars > maxReplyChars) {
          throw new ProviderProtocolError("reply exceeded the configured size limit");
        }
        if (piece !== "") io.onText?.(piece);
      } else if (kind === "input_json_delta") {
        partial.set(index, (partial.get(index) ?? "") + (str(delta, "partial_json") ?? ""));
      } else if (kind === "thinking_delta") {
        const piece = str(delta, "thinking") ?? "";
        block["thinking"] = (str(block, "thinking") ?? "") + piece;
        if (piece !== "") io.onThinking?.(piece);
      } else if (kind === "signature_delta") {
        block["signature"] = str(delta, "signature") ?? "";
      }
    } else if (type === "content_block_stop") {
      closeInput(count(data, "index") ?? 0);
    } else if (type === "message_delta") {
      stopReason = str(prop(data, "delta"), "stop_reason") ?? stopReason;
      mergeUsage(prop(data, "usage"));
    } else if (type === "message_stop") {
      stopped = true;
    }
    // `ping` and event types added later are ignored, as the versioning policy asks.
  }
  if (!stopped && stopReason === undefined) {
    throw new ProviderConnectionError("stream ended early");
  }
  // A strict tool call can end without closing its block; read what arrived.
  for (const index of [...partial.keys()]) closeInput(index);
  return {
    content: blocks.filter((block) => (block as unknown) !== undefined),
    stopReason,
    usage,
    model,
    badInput,
  };
}

function fromResponse(json: unknown): Message {
  if (!Array.isArray(prop(json, "content"))) {
    throw new ProviderProtocolError("response has no content array");
  }
  return {
    content: list(json, "content"),
    stopReason: str(json, "stop_reason"),
    usage: prop(json, "usage"),
    model: str(json, "model"),
    badInput: new Map(),
  };
}

/**
 * A client for the Anthropic Messages API. It sends no sampling parameters
 * (the current API version rejects them) and never rebuilds an assistant
 * turn it replays, so signed reasoning blocks survive a tool loop intact.
 */
export function createAnthropicClient(options: AnthropicOptions): ProviderClient {
  checkProviderOptions(options);
  const maxReplyChars = options.maxReplyChars ?? DEFAULT_MAX_REPLY_CHARS;
  return {
    kind: "anthropic",
    async complete(request: ModelRequest, io: ProviderIo): Promise<ModelReply> {
      const response = await callProvider(
        {
          provider: "anthropic",
          method: "POST",
          url: joinUrl(options.baseUrl, "v1/messages"),
          headers: headers(options, io.apiKey),
          body: buildBody(request, options),
        },
        io,
      );
      io.onActivity?.();
      if (options.stream ?? true) {
        return finishReply(
          await guardStream(io.signal, () => fromStream(response, io, maxReplyChars)),
        );
      }
      const reply = finishReply(fromResponse(await readJson(response, io.signal)));
      if (reply.text.length > maxReplyChars) {
        throw new ProviderProtocolError("reply exceeded the configured size limit");
      }
      if (reply.text !== "") io.onText?.(reply.text);
      return reply;
    },
    async probe(io) {
      const response = await callProvider(
        {
          provider: "anthropic",
          method: "GET",
          url: joinUrl(options.baseUrl, "v1/models"),
          headers: headers(options, io.apiKey),
        },
        io,
      );
      await response.body?.cancel().catch(() => undefined);
      return { ok: true };
    },
  };
}
