import type { InProcessContext, RunRequest, UsageReport } from "../types.js";
import type { ChatTurn, ModelReply, ProviderClient, ToolResult, ToolSpec } from "./types.js";

/** Buffered text is handed to the host once it reaches this size, so a long answer is not one event per token. */
const FLUSH_CHARS = 1500;

/** What a session needs. Everything that performs IO is injected. */
export interface SessionInit {
  readonly client: ProviderClient;
  readonly request: RunRequest;
  readonly context: InProcessContext;
  /** The resolved model id. */
  readonly model: string;
  readonly system?: string;
  readonly maxOutputTokens?: number;
  readonly effort?: string;
  /** The credential value, already read from the one variable the request names. */
  readonly apiKey?: string;
  /** The HTTP boundary for this run. Defaults to the context's own. */
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

/**
 * One conversation with one model: the turn list, the running usage total
 * and the event stream to the host. Both run modes are built on it.
 *
 * Invariants: every request carries the whole conversation (a provider keeps
 * no state for us); usage is added up across requests and never dropped, even
 * when a later request throws; streamed text reaches the host in bounded
 * pieces so the idle watchdog sees life without one event per token.
 */
export class ModelSession {
  private readonly init: SessionInit;
  private turns: ChatTurn[] = [];
  private requests = 0;
  private input: number | undefined;
  private output: number | undefined;
  private cached: number | undefined;
  private answeredBy: string | undefined;
  private leftTask = false;

  constructor(init: SessionInit) {
    this.init = init;
  }

  /** Appends a user turn. */
  addUser(text: string): void {
    this.turns.push({ role: "user", text });
  }

  /** Appends the results of the tool calls in the latest assistant turn. */
  addToolResults(results: readonly ToolResult[]): void {
    this.turns.push({ role: "tool", results });
  }

  /** Replaces the conversation, for a repair that deliberately leaves the original context out. */
  restart(turns: readonly ChatTurn[]): void {
    this.turns = [...turns];
    this.leftTask = true;
  }

  /** Whether the conversation was replaced, so that later answers were given without the task. */
  get withoutTask(): boolean {
    return this.leftTask;
  }

  /** Number of model requests made so far. */
  get requestCount(): number {
    return this.requests;
  }

  /** Input plus output tokens reported so far; unreported counts as zero. */
  get totalTokens(): number {
    return (this.input ?? 0) + (this.output ?? 0);
  }

  /** The model that answered, when a provider named one. */
  get model(): string | undefined {
    return this.answeredBy;
  }

  /** Usage across every request of the run. A field is absent only when no request reported it. */
  usage(): UsageReport {
    return {
      ...(this.input === undefined ? {} : { inputTokens: this.input }),
      ...(this.output === undefined ? {} : { outputTokens: this.output }),
      ...(this.cached === undefined ? {} : { cachedInputTokens: this.cached }),
      turns: this.requests,
    };
  }

  /**
   * Sends the conversation and appends the model's turn to it. `tools` is
   * what the model may call in this request; pass an empty list to force a
   * plain answer.
   */
  async ask(tools: readonly ToolSpec[]): Promise<ModelReply> {
    const { client, request, context, model } = this.init;
    if (this.requests === 0) context.emit({ kind: "init", model });
    this.requests += 1;

    const text = new Coalescer((piece) => context.emit({ kind: "text", text: piece }));
    const thinking = new Coalescer((piece) => context.emit({ kind: "thinking", text: piece }));
    let reply: ModelReply;
    try {
      reply = await client.complete(
        {
          model,
          turns: this.turns,
          tools,
          ...(this.init.system === undefined ? {} : { system: this.init.system }),
          ...(this.init.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: this.init.maxOutputTokens }),
          ...(this.init.effort === undefined ? {} : { effort: this.init.effort }),
        },
        {
          fetch: this.init.fetch ?? context.fetch,
          signal: context.signal,
          ...(this.init.apiKey === undefined ? {} : { apiKey: this.init.apiKey }),
          ...(this.init.now === undefined ? {} : { now: this.init.now }),
          onText: (piece) => text.add(piece),
          onThinking: (piece) => thinking.add(piece),
          onActivity: () => request.onActivity?.(),
        },
      );
    } finally {
      // What already streamed belongs in the transcript even when the request then failed.
      thinking.flush();
      text.flush();
    }

    this.input = add(this.input, reply.usage.inputTokens);
    this.output = add(this.output, reply.usage.outputTokens);
    this.cached = add(this.cached, reply.usage.cachedInputTokens);
    this.answeredBy = reply.model ?? this.answeredBy;
    this.turns.push({
      role: "assistant",
      text: reply.text,
      toolCalls: reply.toolCalls,
      ...(reply.replay === undefined ? {} : { replay: reply.replay }),
    });
    return reply;
  }
}

function add(total: number | undefined, more: number | undefined): number | undefined {
  return more === undefined ? total : (total ?? 0) + more;
}

class Coalescer {
  private buffer = "";
  private readonly sink: (piece: string) => void;

  constructor(sink: (piece: string) => void) {
    this.sink = sink;
  }

  add(piece: string): void {
    this.buffer += piece;
    if (this.buffer.length >= FLUSH_CHARS) this.flush();
  }

  flush(): void {
    if (this.buffer === "") return;
    const piece = this.buffer;
    this.buffer = "";
    this.sink(piece);
  }
}
