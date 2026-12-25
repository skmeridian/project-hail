import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";
import { giteaErrorFor } from "../../../src/forge/gitea/errors.js";
import { CONFORMANCE } from "../conformance.js";
import type { ConformanceFailure } from "../conformance.js";

interface StubComment {
  readonly id: number;
  readonly login: string;
  readonly body: string;
}
interface StubReviewComment {
  readonly id: number;
  readonly reviewId: number;
  readonly login: string;
  readonly path: string;
  readonly line: number;
  readonly body: string;
  resolver: string | null;
}
interface StubReview {
  readonly id: number;
  readonly login: string;
  readonly state: string;
  readonly commit: string;
}
interface StubPull {
  readonly number: number;
  title: string;
  readonly body: string;
  readonly login: string;
  readonly headBranch: string;
  readonly headSha: string;
  state: "open" | "closed";
  merged: boolean;
}

const BOT = "hail-bot";
const STATUSES: Readonly<Record<number, ConformanceFailure>> = {
  429: "rate_limited",
  503: "transient",
  403: "forbidden",
};
const time = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
/** Invented accounts: every user object the instance serves carries the account's numeric id. */
const ACCOUNT_IDS: Readonly<Record<string, number>> = { alice: 11, bob: 12, [BOT]: 13 };
export const account = (login: string): { id: number; login: string } => ({
  id: ACCOUNT_IDS[login] ?? 99,
  login,
});

/**
 * A small in-memory stand-in for a Gitea or Forgejo instance, speaking the
 * wire format of the API reference and serving the conformance world. Error
 * statuses become `HostError`s through the adapter's own status mapping, as
 * the real transport would produce them.
 *
 * Two behaviours are assumptions, because the references do not describe
 * them: a reply joins the conversation on the same file and line, and
 * resolving one comment resolves that whole conversation.
 */
export class GiteaStubServer implements HttpTransport {
  private readonly prefix = `/api/v1/repos/${CONFORMANCE.slug}`;
  private nextId = 100;
  private nextStatus: number | undefined;
  private truncate = false;
  private readonly labels = new Map<number, string>([[1, "bot"]]);
  private readonly prLabels = new Set<number>([1]);
  private readonly comments: StubComment[] = [];
  private readonly reviews: StubReview[] = [];
  private readonly reviewComments: StubReviewComment[] = [];
  private readonly pulls: StubPull[] = [
    {
      number: CONFORMANCE.open.number,
      title: CONFORMANCE.open.title,
      body: CONFORMANCE.open.body,
      login: CONFORMANCE.open.author,
      headBranch: CONFORMANCE.open.headBranch,
      headSha: CONFORMANCE.open.headSha,
      state: "open",
      merged: false,
    },
    {
      number: CONFORMANCE.closed.number,
      title: CONFORMANCE.closed.title,
      body: "",
      login: CONFORMANCE.closed.author,
      headBranch: CONFORMANCE.closed.headBranch,
      headSha: "d".repeat(40),
      state: "closed",
      merged: false,
    },
  ];

  constructor() {
    for (const comment of CONFORMANCE.open.comments) {
      this.comments.push({ id: this.id(), login: comment.author, body: comment.body });
    }
    for (const thread of CONFORMANCE.open.threads) {
      const review = this.addReview(thread.author, "COMMENT");
      this.reviewComments.push({
        id: this.id(),
        reviewId: review.id,
        login: thread.author,
        path: thread.path,
        line: thread.line,
        body: thread.body,
        resolver: thread.resolved ? "alice" : null,
      });
    }
  }

  /** Arranges the failure the conformance suite asks for. */
  failNext(failure: ConformanceFailure): void {
    if (failure === "truncated") this.truncate = true;
    else {
      this.nextStatus = Number(Object.entries(STATUSES).find((entry) => entry[1] === failure)?.[0]);
    }
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    try {
      return Promise.resolve(this.handle(request));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private id(): number {
    this.nextId += 1;
    return this.nextId;
  }

  private addReview(login: string, state: string): StubReview {
    const review = { id: this.id(), login, state, commit: CONFORMANCE.open.headSha };
    this.reviews.push(review);
    return review;
  }

  private fail(status: number, message: string): never {
    const error = giteaErrorFor(status, {}, message, new Date("2026-01-01T00:00:00Z"));
    throw error ?? new Error(`status ${String(status)} is not an error`);
  }

  private ok(json: unknown, status = 200): HttpResponse {
    return { status, headers: {}, json, text: "", notModified: false };
  }

  /** A paged list answer; when truncation is armed it promises an item that never arrives. */
  private page(items: readonly unknown[], query: URLSearchParams): HttpResponse {
    const first = (query.get("page") ?? "1") === "1";
    const total = items.length + (this.truncate ? 1 : 0);
    return {
      ...this.ok(first ? items : []),
      headers: { "x-total-count": String(total) },
    };
  }

  private pull(number: string | undefined): StubPull {
    const found = this.pulls.find((pull) => String(pull.number) === number);
    return found ?? this.fail(404, "pull request does not exist");
  }

  private pullWire(pull: StubPull): unknown {
    const open = pull.number === CONFORMANCE.open.number;
    return {
      id: 9000 + pull.number,
      number: pull.number,
      state: pull.state,
      draft: /^\s*(WIP:|\[WIP\])/iu.test(pull.title),
      title: pull.title,
      body: pull.body,
      user: account(pull.login),
      head: { ref: pull.headBranch, sha: pull.headSha, repo_id: 11 },
      base: { ref: CONFORMANCE.defaultBranch, sha: CONFORMANCE.baseSha, repo_id: 11 },
      labels: open ? [...this.prLabels].map((id) => ({ id, name: this.labels.get(id) })) : [],
      requested_reviewers: [],
      mergeable: pull.state === "open",
      merged: pull.merged,
      merge_commit_sha: pull.merged ? "e".repeat(40) : null,
      changed_files: open ? CONFORMANCE.open.files.length : 0,
      additions: 3,
      deletions: 1,
      updated_at: time(pull.number),
      html_url: `https://forge.example/${CONFORMANCE.slug}/pulls/${String(pull.number)}`,
    };
  }

  private commentWire(comment: StubComment): unknown {
    return {
      id: comment.id,
      user: account(comment.login),
      body: comment.body,
      created_at: time(comment.id),
      updated_at: time(comment.id),
    };
  }

  private handle(request: HttpRequest): HttpResponse {
    if (this.nextStatus !== undefined) {
      const status = this.nextStatus;
      this.nextStatus = undefined;
      this.fail(status, "injected failure");
    }
    const url = new URL(request.path ?? "", "https://forge.example");
    const query = url.searchParams;
    const body = (request.body ?? {}) as Readonly<Record<string, unknown>>;
    if (url.pathname === "/api/v1/user") return this.ok({ ...account(BOT), is_bot: true });
    if (!url.pathname.startsWith(this.prefix)) this.fail(404, "no such repository");
    const route = `${request.method} ${decodeURIComponent(url.pathname.slice(this.prefix.length))}`;
    let m: RegExpExecArray | null;

    if (route === "GET ") return this.ok({ id: 11, default_branch: CONFORMANCE.defaultBranch });
    if ((m = /^GET \/branches\/(.+)$/u.exec(route)) !== null) {
      const heads: Readonly<Record<string, string>> = {
        [CONFORMANCE.defaultBranch]: CONFORMANCE.baseSha,
        [CONFORMANCE.open.headBranch]: CONFORMANCE.open.headSha,
      };
      const head = heads[m[1] ?? ""];
      return head === undefined ? this.fail(404, "no branch") : this.ok({ commit: { id: head } });
    }
    if (route === "GET /pulls") {
      const state = query.get("state") ?? "open";
      const found = this.pulls.filter((pull) => state === "all" || pull.state === state);
      return this.page(found.map((pull) => this.pullWire(pull)).reverse(), query);
    }
    if ((m = /^GET \/pulls\/(\d+)$/u.exec(route)) !== null)
      return this.ok(this.pullWire(this.pull(m[1])));
    if ((m = /^PATCH \/pulls\/(\d+)$/u.exec(route)) !== null) {
      const pull = this.pull(m[1]);
      if (typeof body["title"] === "string") pull.title = body["title"];
      return this.ok(this.pullWire(pull), 201);
    }
    if ((m = /^GET \/pulls\/(\d+)\.diff$/u.exec(route)) !== null) {
      this.pull(m[1]);
      const text = CONFORMANCE.open.files
        .map((file) => `diff --git a/${file.path} b/${file.path}\n${file.patch}\n`)
        .join("");
      return { ...this.ok(undefined), text };
    }
    if ((m = /^GET \/pulls\/(\d+)\/files$/u.exec(route)) !== null) {
      this.pull(m[1]);
      const files = CONFORMANCE.open.files.map((file) => ({
        filename: file.path,
        status: file.status,
      }));
      return this.page(files, query);
    }
    if ((m = /^POST \/pulls\/(\d+)\/merge$/u.exec(route)) !== null) {
      const pull = this.pull(m[1]);
      if (pull.state !== "open") this.fail(405, "not open");
      if (body["head_commit_id"] !== pull.headSha) this.fail(409, "head out of date");
      pull.state = "closed";
      pull.merged = true;
      return this.ok(undefined);
    }
    if ((m = /^POST \/pulls\/(\d+)\/update$/u.exec(route)) !== null) {
      this.pull(m[1]);
      return this.ok(undefined);
    }
    if ((m = /^GET \/pulls\/(\d+)\/reviews$/u.exec(route)) !== null) {
      this.pull(m[1]);
      const reviews = this.reviews.map((review) => ({
        id: review.id,
        user: account(review.login),
        state: review.state,
        body: "",
        commit_id: review.commit,
        submitted_at: time(review.id),
        comments_count: this.reviewComments.filter((c) => c.reviewId === review.id).length,
      }));
      return this.page(reviews, query);
    }
    if ((m = /^POST \/pulls\/(\d+)\/reviews$/u.exec(route)) !== null) {
      this.pull(m[1]);
      const review = this.addReview(BOT, String(body["event"]));
      return this.ok({ id: review.id });
    }
    if ((m = /^GET \/pulls\/(\d+)\/reviews\/(\d+)\/comments$/u.exec(route)) !== null) {
      const reviewId = Number(m[2]);
      const comments = this.reviewComments
        .filter((comment) => comment.reviewId === reviewId)
        .map((comment) => ({
          id: comment.id,
          user: account(comment.login),
          body: comment.body,
          path: comment.path,
          position: comment.line,
          pull_request_review_id: comment.reviewId,
          created_at: time(comment.id),
          resolver: comment.resolver === null ? null : account(comment.resolver),
        }));
      return this.ok(comments);
    }
    if ((m = /^POST \/pulls\/(\d+)\/comments\/(\d+)\/replies$/u.exec(route)) !== null) {
      const parent = this.reviewComment(m[2]);
      const review = this.addReview(BOT, "COMMENT");
      const reply = { ...parent, id: this.id(), reviewId: review.id, login: BOT, resolver: null };
      this.reviewComments.push({ ...reply, body: String(body["body"]) });
      return this.ok({ id: reply.id }, 201);
    }
    if ((m = /^POST \/pulls\/comments\/(\d+)\/(resolve|unresolve)$/u.exec(route)) !== null) {
      const anchor = this.reviewComment(m[1]);
      for (const comment of this.reviewComments) {
        if (comment.path === anchor.path && comment.line === anchor.line) {
          comment.resolver = m[2] === "resolve" ? BOT : null;
        }
      }
      return this.ok(undefined, 204);
    }
    if ((m = /^GET \/issues\/(\d+)\/comments$/u.exec(route)) !== null) {
      this.pull(m[1]);
      return this.ok(this.comments.map((comment) => this.commentWire(comment)));
    }
    if ((m = /^POST \/issues\/(\d+)\/comments$/u.exec(route)) !== null) {
      this.pull(m[1]);
      const comment = { id: this.id(), login: BOT, body: String(body["body"]) };
      this.comments.push(comment);
      return this.ok(this.commentWire(comment), 201);
    }
    if ((m = /^GET \/issues\/comments\/(\d+)$/u.exec(route)) !== null) {
      const found = this.comments.find((comment) => String(comment.id) === m?.[1]);
      return found === undefined ? this.fail(404, "no comment") : this.ok(this.commentWire(found));
    }
    if ((m = /^GET \/issues\/(\d+)\/timeline$/u.exec(route)) !== null) {
      this.pull(m[1]);
      // The seeded label was added once, by the account the conformance world names.
      const entries = [...this.labels].slice(0, 1).map(([id, name]) => ({
        id: 500 + id,
        type: "label",
        body: "1",
        user: account(CONFORMANCE.open.labelAppliedBy),
        label: { id, name },
        created_at: time(0),
      }));
      return this.page(entries, query);
    }
    if ((m = /^GET \/issues\/(\d+)\/labels$/u.exec(route)) !== null) {
      this.pull(m[1]);
      return this.ok([...this.prLabels].map((id) => ({ id, name: this.labels.get(id) })));
    }
    if ((m = /^POST \/issues\/(\d+)\/labels$/u.exec(route)) !== null) {
      for (const name of body["labels"] as readonly string[]) {
        let id = [...this.labels].find((entry) => entry[1] === name)?.[0];
        if (id === undefined) {
          id = this.id();
          this.labels.set(id, name);
        }
        this.prLabels.add(id);
      }
      return this.ok([]);
    }
    if ((m = /^DELETE \/issues\/(\d+)\/labels\/(\d+)$/u.exec(route)) !== null) {
      if (!this.prLabels.delete(Number(m[2]))) this.fail(404, "label not set");
      return this.ok(undefined, 204);
    }
    if ((m = /^GET \/commits\/([0-9a-f]+)\/statuses$/u.exec(route)) !== null) {
      const atHead = m[1] === CONFORMANCE.open.headSha;
      const statuses = CONFORMANCE.open.checks.map((check, index) => ({
        id: index + 1,
        context: check.name,
        status: check.status === "completed" ? check.conclusion : "running",
        updated_at: time(index),
        creator: { id: 41, login: "ci" },
      }));
      return this.page(atHead ? statuses : [], query);
    }
    if ((m = /^GET \/commits\/([0-9a-f]+)\/status$/u.exec(route)) !== null) {
      return this.ok({ sha: m[1], state: "pending", statuses: [], total_count: 0 });
    }
    return this.fail(404, `no route for ${route}`);
  }

  private reviewComment(id: string | undefined): StubReviewComment {
    const found = this.reviewComments.find((comment) => String(comment.id) === id);
    return found ?? this.fail(404, "no review comment");
  }
}
