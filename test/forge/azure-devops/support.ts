import { AdoClient } from "../../../src/forge/azure-devops/client.js";
import type { AdoContext } from "../../../src/forge/azure-devops/context.js";
import type { HttpRequest, HttpResponse, HttpTransport, PrRef } from "../../../src/forge/types.js";

/** What a stubbed route answers: a JSON body, a full response, or an error to throw. */
export type StubReply =
  { json: unknown; headers?: Record<string, string>; status?: number } | { error: Error };

type Responder = (request: HttpRequest, path: string) => StubReply;

/**
 * An in-memory `HttpTransport`. Routes are matched in registration order
 * against the request path including its query string; an unmatched request
 * fails the test, so no call can reach a network.
 */
export class StubTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private readonly routes: { method: string; pattern: RegExp; respond: Responder }[] = [];

  on(method: string, pattern: RegExp, reply: StubReply | Responder): this {
    this.routes.push({
      method,
      pattern,
      respond: typeof reply === "function" ? reply : () => reply,
    });
    return this;
  }

  /** Paths (with query) of every request sent so far. */
  paths(): string[] {
    return this.requests.map((request) => request.path ?? request.url ?? "");
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const path = request.path ?? request.url ?? "";
    const route = this.routes.find((r) => r.method === request.method && r.pattern.test(path));
    if (route === undefined) {
      return Promise.reject(new Error(`unexpected request ${request.method} ${path}`));
    }
    const reply = route.respond(request, path);
    if ("error" in reply) return Promise.reject(reply.error);
    return Promise.resolve({
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
      json: reply.json,
      text: reply.json === undefined ? "" : JSON.stringify(reply.json),
      notModified: false,
    });
  }
}

/** Invented identities. Real sign-in names are usually longer; these only need to be distinct. */
export const ALICE = {
  id: "a11ce000-0000-4000-8000-000000000001",
  uniqueName: "alice",
  displayName: "Alice",
};
export const BOB = {
  id: "b0b00000-0000-4000-8000-000000000002",
  uniqueName: "bob",
  displayName: "Bob",
};
export const BOT = {
  id: "ba117000-0000-4000-8000-000000000003",
  uniqueName: "hail-bot",
  displayName: "Hail",
};

export const REPO = { forgeId: "ado", slug: "octo-org/widgets-project/widgets" };
export const PR: PrRef = { repo: REPO, number: 7 };
export const REPO_PATH = "/octo-org/widgets-project/_apis/git/repositories/widgets";
export const HEAD = "a".repeat(40);
export const OTHER = "b".repeat(40);
export const PROJECT_ID = "9709ec70-0000-4000-8000-000000000004";

/** A pull request shaped like the documented `GitPullRequest`, with invented values. */
export function wirePr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repository: {
      id: "4e900000-0000-4000-8000-000000000005",
      name: "widgets",
      project: { id: PROJECT_ID, name: "widgets-project" },
    },
    pullRequestId: 7,
    codeReviewId: 7,
    status: "active",
    createdBy: ALICE,
    creationDate: "2026-03-01T10:00:00Z",
    title: "Add a widget",
    description: "Adds the widget.",
    sourceRefName: "refs/heads/feature/widget",
    targetRefName: "refs/heads/main",
    mergeStatus: "succeeded",
    isDraft: false,
    lastMergeSourceCommit: { commitId: HEAD },
    lastMergeTargetCommit: { commitId: OTHER },
    reviewers: [],
    labels: [{ id: "1abe1000-0000-4000-8000-000000000006", name: "bot", active: true }],
    ...overrides,
  };
}

/** A thread shaped like the documented `GitPullRequestCommentThread`. */
export function wireThread(
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    publishedDate: "2026-03-01T11:00:00Z",
    lastUpdatedDate: "2026-03-01T11:00:00Z",
    status: "active",
    threadContext: null,
    isDeleted: false,
    comments: [
      {
        id: 1,
        parentCommentId: 0,
        author: BOB,
        content: "Please rename this.",
        publishedDate: "2026-03-01T11:00:00Z",
        lastUpdatedDate: "2026-03-01T11:00:00Z",
        commentType: "text",
      },
    ],
    ...overrides,
  };
}

/** A context over a stub transport with small page limits, so truncation is cheap to reach. */
export function stubContext(
  transport: HttpTransport,
  limits: { pageSize?: number; maxPages?: number } = {},
): AdoContext {
  return {
    client: new AdoClient(transport, {
      limits,
      now: () => new Date("2026-03-01T12:00:00Z"),
    }),
    forgeId: "ado",
    instance: "https://ado.example",
    loginSource: "unique-name",
  };
}

/** Wraps items in the service's list envelope. */
export function listBody(items: readonly unknown[]): { json: unknown } {
  return { json: { value: items, count: items.length } };
}

/** Runs a promise that must reject and returns what it rejected with. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}
