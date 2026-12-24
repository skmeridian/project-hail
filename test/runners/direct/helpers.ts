import type { AgentEvent, InProcessContext, RunRequest } from "../../../src/runners/types.js";

/** One scripted answer of the fake HTTP boundary. */
export interface Scripted {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** A JSON body. */
  readonly json?: unknown;
  /** Raw stream chunks, delivered one read at a time. */
  readonly chunks?: readonly string[];
  /** Rejects the `fetch` call itself, as a refused connection does. */
  readonly throws?: unknown;
  /** Errors the body stream after the chunks, as a dropped connection does. */
  readonly dropAfterChunks?: boolean;
}

/** One request the code under test made. */
export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/**
 * A scripted `fetch`. It answers calls in order from the script, records
 * every request, and fails the test loudly when more calls arrive than were
 * scripted. Nothing here touches a network.
 */
export class FakeFetch {
  readonly calls: RecordedCall[] = [];
  private readonly script: Scripted[];

  constructor(script: readonly Scripted[]) {
    this.script = [...script];
  }

  readonly fetch: typeof fetch = (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    this.calls.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers,
      body: rawBody === undefined ? undefined : (JSON.parse(rawBody) as unknown),
    });
    const next = this.script.shift();
    if (next === undefined) return Promise.reject(new Error("FakeFetch: unscripted request"));
    if (init?.signal?.aborted === true) {
      return Promise.reject(new DOMException("aborted", "AbortError"));
    }
    if (next.throws !== undefined) {
      return Promise.reject(next.throws instanceof Error ? next.throws : new Error("rejected"));
    }
    const status = next.status ?? 200;
    if (next.chunks !== undefined) {
      const chunks = [...next.chunks];
      const drop = next.dropAfterChunks === true;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
          else if (drop) controller.error(new TypeError("terminated"));
          else controller.close();
        },
      });
      return Promise.resolve(new Response(body, { status, headers: { ...next.headers } }));
    }
    return Promise.resolve(
      new Response(next.json === undefined ? "" : JSON.stringify(next.json), {
        status,
        headers: { ...next.headers },
      }),
    );
  };
}

/** Formats data-only events, the OpenAI-compatible stream shape, ending with the done marker. */
export function dataEvents(chunks: readonly unknown[], done = true): string[] {
  const out = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
  return done ? [...out, "data: [DONE]\n\n"] : out;
}

/** Formats named events, the Anthropic stream shape. Each event's name is its `type`. */
export function namedEvents(events: readonly { readonly type: string }[]): string[] {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** A run context that records events and serves secrets from a plain map. */
export function makeContext(
  fake: FakeFetch,
  secrets: Readonly<Record<string, string>> = {},
  signal: AbortSignal = new AbortController().signal,
): { context: InProcessContext; events: AgentEvent[]; secretReads: string[] } {
  const events: AgentEvent[] = [];
  const secretReads: string[] = [];
  return {
    events,
    secretReads,
    context: {
      emit: (event) => events.push(event),
      signal,
      fetch: fake.fetch,
      secret: (name) => {
        secretReads.push(name);
        return secrets[name];
      },
    },
  };
}

/** A minimal run request for an invented pull request. */
export function makeRequest(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    runId: "run-1",
    threadKey: "octo-org/widgets#7",
    role: "review",
    profile: "read-only",
    cwd: "workspace",
    prompt: "Review the quoted diff and answer with the result block.",
    auth: { mode: "api-key" },
    timeoutMs: 60_000,
    scratchDir: "scratch",
    ...overrides,
  };
}

/** A well-formed result block around an invented review result. */
export function resultBlock(value: unknown = { verdict: "pass", findings: [] }): string {
  return `HAIL-RESULT-BEGIN\n${JSON.stringify(value)}\nHAIL-RESULT-END`;
}

/** The property of an unknown value, for asserting on recorded request bodies. */
export function at(value: unknown, ...path: (string | number)[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}
