import { execFileSync } from "node:child_process";

import type { Origin } from "../../workspace/support/harness.js";
import { NOT_THERE } from "./fakeGitHub.js";
import type { FakeGitHubWorld, ReceiveControl, Received } from "./fakeGitHub.js";

const SLUG = "octo-org/widgets";
const REPO = `/repos/${SLUG}`;
const ISSUE = 12;
const PULL = 13;
const ZEROS = "0".repeat(40);
const PAGE = { hasNextPage: false, endCursor: null };

interface Account {
  readonly login: string;
  readonly id: number;
  readonly type: "User" | "Bot";
}
export const ALICE: Account = { login: "alice", id: 101, type: "User" };
export const BOB: Account = { login: "bob", id: 202, type: "User" };
const BOT: Account = { login: "hail-bot", id: 4000, type: "Bot" };

interface Comment {
  readonly id: number;
  readonly body: string;
  readonly by: Account;
  readonly at: string;
}

/** What the code host keeps about an issue, and about a pull request in the same way. */
class Thread {
  readonly labels: string[] = [];
  readonly events: { kind: string; label: string; by: Account; at: string }[] = [];
  readonly comments: Comment[] = [];

  constructor(
    readonly number: number,
    readonly title: string,
    readonly body: string,
    readonly by: Account,
    readonly createdAt: string,
  ) {}

  label(name: string, by: Account, at: string): void {
    if (this.labels.includes(name)) return;
    this.labels.push(name);
    this.events.push({ kind: "LabeledEvent", label: name, by, at });
  }
}

const actor = (by: Account) => ({ __typename: by.type, login: by.login, databaseId: by.id });

/**
 * One repository with one issue and, once Hail opens it, one pull request.
 * Every write is applied and the next read shows it. The branches are those of
 * a real git repository.
 */
export class IssueHost implements FakeGitHubWorld {
  readonly acceptPush = true;
  readonly gitDir: string;
  readonly issue: Thread;
  pull: Thread | null = null;
  issueClosed = false;
  mergedAt: string | null = null;
  /** Branches that were pushed, with who made each change. */
  readonly changes: { ref: string; before: string; after: string; at: string }[] = [];
  /** The next pull request is created, or the next merge is done, and the answer is then lost. */
  dropNext: "pull" | "merge" | null = null;
  /** Told after each write was applied and before its answer goes out. */
  onWritten: (() => void) | null = null;
  private branch = "";
  private mergeCommit: string | null = null;
  private nextId = 9001;

  constructor(origin: Origin, labeler: Account = ALICE) {
    this.gitDir = origin.url;
    const opened = this.now(-3_600_000);
    this.issue = new Thread(
      ISSUE,
      "Give the widget its value",
      "The widget has no value yet. It has to be 2.",
      ALICE,
      opened,
    );
    this.issue.label("bot:build", labeler, this.now(-1_800_000));
  }

  /** The branches that Hail made and that are still there. */
  branches(): string[] {
    return this.git("for-each-ref", "--format=%(refname:short)", "refs/heads/hail/")
      .split("\n")
      .filter((name) => name !== "");
  }

  onGitWrite(): void {
    for (const ref of this.branches()) {
      const after = this.git("rev-parse", `refs/heads/${ref}`);
      const before = this.changes.findLast((change) => change.ref === ref)?.after ?? ZEROS;
      if (before !== after) this.changes.push({ ref, before, after, at: this.now() });
      if (ref === this.branch) this.git("update-ref", `refs/pull/${String(PULL)}/head`, after);
    }
    this.onWritten?.();
  }

  rest(path: string, accept: string, query: URLSearchParams): unknown {
    if (!path.startsWith(REPO)) return undefined;
    const rest = path.slice(REPO.length);
    switch (rest) {
      case "":
        return { id: 11, full_name: SLUG, default_branch: "main" };
      case "/git/ref/heads/main":
        return { ref: "refs/heads/main", object: { sha: this.main() } };
      // Nothing is required by a rule of the code host.
      case "/branches/main":
        return { name: "main", protected: false };
      case "/rules/branches/main":
        return [];
      case "/actions/runs":
        return { total_count: 0, workflow_runs: [] };
      case "/issues":
        return this.issueClosed ? [] : [this.issueJson(this.issue)];
      case "/pulls":
        return this.pull === null || this.mergedAt !== null ? [] : [this.pullJson(this.pull)];
      case "/activity":
        return this.changes
          .map((change, index) => ({
            id: index + 1,
            ref: `refs/heads/${change.ref}`,
            activity_type: change.before === ZEROS ? "branch_creation" : "push",
            actor: BOT,
            before: change.before,
            after: change.after,
            timestamp: change.at,
          }))
          .reverse();
    }
    const ref = /^\/git\/ref\/heads\/(.+)$/u.exec(rest);
    if (ref !== null) {
      const name = decodeURIComponent(ref[1] ?? "");
      const last = this.changes.findLast((change) => change.ref === name);
      if (last === undefined) return NOT_THERE;
      return { ref: `refs/heads/${name}`, object: { sha: last.after } };
    }
    const commit = /^\/commits\/([0-9a-f]{40})\/(check-runs|statuses)$/u.exec(rest);
    if (commit !== null) return commit[2] === "statuses" ? [] : this.checkRuns(commit[1] ?? "");
    const file = /^\/contents\/(.+)$/u.exec(rest);
    if (file !== null) return this.file(decodeURIComponent(file[1] ?? ""), query.get("ref") ?? "");
    const object = /^\/git\/commits\/([0-9a-f]{40})$/u.exec(rest);
    if (object !== null) return { sha: object[1] };
    const compare = /^\/compare\/(.+)\.\.\.(.+)$/u.exec(rest);
    if (compare !== null) return this.compare(compare[1] ?? "", compare[2] ?? "");
    const comment = /^\/issues\/comments\/(\d+)$/u.exec(rest);
    if (comment !== null) {
      const found = [this.issue, this.pull]
        .flatMap((thread) => thread?.comments ?? [])
        .find((one) => String(one.id) === comment[1]);
      return found === undefined ? undefined : this.commentJson(found);
    }
    const [, kind, number, what] = /^\/(issues|pulls)\/(\d+)(\/.*)?$/u.exec(rest) ?? [];
    const thread = this.thread(Number(number));
    if (thread === null) return undefined;
    if (kind === "issues") {
      if (what === undefined) return this.issueJson(thread);
      if (what === "/comments") return thread.comments.map((one) => this.commentJson(one));
      if (what === "/labels") return thread.labels.map((name) => ({ name }));
      return undefined;
    }
    if (thread !== this.pull) return undefined;
    const range = `main...${this.head()}`;
    if (what === undefined) {
      return accept.includes("diff") ? `${this.git("diff", range)}\n` : this.pullJson(thread);
    }
    if (what === "/reviews") return [];
    if (what === "/files") {
      return this.files().map((file) => ({
        ...file,
        status: this.isNew(file.filename) ? "added" : "modified",
        changes: file.additions + file.deletions,
        patch: this.git("diff", range, "--", file.filename).replace(/^[^]*?(?=^@@)/mu, ""),
      }));
    }
    if (what === "/commits") {
      return this.git("rev-list", "--reverse", `main..${this.head()}`)
        .split("\n")
        .map((sha) => ({
          ...{ sha, author: BOT, committer: BOT },
          parents: [{ sha: this.git("rev-parse", `${sha}^`) }],
          commit: { message: "invented", verification: { verified: true } },
        }));
    }
    return undefined;
  }

  graphql(query: string, variables: Readonly<Record<string, unknown>>): unknown {
    // No case needs a mutation. One that arrives is on the list of unknown requests.
    if (/^\s*mutation\b/u.test(query)) return undefined;
    const thread = this.thread(Number(variables["number"]));
    if (thread === null) return undefined;
    const text = { author: actor(thread.by), editor: null, lastEditedAt: null };
    const shared = {
      ...text,
      userContentEdits: { totalCount: 0, pageInfo: PAGE, nodes: [] },
      timelineItems: {
        pageInfo: PAGE,
        nodes: query.includes("LABELED_EVENT")
          ? thread.events.map((event) => ({
              ...{ __typename: event.kind, createdAt: event.at },
              ...{ actor: actor(event.by), label: { name: event.label } },
            }))
          : [],
      },
      comments: { pageInfo: PAGE, nodes: thread.comments.map((one) => this.commentNode(one)) },
      labels: { pageInfo: PAGE, nodes: thread.labels.map((name) => ({ name })) },
    };
    const wanted: unknown[] = Array.isArray(variables["comments"]) ? variables["comments"] : [];
    return {
      repository: {
        issue: thread === this.issue ? shared : null,
        issueOrPullRequest: {
          __typename: thread === this.issue ? "Issue" : "PullRequest",
          ...shared,
        },
        pullRequest: thread === this.pull ? this.pullNode(thread, shared) : null,
      },
      nodes: thread.comments
        .filter((one) => wanted.includes(nodeId(one)))
        .map((one) => this.commentNode(one)),
    };
  }

  receive(method: string, path: string, body: unknown, ctl: ReceiveControl): Received | undefined {
    const answer = this.write(method, path, body, ctl);
    this.onWritten?.();
    return answer;
  }

  private write(
    method: string,
    path: string,
    body: unknown,
    ctl: ReceiveControl,
  ): Received | undefined {
    const sent = isRecord(body) ? body : {};
    const rest = path.startsWith(REPO) ? path.slice(REPO.length) : "";
    if (method === "POST" && rest === "/pulls") return this.openPull(sent, ctl);
    if (method === "PUT" && rest === `/pulls/${String(PULL)}/merge`) return this.merge(sent, ctl);
    const [, number, what] = /^\/issues\/(\d+)\/(labels|comments)$/u.exec(rest) ?? [];
    const thread = this.thread(Number(number));
    if (method !== "POST" || thread === null) return undefined;
    if (what === "labels") {
      const names: unknown[] = Array.isArray(sent["labels"]) ? sent["labels"] : [];
      for (const name of names) {
        if (typeof name === "string") thread.label(name, BOT, this.now());
      }
      return { status: 200, body: thread.labels.map((name) => ({ name })) };
    }
    const comment = { id: this.nextId++, body: textOf(sent, "body"), by: BOT, at: this.now() };
    thread.comments.push(comment);
    return { status: 201, body: this.commentJson(comment) };
  }

  private openPull(sent: Record<string, unknown>, ctl: ReceiveControl): Received {
    const branch = textOf(sent, "head").split(":").at(-1) ?? "";
    if (this.pull !== null || !this.branches().includes(branch)) {
      return { status: 422, body: { message: "Validation Failed" } };
    }
    this.branch = branch;
    this.pull = new Thread(PULL, textOf(sent, "title"), textOf(sent, "body"), BOT, this.now());
    this.git("update-ref", `refs/pull/${String(PULL)}/head`, this.head());
    this.lose("pull", ctl);
    return { status: 201, body: this.pullJson(this.pull) };
  }

  private merge(sent: Record<string, unknown>, ctl: ReceiveControl): Received {
    const head = this.head();
    if (textOf(sent, "sha") !== head || this.mergedAt !== null) {
      return { status: 409, body: { message: "Head sha does not match" } };
    }
    const commit = this.git(
      ...["commit-tree", `${head}^{tree}`, "-p", this.main()],
      ...["-m", textOf(sent, "commit_title") || "Merge"],
    );
    this.git("update-ref", "refs/heads/main", commit);
    this.mergeCommit = commit;
    this.mergedAt = this.now();
    // The code host closes the issue that the description names.
    this.issueClosed = this.closing().length > 0;
    this.lose("merge", ctl);
    return { status: 200, body: { sha: commit, merged: true, message: "merged" } };
  }

  private lose(what: "pull" | "merge", ctl: ReceiveControl): void {
    if (this.dropNext !== what) return;
    this.dropNext = null;
    ctl.drop();
  }

  private closing(): number[] {
    return new RegExp(`\\bcloses #${String(ISSUE)}\\b`, "iu").test(this.pull?.body ?? "")
      ? [ISSUE]
      : [];
  }

  private thread(number: number): Thread | null {
    if (number === ISSUE) return this.issue;
    return number === PULL ? this.pull : null;
  }

  private head(): string {
    return this.git("rev-parse", `refs/heads/${this.branch}`);
  }

  private main(): string {
    return this.git("rev-parse", "refs/heads/main");
  }

  /** Where the pull request left the default branch. It stays after the merge. */
  private base(): string {
    return this.mergeCommit === null ? this.main() : this.git("rev-parse", `${this.mergeCommit}^`);
  }

  private files(): { filename: string; additions: number; deletions: number }[] {
    return this.git("diff", "--numstat", `${this.base()}...${this.head()}`)
      .split("\n")
      .map((line) => {
        const [added = "0", removed = "0", filename = ""] = line.split("\t");
        return { filename, additions: Number(added), deletions: Number(removed) };
      });
  }

  private file(name: string, ref: string): unknown {
    if (this.git("ls-tree", "--name-only", ref, "--", name) === "") return NOT_THERE;
    const content = execFileSync("git", ["--git-dir", this.gitDir, "show", `${ref}:${name}`]);
    return {
      ...{ type: "file", encoding: "base64", size: content.length },
      content: content.toString("base64"),
    };
  }

  private isNew(file: string): boolean {
    return this.git("ls-tree", "--name-only", this.base(), "--", file) === "";
  }

  private compare(from: string, to: string): unknown {
    const [behind = "0", ahead = "0"] = this.git(
      ...["rev-list", "--left-right", "--count"],
      `${decodeURIComponent(from)}...${decodeURIComponent(to)}`,
    ).split("\t");
    const counts = { ahead_by: Number(ahead), behind_by: Number(behind) };
    const status = counts.behind_by === 0 ? (counts.ahead_by === 0 ? "identical" : "ahead") : "";
    return { ...counts, status: status || (counts.ahead_by === 0 ? "behind" : "diverged") };
  }

  private checkRuns(sha: string): unknown {
    const run = {
      ...{ id: 1, name: "build", head_sha: sha, status: "completed", conclusion: "success" },
      ...{ started_at: this.issue.createdAt, completed_at: this.issue.createdAt },
      ...{ app: { id: 4242, slug: "example-build", name: "build" }, check_suite: { id: 101 } },
    };
    return { total_count: 1, check_runs: [run] };
  }

  private updatedAt(thread: Thread): string {
    return [thread.createdAt, ...[...thread.comments, ...thread.events].map((one) => one.at)]
      .sort()
      .at(-1) as string;
  }

  private issueJson(thread: Thread): Record<string, unknown> {
    const closed = thread === this.issue ? this.issueClosed : this.mergedAt !== null;
    return {
      ...{ number: thread.number, title: thread.title, body: thread.body, user: thread.by },
      ...{ state: closed ? "closed" : "open", labels: thread.labels.map((name) => ({ name })) },
      ...{ created_at: thread.createdAt, updated_at: this.updatedAt(thread) },
      ...(thread === this.issue ? {} : { pull_request: {} }),
    };
  }

  private pullJson(thread: Thread): Record<string, unknown> {
    const repo = { full_name: SLUG, id: 11 };
    const files = this.files();
    const sum = (key: "additions" | "deletions") => files.reduce((all, file) => all + file[key], 0);
    return {
      ...this.issueJson(thread),
      ...{ node_id: "PR_node13", draft: false, requested_reviewers: [], auto_merge: null },
      ...{ maintainer_can_modify: false, mergeable: true, mergeable_state: "clean" },
      html_url: `https://forge.example/${SLUG}/pull/${String(PULL)}`,
      head: { ref: this.branch, sha: this.head(), repo },
      base: { ref: "main", sha: this.main(), repo },
      ...{ changed_files: files.length, additions: sum("additions"), deletions: sum("deletions") },
      ...{ merged_at: this.mergedAt, closed_at: this.mergedAt, merged: this.mergedAt !== null },
      merge_commit_sha: this.mergeCommit,
    };
  }

  private pullNode(thread: Thread, shared: Record<string, unknown>): Record<string, unknown> {
    return {
      ...shared,
      ...{ id: "PR_node13", headRefOid: this.head(), body: thread.body },
      ...{ isDraft: false, isInMergeQueue: false, mergeable: "MERGEABLE" },
      ...{ mergeStateStatus: "CLEAN", reviewDecision: null },
      latestOpinionatedReviews: { pageInfo: PAGE, nodes: [] },
      reviewThreads: { pageInfo: PAGE, nodes: [] },
      closingIssuesReferences: {
        pageInfo: PAGE,
        nodes: this.closing().map((number) => ({ number, repository: { nameWithOwner: SLUG } })),
      },
    };
  }

  private commentJson(comment: Comment): Record<string, unknown> {
    return {
      ...{ id: comment.id, node_id: nodeId(comment), body: comment.body, user: comment.by },
      ...{ created_at: comment.at, updated_at: comment.at },
    };
  }

  private commentNode(comment: Comment): Record<string, unknown> {
    return {
      ...{ fullDatabaseId: String(comment.id), databaseId: comment.id, body: comment.body },
      ...{ createdAt: comment.at, updatedAt: comment.at, lastEditedAt: null },
      ...{ isMinimized: false, author: actor(comment.by), editor: null },
    };
  }

  /** To the second, as the code host reports it. */
  private now(shift = 0): string {
    return new Date(Date.now() + shift).toISOString().replace(/\.\d{3}Z$/u, "Z");
  }

  private git(...args: string[]): string {
    return execFileSync("git", ["--git-dir", this.gitDir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...{ GIT_AUTHOR_NAME: BOT.login, GIT_AUTHOR_EMAIL: "bot@example.com" },
        ...{ GIT_COMMITTER_NAME: BOT.login, GIT_COMMITTER_EMAIL: "bot@example.com" },
      },
    }).trim();
  }
}

const nodeId = (comment: Comment): string => `IC_node${String(comment.id)}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}
