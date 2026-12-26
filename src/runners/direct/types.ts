import type { JsonObject } from "../../core/types.js";
import type { UsageReport } from "../types.js";

/**
 * Provider-neutral shapes of one model conversation. The two wire formats
 * (OpenAI-compatible chat completions, Anthropic Messages) are translated to
 * and from these at the provider client, so the run logic above never
 * branches on a vendor.
 */

/** A tool the model may ask the host to run. `parameters` is a JSON Schema object. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

/**
 * One tool call the model asked for. `input` is model output: untrusted, and
 * validated by the host before anything runs. When the arguments were not a
 * JSON object, `input` is undefined and `inputError` says why; such a call is
 * answered with an error result and never executed.
 */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>> | undefined;
  readonly inputError?: string;
}

/** The host's answer to one tool call. Every call gets exactly one result, failed or not. */
export interface ToolResult {
  readonly callId: string;
  readonly name: string;
  readonly output: string;
  readonly isError: boolean;
}

/** One turn of the conversation, oldest first in a request. */
export type ChatTurn =
  | { readonly role: "user"; readonly text: string }
  | {
      readonly role: "assistant";
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      /**
       * The provider's own form of this turn, sent back unchanged. Some
       * providers reject a history whose assistant turn was rebuilt (signed
       * reasoning blocks, for example), so the client keeps what it received.
       */
      readonly replay?: unknown;
    }
  | { readonly role: "tool"; readonly results: readonly ToolResult[] };

/** One request to the model. The model id always comes from configuration. */
export interface ModelRequest {
  readonly model: string;
  readonly system?: string;
  readonly turns: readonly ChatTurn[];
  /** Empty: the request carries no tool definitions at all, so models without tool calling still work. */
  readonly tools: readonly ToolSpec[];
  readonly maxOutputTokens?: number;
  /** Effort tier on the shared ladder; sent only when the runner is configured to pass it on. */
  readonly effort?: string;
}

/**
 * Why the model stopped.
 *
 * - `end`: it finished its answer.
 * - `tool-calls`: it wants tools run. The only stop for which tool calls are executed.
 * - `truncated`: the output or context limit cut the answer off.
 * - `refused`: the provider or the model declined.
 * - `other`: anything else, with the provider's own word in `stopDetail`.
 */
export type StopKind = "end" | "tool-calls" | "truncated" | "refused" | "other";

/** One reply from the model. */
export interface ModelReply {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stop: StopKind;
  /** The provider's own stop word, for the transcript. */
  readonly stopDetail?: string;
  /** Usage of this one request. Absent fields were not reported. */
  readonly usage: UsageReport;
  /** The model that answered, when the provider says. */
  readonly model?: string;
  /** See {@link ChatTurn}: the turn in the provider's own form. */
  readonly replay?: unknown;
}

/** What a provider client needs for one request. Nothing here is logged. */
export interface ProviderIo {
  /** The HTTP boundary, injected so tests script it and no test touches a network. */
  readonly fetch: typeof fetch;
  readonly signal: AbortSignal;
  /** The credential value, read by the host from the one variable the request names. Never logged. */
  readonly apiKey?: string;
  /** The time source for reading a relative `Retry-After`. Defaults to the system clock. */
  now?(): Date;
  /** Called with visible answer text as it arrives. */
  onText?(text: string): void;
  /** Called with reasoning text as it arrives, when the provider exposes any. */
  onThinking?(text: string): void;
  /** Called on every sign of life from the provider, including keep-alives. */
  onActivity?(): void;
}

/** Which wire format a client speaks. */
export type ProviderKind = "openai-compatible" | "anthropic";

/**
 * Speaks one wire format. A client is stateless: every call carries the whole
 * conversation. It rejects with a `ProviderHttpError`, `ProviderConnectionError`
 * or `ProviderProtocolError` and never retries by itself; retry policy belongs
 * to the job queue.
 */
export interface ProviderClient {
  readonly kind: ProviderKind;
  complete(request: ModelRequest, io: ProviderIo): Promise<ModelReply>;
  /** A cheap reachability check that starts no generation. */
  probe(io: Pick<ProviderIo, "fetch" | "signal" | "apiKey">): Promise<{
    readonly ok: boolean;
    readonly detail?: string;
  }>;
}

/** Settings shared by both provider clients. */
export interface ProviderOptions {
  /**
   * The API root. For an OpenAI-compatible server it includes the version
   * segment (`http://localhost:11434/v1`); the client appends `/chat/completions`.
   * For the Anthropic Messages API it is the origin; the client appends `/v1/messages`.
   */
  readonly baseUrl: string;
  /** Stream the response (server-sent events). Default true: streaming feeds the idle watchdog. */
  readonly stream?: boolean;
  /** Protocol headers to set (`PROTOCOL_HEADERS`); any other name, and a value that looks like a credential, is refused. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra top-level body fields for provider-specific knobs. Core fields cannot be overridden. */
  readonly extraBody?: JsonObject;
  /** Pass the request's effort tier to the provider. Default false: many servers reject the field. */
  readonly sendEffort?: boolean;
  /** Reject a reply whose text grows past this many characters. */
  readonly maxReplyChars?: number;
}
