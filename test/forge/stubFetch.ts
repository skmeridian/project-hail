import type { Clock, TimerHandle } from "../../src/core/types.js";
import type { FetchFn, FetchResponse } from "../../src/forge/transport.js";

/** One request the code under test sent through the stub. */
export interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly signal: AbortSignal | undefined;
}

/** A canned answer. `body` objects are sent as JSON. */
export interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

type Step = Reply | Error | ((request: SentRequest) => Reply | Promise<Reply>);

/**
 * A scripted `fetch`. Answers are taken from a queue in order; running out
 * of answers fails the test loudly instead of inventing a response.
 */
export class StubFetch {
  readonly sent: SentRequest[] = [];
  private readonly steps: Step[] = [];

  /** Queues answers: a reply, an error to reject with, or a function of the request. */
  reply(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  readonly fetch: FetchFn = async (url, init) => {
    const request: SentRequest = {
      url,
      method: init.method,
      headers: { ...init.headers },
      body: init.body,
      signal: init.signal,
    };
    this.sent.push(request);
    const step = this.steps.shift();
    if (step === undefined) throw new Error(`StubFetch has no answer for ${init.method} ${url}`);
    if (step instanceof Error) throw step;
    return toResponse(typeof step === "function" ? await step(request) : step);
  };
}

function toResponse(reply: Reply): FetchResponse {
  const isText = typeof reply.body === "string";
  const text = reply.body === undefined ? "" : isText ? reply.body : JSON.stringify(reply.body);
  const headers: Record<string, string> = {
    ...(reply.body === undefined || isText ? {} : { "Content-Type": "application/json" }),
    ...reply.headers,
  };
  return {
    status: reply.status ?? 200,
    headers: {
      forEach: (callback) => {
        for (const [name, value] of Object.entries(headers)) callback(value, name);
      },
    },
    text: () => Promise.resolve(text),
  };
}

/** A clock for code that sleeps: `sleep` returns at once and moves time forward by the amount slept. */
export class SteppingClock implements Clock {
  readonly sleeps: number[] = [];
  private ms: number;

  constructor(start: Date = new Date("2026-01-01T00:00:00.000Z")) {
    this.ms = start.getTime();
  }

  now(): Date {
    return new Date(this.ms);
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(new Error("aborted"));
    this.sleeps.push(ms);
    this.ms += ms;
    return Promise.resolve();
  }

  setTimer(): TimerHandle {
    return { cancel: () => undefined };
  }

  /** Moves time forward without anything sleeping. */
  advance(ms: number): void {
    this.ms += ms;
  }
}
