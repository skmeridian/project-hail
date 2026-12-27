import { randomUUID } from "node:crypto";

import { isValidRepoSlug } from "../../util/threadKey.js";
import { HostError, RateLimited } from "../types.js";
import type { HttpRequest, HttpResponse, HttpTransport, RepoRef, TokenProvider } from "../types.js";
import { DEFAULT_API_URL } from "./api.js";
import { createGitHubCodeHost } from "./host.js";
import type { GitHubCodeHost } from "./host.js";
import { UNPACED } from "./pacing.js";

/**
 * Live, read-only verification of the adapter: every read path is run once
 * against a real repository and reported as pass, fail or skip. It exists so
 * an operator can prove, with their own token, that the calls documented in
 * `docs/forges/github.md` still match what GitHub answers.
 *
 * Nothing here can change anything: the transport it uses refuses every
 * request that is not a GET or a GraphQL query.
 */

/** One line of the verification report. `detail` holds counts and shapes only, never repository content. */
export interface VerifyRow {
  readonly capability: string;
  readonly call: string;
  readonly result: "pass" | "fail" | "skip";
  readonly detail: string;
}

/** The subset of `fetch` the verification transport uses. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  headers: { forEach(callback: (value: string, key: string) => void): void };
  text(): Promise<string>;
}>;

function isReadOnly(request: HttpRequest, graphqlUrl: string): boolean {
  if (request.method === "GET") return true;
  if (request.method !== "POST" || request.url !== graphqlUrl) return false;
  const body = request.body;
  const query = typeof body === "object" && body !== null && "query" in body ? body.query : "";
  return typeof query === "string" && /^\s*query\b/u.test(query);
}

/**
 * A minimal transport for verification only. It sends GET requests and
 * GraphQL queries and refuses everything else before any network use, so the
 * verification cannot write even if the adapter had a bug. The token is sent
 * in the `Authorization` header and appears nowhere else.
 */
export function createReadOnlyTransport(options: {
  readonly fetch: FetchLike;
  readonly token: string;
  readonly graphqlUrl?: string;
}): HttpTransport {
  const graphqlUrl = options.graphqlUrl ?? `${DEFAULT_API_URL}/graphql`;
  return {
    async request(request: HttpRequest): Promise<HttpResponse> {
      const url = request.url;
      if (url === undefined || !isReadOnly(request, graphqlUrl)) {
        throw new HostError("unsupported", `verification is read-only: refused ${request.method}`);
      }
      const response = await options.fetch(url, {
        method: request.method,
        headers: {
          ...request.headers,
          authorization: `Bearer ${options.token}`,
          "user-agent": "hail-verify",
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      const text = await response.text();
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      let json: unknown;
      try {
        json = text === "" ? undefined : JSON.parse(text);
      } catch {
        json = undefined;
      }
      const { status } = response;
      const what = `HTTP ${String(status)} for ${request.method} ${new URL(url).pathname}`;
      if (status >= 500) throw new HostError("transient", what, status);
      if ((status === 403 || status === 429) && headers["x-ratelimit-remaining"] === "0") {
        const reset = Number(headers["x-ratelimit-reset"]) * 1000;
        throw new RateLimited(
          what,
          "primary",
          new Date(Number.isFinite(reset) ? reset : Date.now()),
        );
      }
      if (status === 404) throw new HostError("not_found", what, status);
      if (status === 401 || status === 403) throw new HostError("forbidden", what, status);
      if (status >= 400) throw new HostError("validation", what, status);
      return { status, headers, json, text, notModified: status === 304 };
    },
  };
}

/**
 * What the verification needs of a host. The write guard offers only the
 * shared contract, so a read that is GitHub's own may be missing behind it.
 */
export type VerifiableHost = Omit<GitHubCodeHost, "checks"> & {
  readonly checks: Omit<GitHubCodeHost["checks"], "atPullRequestHead"> &
    Partial<Pick<GitHubCodeHost["checks"], "atPullRequestHead">>;
};

type Step = readonly [capability: string, call: string, run: () => Promise<string>];

class Skip extends Error {}

/**
 * Runs every read path of the adapter once and returns one row per path.
 * A failure in one path does not stop the others. Paths that need data the
 * repository does not have (a comment to fetch, say) are reported as `skip`
 * with the reason, never as a pass.
 */
export async function verifyGitHubReads(
  host: VerifiableHost,
  repo: RepoRef,
  options: { readonly pr?: number } = {},
): Promise<VerifyRow[]> {
  const rows: VerifyRow[] = [];
  const step = async (...[capability, call, run]: Step): Promise<void> => {
    try {
      rows.push({ capability, call, result: "pass", detail: await run() });
    } catch (err) {
      const skipped = err instanceof Skip;
      const detail =
        err instanceof HostError
          ? `${err.kind}: ${err.message}`
          : err instanceof Error
            ? err.message
            : "error";
      rows.push({ capability, call, result: skipped ? "skip" : "fail", detail });
    }
  };
  const count = (items: readonly unknown[], noun: string): string =>
    `${String(items.length)} ${noun}`;

  let defaultBranch = "";
  await step("repo.defaultBranch", "GET /repos/{owner}/{repo}", async () => {
    defaultBranch = await host.repo.defaultBranch(repo);
    return "read";
  });
  await step("repo.branchHead", "GET /repos/{owner}/{repo}/git/ref/heads/{branch}", async () => {
    const sha = await host.repo.branchHead(repo, defaultBranch);
    if (sha === null) throw new Error("the default branch has no head");
    return `${String(sha.length)}-character commit id`;
  });
  await step(
    "repo.branchHead (missing)",
    "GET /repos/{owner}/{repo}/git/ref/heads/{branch}",
    async () => {
      const sha = await host.repo.branchHead(repo, `hail-verify/${randomUUID()}`);
      if (sha !== null) throw new Error("a missing branch did not read as null");
      return "null";
    },
  );
  await step("repo.fileAt", "GET /repos/{owner}/{repo}/contents/{path}", async () => {
    const at = await host.repo.branchHead(repo, defaultBranch);
    if (at === null || host.repo.fileAt === undefined) throw new Error("nothing to read a file at");
    const missing = await host.repo.fileAt(repo, `hail-verify/${randomUUID()}`, at, 1);
    if (missing !== null) throw new Error("a missing file did not read as null");
    const readme = await host.repo.fileAt(repo, "README.md", at, 1_000_000);
    return `null for a missing file; README.md: ${readme?.kind ?? "none"}`;
  });
  await step("mergeQueue.builtOn", "GET /repos/{owner}/{repo}/git/commits/{sha}", async () => {
    const at = await host.repo.branchHead(repo, defaultBranch);
    if (at === null) throw new Error("no commit to read the parent of");
    return (await host.mergeQueue.builtOn(repo, at)) === null ? "no parent" : "one commit id";
  });
  await step("identity.whoami", "GraphQL query viewer", async () => {
    const me = await host.identity.whoami("bot", repo);
    if (!host.identity.isSelf(me.login)) throw new Error("whoami is not recognised as self");
    return me.isBot === true ? "bot account" : "user account";
  });
  await step("identity.rateBudget", "GET /rate_limit", async () =>
    count(await host.identity.rateBudget(repo), "buckets"),
  );

  let number = options.pr;
  await step("prs.list (all)", "GET /repos/{owner}/{repo}/pulls", async () => {
    const all = await host.prs.list(repo, { state: "all" });
    number ??= all[0]?.ref.number;
    return count(all, "pull requests");
  });
  await step("prs.list (open)", "GET /repos/{owner}/{repo}/pulls", async () =>
    count(await host.prs.list(repo), "open"),
  );
  await step("prs.list (merged, updatedSince)", "GET /repos/{owner}/{repo}/pulls", async () => {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    return count(
      await host.prs.list(repo, { state: "merged", updatedSince: since }),
      "merged in 7 days",
    );
  });

  const pr = { repo, number: number ?? 0 };
  const target = { kind: "pr", ...pr } as const;
  const needPr = (): void => {
    if (number === undefined) throw new Skip("the repository has no pull request");
  };
  let headSha = "";
  let changedFiles = -1;
  let firstCommentId: string | undefined;
  let firstLabel: string | undefined;

  const prSteps: Step[] = [
    [
      "prs.get",
      "GET /repos/{owner}/{repo}/pulls/{n}",
      async () => {
        const pull = await host.prs.get(pr);
        headSha = pull.headSha;
        firstLabel = pull.labels[0];
        return `state ${pull.state}, ${count(pull.labels, "labels")}`;
      },
    ],
    [
      "prs.mergeability",
      "GraphQL query pullRequest { mergeable mergeStateStatus }",
      async () => {
        const state = await host.prs.mergeability(pr);
        return `conflicts ${state.conflicts}, verdict ${state.hostVerdict ?? "-"}, in queue ${String(state.inMergeQueue)}`;
      },
    ],
    [
      "prs.size",
      "GET /repos/{owner}/{repo}/pulls/{n}",
      async () => {
        changedFiles = (await host.prs.size(pr)).changedFiles;
        return `${String(changedFiles)} changed files`;
      },
    ],
    [
      "prs.files",
      "GET /repos/{owner}/{repo}/pulls/{n}/files",
      async () => {
        const files = await host.prs.files(pr);
        if (files.length !== changedFiles) throw new Error("the file list disagrees with the size");
        return count(files, "files");
      },
    ],
    [
      "prs.commits",
      "GET /repos/{owner}/{repo}/pulls/{n}/commits",
      async () => {
        // Throws when the list is cut or does not end at the head.
        const commits = await host.prs.commits(await host.prs.get(pr));
        return count(commits, "commits");
      },
    ],
    [
      "prs.diff",
      "GET /repos/{owner}/{repo}/pulls/{n} (diff media type)",
      async () => `${String((await host.prs.diff(pr)).length)} characters`,
    ],
    [
      "comments.list",
      "GraphQL query issueOrPullRequest { comments }",
      async () => {
        const comments = await host.comments.list(target);
        firstCommentId = comments[0]?.id;
        return count(comments, "comments");
      },
    ],
    [
      "comments.get",
      "GET /repos/{owner}/{repo}/issues/comments/{id} + GraphQL node",
      async () => {
        if (firstCommentId === undefined) throw new Skip("the pull request has no comment");
        const comment = await host.comments.get(repo, firstCommentId);
        if (comment === null) throw new Error("a listed comment could not be read");
        return `minimized ${String(comment.minimized)}, last editor ${comment.lastEditor === null ? "unknown" : "known"}`;
      },
    ],
    [
      "comments.get (missing)",
      "GET /repos/{owner}/{repo}/issues/comments/{id}",
      async () => {
        if ((await host.comments.get(repo, "1")) !== null)
          throw new Error("a missing comment did not read as null");
        return "null";
      },
    ],
    [
      "labels.list",
      "GET /repos/{owner}/{repo}/issues/{n}/labels",
      async () => count(await host.labels.list(target), "labels"),
    ],
    [
      "reviews.list",
      "GET /repos/{owner}/{repo}/pulls/{n}/reviews",
      async () => count(await host.reviews.list(pr), "reviews"),
    ],
    [
      "reviews.texts",
      "GraphQL query pullRequest { reviews { body lastEditedAt editor } }",
      async () => count((await host.reviews.texts?.(pr)) ?? [], "review texts"),
    ],
    [
      "reviews.dismissals",
      "GET /repos/{owner}/{repo}/issues/{n}/events",
      async () => count((await host.reviews.dismissals?.(pr)) ?? [], "dismissals"),
    ],
    [
      "reviews.approvals",
      "GraphQL query pullRequest { reviewDecision latestOpinionatedReviews }",
      async () => {
        const summary = await host.reviews.approvals(pr);
        return `state ${summary.state}, ${count(summary.approvers, "approvers")}`;
      },
    ],
    [
      "threads.list",
      "GraphQL query pullRequest { reviewThreads }",
      async () => {
        const threads = await host.threads.list(pr);
        return `${count(threads, "threads")}, ${String(threads.filter((t) => !t.resolved).length)} unresolved`;
      },
    ],
    [
      "checks.atCommit",
      "GET .../commits/{sha}/check-runs + .../statuses",
      async () => {
        const checks = await host.checks.atCommit(repo, headSha);
        return `${count(checks, "results")}, ${String(checks.filter((c) => c.sourceId !== undefined).length)} with a stable source id, ${String(checks.filter((c) => c.workflowPath !== undefined).length)} bound to a workflow`;
      },
    ],
    [
      "checks.annotations",
      "GET .../check-runs/{id}/annotations",
      async () => {
        const id = (await host.checks.atCommit(repo, headSha)).find(
          (check) => check.annotationsId !== undefined,
        )?.annotationsId;
        if (id === undefined) return "no check run at the head";
        return count(await host.checks.annotations(repo, id), "annotations");
      },
    ],
    [
      "checks.requiredFor",
      "GET .../branches/{branch} + .../rules/branches/{branch}",
      async () => {
        const { checks, unread } = await host.checks.requiredFor(repo, defaultBranch);
        return `${count(checks, "required checks")}, not readable: ${unread?.parts.map((part) => part.rules).join(", ") ?? "nothing"}`;
      },
    ],
    [
      "checks.atPullRequestHead",
      "GraphQL query pullRequest { commits { statusCheckRollup } }",
      async () => {
        const read = host.checks.atPullRequestHead?.(pr);
        if (read === undefined) throw new Skip("not offered behind the write guard");
        const { checks, headSha: head } = await read;
        if (head !== headSha) throw new Error("the head changed during verification");
        return `${count(checks, "results")}, ${String(checks.filter((c) => c.required === true).length)} required, ${String(checks.filter((c) => c.workflowMatchesBase === true).length)} from workflows unchanged from the base`;
      },
    ],
    [
      "mergeQueue.entry",
      "GraphQL query pullRequest { mergeQueueEntry }",
      async () => ((await host.mergeQueue.entry(pr)) === null ? "not queued" : "queued"),
    ],
    [
      "mergeQueue.line",
      "GraphQL query pullRequest { mergeQueueEntry { mergeQueue { entries } } }",
      async () => {
        const line = await host.mergeQueue.line(pr);
        return line === null ? "not queued" : `${String(line.ahead.length)} ahead`;
      },
    ],
    [
      "mergeQueue.lastRemoval",
      "GraphQL query pullRequest { timelineItems(REMOVED_FROM_MERGE_QUEUE_EVENT) }",
      async () => {
        const removal = await host.mergeQueue.lastRemoval(pr);
        if (removal === null) return "never removed";
        return `${removal.reason}, batch commit ${removal.batchSha === undefined ? "unknown" : "known"}`;
      },
    ],
    [
      "editHistory.lastEditors",
      "GraphQL query issueOrPullRequest { editor timelineItems }",
      async () => {
        const editors = await host.editHistory.lastEditors(target);
        return `body ${editors.body === null ? "unknown" : "known"}, title ${editors.title === null ? "unknown" : "known"}`;
      },
    ],
    [
      "editHistory.labelAddedAt",
      "GraphQL query issueOrPullRequest { timelineItems(LABELED_EVENT) }",
      async () => {
        if (firstLabel === undefined) throw new Skip("the pull request has no label");
        if ((await host.editHistory.labelAddedAt(target, firstLabel)) === null) {
          throw new Error("a present label has no labelled event");
        }
        return "time found";
      },
    ],
    [
      "editHistory.labelAppliedBy",
      "GraphQL query issueOrPullRequest { labels timelineItems(LABELED_EVENT) { actor } }",
      async () => {
        if (firstLabel === undefined) throw new Skip("the pull request has no label");
        const grant = await host.editHistory.labelAppliedBy(target, firstLabel);
        return grant === null ? "no record of who added it" : "account id and time found";
      },
    ],
    [
      "editHistory.reviewRequestedBy",
      "GraphQL query pullRequest { timelineItems(REVIEW_REQUESTED_EVENT) { actor } }",
      async () => {
        const me = await host.identity.whoami("bot", repo);
        if (me.id === undefined) throw new Skip("the bot account has no id");
        const grant = await host.editHistory.reviewRequestedBy(target, me.id);
        return grant === null ? "no record of who requested Hail" : "account id and time found";
      },
    ],
  ];
  for (const [capability, call, run] of prSteps) {
    await step(capability, call, async () => {
      needPr();
      return run();
    });
  }
  await step("mergeQueue.enabledFor", "GraphQL query repository { mergeQueue }", async () =>
    (await host.mergeQueue.enabledFor(repo, defaultBranch)) ? "enabled" : "not enabled",
  );
  return rows;
}

/** Renders the report as a Markdown table. */
export function formatVerifyTable(rows: readonly VerifyRow[]): string {
  const cell = (text: string): string =>
    text.replace(/[\\|]/gu, (char) => `\\${char}`).replace(/\r?\n/gu, " ");
  return [
    "| Capability | Call | Result | Detail |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${cell(row.capability)} | ${cell(row.call)} | ${row.result} | ${cell(row.detail)} |`,
    ),
  ].join("\n");
}

/**
 * The command behind `scripts/verify-github.mjs`. Reads the token from the
 * `GITHUB_TOKEN` (or `GH_TOKEN`) environment variable, never from an
 * argument, and never prints it. Returns the process exit code: 0 when no
 * path failed.
 */
export async function runVerifyCli(io: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: FetchLike;
  readonly write: (line: string) => void;
}): Promise<number> {
  const [slug, prArg] = io.argv;
  const token = io.env["GITHUB_TOKEN"] ?? io.env["GH_TOKEN"] ?? "";
  const number = prArg === undefined ? undefined : Number(prArg);
  if (
    slug === undefined ||
    !isValidRepoSlug(slug) ||
    (number !== undefined && !(Number.isSafeInteger(number) && number > 0))
  ) {
    io.write("usage: verify-github <owner/name> [pull-request-number]");
    return 2;
  }
  if (token === "") {
    io.write(
      "set GITHUB_TOKEN (or GH_TOKEN) in the environment; the token is never read from arguments",
    );
    return 2;
  }
  const tokens: TokenProvider = {
    token: () =>
      Promise.reject(new HostError("unsupported", "verification hands out no credentials")),
    invalidate: () => undefined,
  };
  const host = createGitHubCodeHost({
    forgeId: "github",
    defaultForgeId: "github",
    transport: createReadOnlyTransport({ fetch: io.fetch, token }),
    tokens,
    // Required by the constructor; no webhook is received during verification.
    webhookSecrets: [randomUUID()],
    pacer: UNPACED,
  });
  const rows = await verifyGitHubReads(
    host,
    { forgeId: "github", slug },
    number === undefined ? {} : { pr: number },
  );
  io.write(formatVerifyTable(rows));
  const failed = rows.filter((row) => row.result === "fail").length;
  const skipped = rows.filter((row) => row.result === "skip").length;
  io.write(
    `\n${String(rows.length - failed - skipped)} passed, ${String(failed)} failed, ${String(skipped)} skipped`,
  );
  return failed === 0 ? 0 : 1;
}
