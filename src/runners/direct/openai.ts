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

/** Settings of the OpenAI-compatible chat-completions client. */
export interface OpenAiCompatibleOptions extends ProviderOptions {
  /**
   * The field that carries the output limit. `max_completion_tokens` is the
   * current name; `max_tokens` is the older one some servers still require.
   */
  readonly maxTokensField?: "max_completion_tokens" | "max_tokens";
  /** The role instructions are sent under. `system` is understood everywhere. */
  readonly systemRole?: "system" | "developer";
}

const RESERVED = ["model", "messages", "tools", "stream", "stream_options"];

function headers(options: OpenAiCompatibleOptions, apiKey: string | undefined) {
  return {
    ...configuredHeaders(options),
    "content-type": "application/json",
    // A local server needs no key; sending none is the normal case there.
    ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
  };
}

function toMessages(request: ModelRequest, systemRole: string): JsonValue[] {
  const messages: JsonValue[] = [];
  if (request.system !== undefined && request.system !== "") {
    messages.push({ role: systemRole, content: request.system });
  }
  for (const turn of request.turns) messages.push(...turnMessages(turn));
  return messages;
}

function turnMessages(turn: ChatTurn): JsonValue[] {
  if (turn.role === "user") return [{ role: "user", content: turn.text }];
  if (turn.role === "tool") {
    // One message per call. The format has no error flag, so a failure is said in the text.
    return turn.results.map((result) => ({
      role: "tool",
      tool_call_id: result.callId,
      content: result.isError ? `ERROR: ${result.output}` : result.output,
    }));
  }
  if (typeof turn.replay === "object" && turn.replay !== null) return [turn.replay as JsonObject];
  return [assistantMessage(turn.text, turn.toolCalls, [])];
}

/**
 * The assistant turn as it is sent back. Arguments that were not valid JSON
 * are replaced by `{}`: some servers parse the history and would reject the
 * whole request over the model's own malformed output.
 */
function assistantMessage(
  text: string,
  calls: readonly ToolCall[],
  rawArguments: readonly string[],
): JsonObject {
  if (calls.length === 0) return { role: "assistant", content: text };
  return {
    role: "assistant",
    content: text === "" ? null : text,
    tool_calls: calls.map((call, index) => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments:
          call.input === undefined ? "{}" : (rawArguments[index] ?? JSON.stringify(call.input)),
      },
    })),
  };
}

function buildBody(request: ModelRequest, options: OpenAiCompatibleOptions): JsonObject {
  const stream = options.stream ?? true;
  const extra: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(options.extraBody ?? {})) {
    if (!RESERVED.includes(key)) extra[key] = value;
  }
  return {
    ...extra,
    model: request.model,
    messages: toMessages(request, options.systemRole ?? "system"),
    stream,
    // Without this a streamed reply carries no token counts at all.
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(request.tools.length === 0
      ? {}
      : {
          // No `tool_choice`: the default is already "auto", and some servers reject the field.
          tools: request.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }),
    ...(request.maxOutputTokens === undefined
      ? {}
      : { [options.maxTokensField ?? "max_completion_tokens"]: request.maxOutputTokens }),
    ...(options.sendEffort === true && request.effort !== undefined
      ? { reasoning_effort: request.effort }
      : {}),
  };
}

function readUsage(usage: unknown): UsageReport {
  const input = count(usage, "prompt_tokens");
  const output = count(usage, "completion_tokens");
  const cached = count(prop(usage, "prompt_tokens_details"), "cached_tokens");
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
  };
}

function stopKind(finish: string | undefined, hasCalls: boolean): StopKind {
  if (finish === "length") return "truncated";
  if (finish === "content_filter") return "refused";
  // Some servers report `stop` for a turn that carries tool calls; the calls decide.
  if (hasCalls || finish === "tool_calls" || finish === "function_call") return "tool-calls";
  return finish === "stop" ? "end" : "other";
}

/** A reply collected from either a whole response or a stream, before it is normalised. */
interface Collected {
  text: string;
  refusal: string;
  finish: string | undefined;
  model: string | undefined;
  usage: unknown;
  calls: { id: string; name: string; args: string }[];
}

function finishReply(collected: Collected): ModelReply {
  const rawArguments: string[] = [];
  const toolCalls: ToolCall[] = [];
  collected.calls.forEach((call, index) => {
    if (call.name === "") return;
    const parsed = parseToolArguments(call.args);
    rawArguments.push(call.args);
    toolCalls.push({
      id: call.id === "" ? `call_${String(index)}` : call.id,
      name: call.name,
      ...("input" in parsed
        ? { input: parsed.input }
        : { input: undefined, inputError: parsed.inputError }),
    });
  });
  const refused = collected.refusal !== "";
  const stop = refused ? "refused" : stopKind(collected.finish, toolCalls.length > 0);
  const text = collected.text;
  return {
    text,
    toolCalls: stop === "tool-calls" ? toolCalls : [],
    stop,
    ...(collected.finish === undefined ? {} : { stopDetail: collected.finish }),
    usage: readUsage(collected.usage),
    ...(collected.model === undefined ? {} : { model: collected.model }),
    replay: assistantMessage(text, stop === "tool-calls" ? toolCalls : [], rawArguments),
  };
}

function fromResponse(json: unknown): Collected {
  const choice = list(json, "choices")[0];
  const message = prop(choice, "message");
  if (message === undefined) throw new ProviderProtocolError("response has no choices[0].message");
  return {
    text: str(message, "content") ?? "",
    refusal: str(message, "refusal") ?? "",
    finish: str(choice, "finish_reason"),
    model: str(json, "model"),
    usage: prop(json, "usage"),
    calls: list(message, "tool_calls").map((call) => {
      const fn = prop(call, "function");
      const args = prop(fn, "arguments");
      return {
        id: str(call, "id") ?? "",
        name: str(fn, "name") ?? "",
        // The reference says a string; some servers send the object itself.
        args: typeof args === "string" ? args : JSON.stringify(args ?? {}),
      };
    }),
  };
}

async function fromStream(
  response: Response,
  io: ProviderIo,
  maxReplyChars: number,
): Promise<Collected> {
  const collected: Collected = {
    text: "",
    refusal: "",
    finish: undefined,
    model: undefined,
    usage: undefined,
    calls: [],
  };
  let done = false;
  for await (const event of readSse(streamBody(response), () => io.onActivity?.())) {
    if (event.data.trim() === "[DONE]") {
      done = true;
      break;
    }
    const chunk = parseEventData(event.data);
    const error = prop(chunk, "error");
    if (error !== undefined && error !== null) {
      const message = typeof error === "string" ? error : str(error, "message");
      const type = str(error, "type");
      const code = str(error, "code");
      throw new ProviderApiError({
        provider: "openai-compatible",
        status: null,
        body: {
          ...(type === undefined ? {} : { type }),
          ...(code === undefined ? {} : { code }),
          ...(message === undefined ? {} : { message }),
        },
      });
    }
    collected.model ??= str(chunk, "model");
    const usage = prop(chunk, "usage");
    if (typeof usage === "object" && usage !== null) collected.usage = usage;

    const choice = list(chunk, "choices")[0];
    if (choice === undefined) continue;
    collected.finish = str(choice, "finish_reason") ?? collected.finish;
    const delta = prop(choice, "delta");
    const content = str(delta, "content");
    if (content !== undefined && content !== "") {
      collected.text += content;
      if (collected.text.length > maxReplyChars) {
        throw new ProviderProtocolError("reply exceeded the configured size limit");
      }
      io.onText?.(content);
    }
    collected.refusal += str(delta, "refusal") ?? "";
    // Not in the reference; several open-model servers stream reasoning under one of these names.
    const thinking = str(delta, "reasoning_content") ?? str(delta, "reasoning");
    if (thinking !== undefined && thinking !== "") io.onThinking?.(thinking);

    for (const part of list(delta, "tool_calls")) {
      const index = count(part, "index") ?? 0;
      const slot = (collected.calls[index] ??= { id: "", name: "", args: "" });
      const fn = prop(part, "function");
      if (slot.id === "") slot.id = str(part, "id") ?? "";
      if (slot.name === "") slot.name = str(fn, "name") ?? "";
      slot.args += str(fn, "arguments") ?? "";
    }
  }
  if (!done && collected.finish === undefined) {
    // Neither a finish reason nor the end marker: the connection dropped mid-answer.
    throw new ProviderConnectionError("stream ended early");
  }
  // A sparse index would leave holes; drop them.
  collected.calls = collected.calls.filter((call) => (call as unknown) !== undefined);
  return collected;
}

/**
 * A client for any server that speaks OpenAI-compatible chat completions:
 * a hosted API, a gateway, or a local model server. It sends no `tool_choice`
 * and no sampling parameters of its own, because support for those varies
 * between servers; anything extra comes from configuration (`extraBody`).
 */
export function createOpenAiCompatibleClient(options: OpenAiCompatibleOptions): ProviderClient {
  checkProviderOptions(options);
  const maxReplyChars = options.maxReplyChars ?? DEFAULT_MAX_REPLY_CHARS;
  return {
    kind: "openai-compatible",
    async complete(request: ModelRequest, io: ProviderIo): Promise<ModelReply> {
      const response = await callProvider(
        {
          provider: "openai-compatible",
          method: "POST",
          url: joinUrl(options.baseUrl, "chat/completions"),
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
          provider: "openai-compatible",
          method: "GET",
          url: joinUrl(options.baseUrl, "models"),
          headers: headers(options, io.apiKey),
        },
        io,
      );
      await response.body?.cancel().catch(() => undefined);
      return { ok: true };
    },
  };
}
