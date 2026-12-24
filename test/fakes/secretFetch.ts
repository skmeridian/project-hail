import type { SecretFetch, TokenSource } from "../../src/secrets/index.js";
import { Secret } from "../../src/secrets/index.js";

/** One request the scripted fetch received. */
export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly redirect: string;
}

/** A scripted answer: a status with a JSON or text body, or an error to throw (a network failure). */
export type ScriptedAnswer =
  { status: number; json?: unknown; text?: string; headers?: Record<string, string> } | Error;

/**
 * A scripted HTTP boundary for the secret providers. It records every request
 * and answers from a queue; running out of answers fails the test, so no
 * provider can make a call the test did not expect. It never touches a network.
 */
export class ScriptedFetch {
  readonly requests: RecordedRequest[] = [];
  private readonly answers: ScriptedAnswer[];

  constructor(...answers: ScriptedAnswer[]) {
    this.answers = answers;
  }

  /** The function to inject. */
  readonly fetch: SecretFetch = (url, init) => {
    this.requests.push({
      url,
      method: init.method,
      headers: Object.fromEntries(
        Object.entries(init.headers).map(([key, value]) => [key.toLowerCase(), value]),
      ),
      body: init.body,
      redirect: init.redirect,
    });
    const answer = this.answers.shift();
    if (answer === undefined)
      return Promise.reject(new Error("unexpected request: script is empty"));
    if (answer instanceof Error) return Promise.reject(answer);
    const headers = new Map(
      Object.entries(answer.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    return Promise.resolve({
      status: answer.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: () => Promise.resolve(text),
    });
  };

  /** The only request made; fails when there was not exactly one. */
  get only(): RecordedRequest {
    const [request, ...rest] = this.requests;
    if (request === undefined || rest.length > 0) {
      throw new Error(`expected exactly one request, saw ${String(this.requests.length)}`);
    }
    return request;
  }
}

/** A token source that hands out the given values in order (the last repeats) and counts invalidations. */
export class FakeTokens implements TokenSource {
  invalidations = 0;
  gets = 0;
  private readonly values: string[];

  constructor(...values: string[]) {
    this.values = values;
  }

  get(): Promise<Secret> {
    this.gets += 1;
    const value =
      this.values.length > 1 && this.invalidations > 0 ? this.values[1] : this.values[0];
    return Promise.resolve(new Secret(value ?? ""));
  }

  invalidate(): void {
    this.invalidations += 1;
  }
}
