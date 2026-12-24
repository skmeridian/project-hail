import { HostError } from "../../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";
import { createGiteaContext } from "../../../src/forge/gitea/context.js";
import type { GiteaContext, GiteaOptions } from "../../../src/forge/gitea/context.js";
import { createGiteaTokenProvider } from "../../../src/forge/gitea/tokens.js";

/** What a stubbed route answers: a JSON body, a full response, or an error to throw. */
export type StubAnswer =
  | { readonly json: unknown; readonly status?: number; readonly headers?: Record<string, string> }
  | { readonly text: string; readonly status?: number }
  | { readonly error: Error };

/**
 * An `HttpTransport` that answers from a table and records every request.
 * Like the real transport it throws for an error status and never sees a
 * network. A request with no route is a test failure, reported as an error.
 */
export class StubTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private readonly routes = new Map<string, StubAnswer[]>();

  /** Queues an answer for `METHOD path`. The last queued answer repeats. */
  on(method: string, path: string, answer: StubAnswer): this {
    const key = `${method} ${path}`;
    this.routes.set(key, [...(this.routes.get(key) ?? []), answer]);
    return this;
  }

  /** The `METHOD path` of every request so far, in order. */
  calls(): string[] {
    return this.requests.map((request) => `${request.method} ${request.path ?? ""}`);
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const key = `${request.method} ${request.path ?? request.url ?? ""}`;
    const queue = this.routes.get(key);
    const answer = queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0];
    if (answer === undefined) {
      return Promise.reject(new HostError("unsupported", `no stubbed route for ${key}`));
    }
    if ("error" in answer) return Promise.reject(answer.error);
    if ("text" in answer) {
      return Promise.resolve({
        status: answer.status ?? 200,
        headers: {},
        json: undefined,
        text: answer.text,
        notModified: false,
      });
    }
    return Promise.resolve({
      status: answer.status ?? 200,
      headers: answer.headers ?? {},
      json: answer.json,
      text: JSON.stringify(answer.json ?? ""),
      notModified: false,
    });
  }
}

/** The repository every fixture uses. */
export const repo = { forgeId: "forge", slug: "octo-org/widgets" } as const;
/** API path prefix of {@link repo}. */
export const R = "/api/v1/repos/octo-org/widgets";

/** A context over a fresh stub, on a non-default forge unless overridden. */
export function stubContext(overrides: Partial<GiteaOptions> = {}): {
  context: GiteaContext;
  transport: StubTransport;
} {
  const transport = new StubTransport();
  const context = createGiteaContext({
    forgeId: "forge",
    defaultForgeId: "main",
    baseUrl: "https://forge.example/",
    flavor: "forgejo",
    transport,
    tokens: createGiteaTokenProvider({ bot: "invented-bot-token" }),
    botLogin: "hail-bot",
    webhookSecrets: ["invented-webhook-secret"],
    ...overrides,
  });
  return { context, transport };
}

/** A pull request object shaped as the API reference describes, with invented values. */
export function pullFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    number: 7,
    state: "open",
    draft: false,
    title: "Add a widget",
    body: "Adds the widget.",
    user: { id: 2, login: "alice" },
    head: { ref: "feature/widget", sha: "a".repeat(40), repo_id: 11 },
    base: { ref: "main", sha: "b".repeat(40), repo_id: 11 },
    labels: [{ id: 1, name: "bot" }],
    requested_reviewers: [{ id: 3, login: "hail-bot", is_bot: true }],
    mergeable: true,
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
    changed_files: 2,
    additions: 10,
    deletions: 1,
    updated_at: "2026-01-02T00:00:00Z",
    html_url: "https://forge.example/octo-org/widgets/pulls/7",
    ...overrides,
  };
}
