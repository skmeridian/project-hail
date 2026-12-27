import { execFileSync } from "node:child_process";

import type { Origin } from "../../workspace/support/harness.js";
import type { FakeGitHubWorld, ReceiveControl, Received } from "./fakeGitHub.js";
import { WidgetHost } from "./widgetHost.js";

const SLUG = "octo-org/widgets";
const ISSUE = `/repos/${SLUG}/issues/7`;
const PULL = `/repos/${SLUG}/pulls/7`;
const WHEN = "2026-01-02T03:00:00Z";
const MERGED_AT = "2026-01-02T04:00:00Z";
const BOT = { login: "hail-bot", id: 4000, type: "Bot" };

/** One comment the host kept, in the shape both APIs can return. */
interface KeptComment {
  readonly id: number;
  readonly body: string;
  readonly login: string;
  readonly userId: number;
  readonly type: string;
  /** When it was written, to the second, as the code host reports it. */
  readonly at: string;
}

/**
 * The same pull request as {@link WidgetHost}, except writes are applied and
 * the next read shows them. A host that knows no write stays the default for
 * the shadow tests: this one is only what a live test asks for.
 */
export class LiveHost implements FakeGitHubWorld {
  readonly acceptPush = true;
  /** The next comment post is stored and the socket is then closed. */
  dropNextComment = false;
  /** The next merge is done and the socket is then closed, so the answer is lost. */
  dropNextMerge = false;
  /** Merges that were applied, in order, including one whose answer was dropped. */
  readonly merges: { sha: string; method: string; commit: string }[] = [];
  private comments: KeptComment[] = [];
  private nextId = 9001;
  private lastAt = 0;
  private shownHead: string | undefined;
  /** Called once the host has a pushed commit, before the pusher can have read the answer. */
  onPushed: (() => void) | undefined;
  private readonly labels = ["bot"];

  private constructor(readonly host: WidgetHost) {}

  static async open(origin: Origin, widget = 1): Promise<LiveHost> {
    return new LiveHost(await WidgetHost.open(origin, widget));
  }

  get gitDir(): string {
    return this.host.gitDir;
  }

  /** A comment anyone could have written, shown on the next list. */
  say(body: string, userId = 101, login = "alice"): void {
    this.keep({ id: this.nextId, body, login, userId, type: "User", at: this.now(1000) });
    this.nextId += 1;
  }

  onGitWrite(): void {
    const before = this.shownHead;
    this.host.alignPullRef();
    this.shownHead = this.host.head;
    if (before !== undefined && before !== this.shownHead) this.onPushed?.();
  }

  rest(path: string, accept: string): unknown {
    const comment = /^\/repos\/octo-org\/widgets\/issues\/comments\/(\d+)$/u.exec(path);
    if (comment !== null) {
      const found = this.comments.find((one) => String(one.id) === comment[1]);
      return found === undefined ? undefined : this.restComment(found);
    }
    const compare = /^\/repos\/octo-org\/widgets\/compare\/[^/]+$/u.exec(path);
    if (compare !== null) return { behind_by: 0, ahead_by: 1, status: "ahead" };
    return this.host.rest(path, accept);
  }

  graphql(query: string): unknown {
    // No live case needs a mutation yet. One that arrives is on the list of unknown requests.
    return /^\s*mutation\b/u.test(query) ? undefined : this.host.graphql(query);
  }

  receive(method: string, path: string, body: unknown, ctl: ReceiveControl): Received | undefined {
    const record = isRecord(body) ? body : {};
    if (method === "POST" && path === `${ISSUE}/comments`) {
      const text = typeof record["body"] === "string" ? record["body"] : "";
      const kept = this.keep({
        id: this.nextId,
        body: text,
        login: BOT.login,
        userId: BOT.id,
        type: "Bot",
        at: this.now(0),
      });
      this.nextId += 1;
      if (this.dropNextComment) {
        this.dropNextComment = false;
        ctl.drop();
      }
      return { status: 201, body: this.restComment(kept) };
    }
    if (method === "PUT" && path === `${PULL}/merge`) {
      const sha = typeof record["sha"] === "string" ? record["sha"] : "";
      const mergeMethod =
        typeof record["merge_method"] === "string" ? record["merge_method"] : "squash";
      if (sha !== this.host.head) {
        return { status: 409, body: { message: "Head sha does not match", sha: this.host.head } };
      }
      const title = typeof record["commit_title"] === "string" ? record["commit_title"] : "Merge";
      const message =
        typeof record["commit_message"] === "string" ? record["commit_message"] : title;
      const commit = this.mergeCommit(mergeMethod, sha, message);
      this.host.mergedAt = MERGED_AT;
      this.merges.push({ sha, method: mergeMethod, commit });
      if (this.dropNextMerge) {
        this.dropNextMerge = false;
        ctl.drop();
      }
      return {
        status: 200,
        body: { sha: commit, merged: true, message: "Pull Request successfully merged" },
      };
    }
    if (method === "PUT" && path === `${PULL}/update-branch`) {
      return { status: 422, body: { message: "There are no new commits on the base branch." } };
    }
    if (method === "POST" && path === `${ISSUE}/labels`) {
      const names = Array.isArray(record["labels"]) ? record["labels"] : [];
      for (const name of names) if (typeof name === "string") this.labels.push(name);
      return { status: 200, body: this.labels.map((name) => ({ name })) };
    }
    if (method === "DELETE" && path.startsWith(`${ISSUE}/labels/`)) {
      return { status: 200, body: this.labels.map((name) => ({ name })) };
    }
    if (method === "POST" && path === `${PULL}/reviews`) {
      return {
        status: 200,
        body: {
          id: this.nextId++,
          state: typeof record["event"] === "string" ? record["event"] : "COMMENTED",
          body: typeof record["body"] === "string" ? record["body"] : "",
          commit_id: this.host.head,
          submitted_at: WHEN,
          user: BOT,
        },
      };
    }
    if (method === "POST" && path === `${PULL}/requested_reviewers`) {
      return { status: 200, body: { requested_reviewers: [] } };
    }
    if (method === "POST" && path === `/repos/${SLUG}/check-runs`) {
      return {
        status: 201,
        body: {
          id: this.nextId++,
          name: typeof record["name"] === "string" ? record["name"] : "hail/review",
          head_sha: typeof record["head_sha"] === "string" ? record["head_sha"] : this.host.head,
          status: "completed",
          conclusion: typeof record["conclusion"] === "string" ? record["conclusion"] : "success",
          started_at: WHEN,
          completed_at: WHEN,
        },
      };
    }
    if (method === "PATCH" && path === PULL) return { status: 200, body: this.host.rest(PULL, "") };
    return undefined;
  }

  /** The time now, never before the last comment. A person writes at least `after` milliseconds later. */
  private now(after: number): string {
    this.lastAt = Math.max(Math.floor(Date.now() / 1000) * 1000, this.lastAt + after);
    return new Date(this.lastAt).toISOString().replace(".000Z", "Z");
  }

  private keep(comment: KeptComment): KeptComment {
    this.comments.push(comment);
    this.host.updatedAt = comment.at;
    this.host.comments.push({
      fullDatabaseId: String(comment.id),
      databaseId: comment.id,
      body: comment.body,
      createdAt: comment.at,
      updatedAt: comment.at,
      lastEditedAt: null,
      isMinimized: false,
      author: {
        __typename: comment.type === "Bot" ? "Bot" : "User",
        login: comment.login,
        databaseId: comment.userId,
      },
      editor: null,
    });
    return comment;
  }

  private restComment(comment: KeptComment): Record<string, unknown> {
    return {
      id: comment.id,
      body: comment.body,
      created_at: comment.at,
      updated_at: comment.at,
      user: { login: comment.login, id: comment.userId, type: comment.type },
    };
  }

  /** A real commit on `main`. A squash has one parent; a merge has two; a rebase moves `main` to the head. */
  private mergeCommit(method: string, head: string, message: string): string {
    const main = this.git("rev-parse", "refs/heads/main");
    if (method === "rebase") {
      this.git("update-ref", "refs/heads/main", head);
      return head;
    }
    const tree = this.git("rev-parse", `${head}^{tree}`);
    const parents = method === "merge" ? ["-p", main, "-p", head] : ["-p", main];
    const commit = this.git("commit-tree", tree, ...parents, "-m", message);
    this.git("update-ref", "refs/heads/main", commit);
    return commit;
  }

  private git(...args: string[]): string {
    return execFileSync("git", ["--git-dir", this.gitDir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "hail-bot",
        GIT_AUTHOR_EMAIL: "bot@example.com",
        GIT_COMMITTER_NAME: "hail-bot",
        GIT_COMMITTER_EMAIL: "bot@example.com",
      },
    }).trim();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
