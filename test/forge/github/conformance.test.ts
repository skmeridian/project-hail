import { createHmac } from "node:crypto";

import { createGitHubCodeHost, githubCapabilities } from "../../../src/forge/github/host.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";
import { CONFORMANCE, describeCodeHostConformance } from "../conformance.js";
import type { ConformanceFailure, ConformanceSubject } from "../conformance.js";
import { tokens } from "./hostSetup.js";
import { page } from "./restFixtures.js";
import { API, StubTransport, data } from "./stubTransport.js";

/**
 * Runs the shared conformance suite against the GitHub adapter. The stub
 * serves the conformance world in GitHub's wire format and replays canned
 * answers, so the tests that read back after a write are skipped; the
 * adapter's own tests cover those writes request by request.
 */

const R = `/repos/${CONFORMANCE.slug}`;
const WEB = "https://forge.example";
const { open, closed } = CONFORMANCE;
const WEBHOOK_SECRET = "invented-webhook-secret";
/** One stable account id per login, the same in REST, GraphQL and webhook payloads. */
const ACCOUNT_IDS = new Map<string, number>();
const accountId = (login: string): number => {
  const known = ACCOUNT_IDS.get(login) ?? 1001 + ACCOUNT_IDS.size;
  ACCOUNT_IDS.set(login, known);
  return known;
};
const user = (login: string): unknown => ({ login, id: accountId(login), type: "User" });
const actor = (login: string): unknown => ({
  __typename: "User",
  login,
  databaseId: accountId(login),
});
const missing = (): HostError => new HostError("not_found", "not found", 404);

function pullJson(pull: {
  number: number;
  title: string;
  author: string;
  headBranch: string;
}): unknown {
  const isOpen = pull.number === open.number;
  return {
    number: pull.number,
    node_id: `PR_node${String(pull.number)}`,
    state: isOpen ? "open" : "closed",
    draft: false,
    title: pull.title,
    body: isOpen ? open.body : "",
    user: user(pull.author),
    head: {
      ref: pull.headBranch,
      sha: isOpen ? open.headSha : CONFORMANCE.staleSha,
      repo: { full_name: CONFORMANCE.slug },
    },
    base: {
      ref: CONFORMANCE.defaultBranch,
      sha: CONFORMANCE.baseSha,
      repo: { id: 4711, full_name: CONFORMANCE.slug },
    },
    labels: isOpen ? open.labels.map((name) => ({ name })) : [],
    requested_reviewers: [],
    updated_at: "2026-01-02T00:00:00Z",
    merged_at: null,
    merge_commit_sha: null,
    html_url: `${WEB}/${CONFORMANCE.slug}/pull/${String(pull.number)}`,
    auto_merge: null,
    maintainer_can_modify: false,
    changed_files: open.files.length,
    additions: 3,
    deletions: 1,
  };
}

const commentNodes = open.comments.map((comment, index) => ({
  fullDatabaseId: String(9001 + index),
  databaseId: 9001 + index,
  body: comment.body,
  createdAt: `2026-01-02T00:0${String(index)}:00Z`,
  updatedAt: `2026-01-02T00:0${String(index)}:00Z`,
  lastEditedAt: null,
  isMinimized: false,
  author: actor(comment.author),
  editor: null,
}));

const threadNodes = open.threads.map((thread, index) => ({
  id: `T${String(index)}`,
  isResolved: thread.resolved,
  isOutdated: false,
  path: thread.path,
  line: thread.line,
  originalLine: thread.line,
  comments: page([
    {
      author: actor(thread.author),
      body: thread.body,
      createdAt: "2026-01-02T00:00:00Z",
      state: "SUBMITTED",
      pullRequestReview: {
        fullDatabaseId: "4242",
        databaseId: 4242,
        commit: { oid: open.headSha },
      },
    },
  ]),
}));

function world(state: { truncateThreads: boolean }): StubTransport {
  const transport = new StubTransport();
  const pulls = [pullJson(open), pullJson(closed)] as { state: string; head: { ref: string } }[];
  const branches: Record<string, string> = {
    [CONFORMANCE.defaultBranch]: CONFORMANCE.baseSha,
    [open.headBranch]: open.headSha,
  };
  const pullNode = (
    variables: Readonly<Record<string, unknown>>,
    node: unknown,
  ): ReturnType<typeof data> =>
    data({ repository: { pullRequest: variables["number"] === open.number ? node : null } });

  transport
    .on("GET", R, { json: { id: 4711, default_branch: CONFORMANCE.defaultBranch } })
    .on("GET", `${R}/pulls/${String(open.number)}`, (request) =>
      request.headers?.["accept"] === "application/vnd.github.diff"
        ? {
            text: open.files
              .map((file) => `diff --git a/${file.path} b/${file.path}\n${file.patch}\n`)
              .join(""),
          }
        : { json: pulls[0] },
    )
    .on("GET", /\/pulls\/\d+$/u, missing())
    .on("GET", /\/pulls\/7\/files/u, {
      json: open.files.map((file) => ({
        filename: file.path,
        status: file.status,
        patch: file.patch,
      })),
    })
    .on("GET", /\/pulls\?/u, (request) => {
      const query = new URL(request.url ?? "").searchParams;
      const wanted = query.get("state");
      const head = query.get("head");
      return {
        json: pulls.filter(
          (pull) =>
            (wanted === "all" || pull.state === wanted) &&
            (head === null || head === `octo-org:${pull.head.ref}`),
        ),
      };
    })
    .on("GET", /\/issues\/comments\/\d+$/u, (request) => {
      const id = Number((request.url ?? "").split("/").at(-1));
      const node = commentNodes.find((comment) => comment.databaseId === id);
      return node === undefined
        ? missing()
        : { json: { id, node_id: `IC_${String(id)}`, body: node.body } };
    })
    .on("GET", /\/commits\/[0-9a-f]+\/check-runs/u, {
      json: {
        total_count: open.checks.length,
        check_runs: open.checks.map((check, index) => ({
          id: index + 1,
          name: check.name,
          head_sha: open.headSha,
          status: check.status,
          conclusion: "conclusion" in check ? check.conclusion : null,
          started_at: "2026-01-02T00:00:00Z",
          completed_at: null,
          html_url: null,
          details_url: null,
          app: { id: 11, slug: "widget-ci" },
          check_suite: { id: 500 },
        })),
      },
    })
    .on("GET", /\/commits\/[0-9a-f]+\/statuses/u, { json: [] })
    .on("GET", /\/actions\/runs\?/u, { json: { total_count: 0, workflow_runs: [] } })
    .on("GET", /\/git\/ref\/heads\//u, (request) => {
      const branch = decodeURIComponent((request.url ?? "").split("/git/ref/heads/")[1] ?? "");
      const sha = branches[branch];
      return sha === undefined
        ? missing()
        : { json: { ref: `refs/heads/${branch}`, object: { sha } } };
    })
    // Guarded writes: GitHub's own answers to a stale head.
    .on("PUT", /\/pulls\/7\/merge$/u, new HostError("conflict", "head branch was modified", 409))
    .on(
      "PUT",
      /\/pulls\/7\/update-branch$/u,
      new HostError("validation", "expected head mismatch", 422),
    )
    .onGraphql("viewer", () =>
      data({ viewer: { __typename: "User", login: "hail-bot[bot]", databaseId: 4000 } }),
    )
    .onGraphql("mergeStateStatus", (variables) =>
      pullNode(variables, {
        headRefOid: open.headSha,
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        isInMergeQueue: false,
        autoMergeRequest: null,
      }),
    )
    .onGraphql("latestOpinionatedReviews", (variables) =>
      pullNode(variables, {
        reviewDecision: "REVIEW_REQUIRED",
        latestOpinionatedReviews: page([]),
      }),
    )
    .onGraphql("reviewThreads", (variables) =>
      pullNode(variables, {
        // A list that never ends is how an unreadable-to-the-end list looks on the wire.
        reviewThreads: state.truncateThreads ? page(threadNodes, "again") : page(threadNodes),
      }),
    )
    .onGraphql("mergeQueueEntry", (variables) =>
      pullNode(variables, { id: "PR_node7", headRefOid: open.headSha, mergeQueueEntry: null }),
    )
    // The label timeline; scripted before the comment list, which the same field name would match.
    .onGraphql("LABELED_EVENT", (variables) =>
      data({
        repository: {
          issueOrPullRequest:
            variables["number"] === open.number
              ? {
                  labels: {
                    pageInfo: { hasNextPage: false },
                    nodes: open.labels.map((name) => ({ name })),
                  },
                  timelineItems: page(
                    open.labels.map((name) => ({
                      createdAt: "2026-01-02T00:00:00Z",
                      actor: actor(open.labelAppliedBy),
                      label: { name },
                    })),
                  ),
                }
              : null,
        },
      }),
    )
    .onGraphql("issueOrPullRequest", (variables) =>
      data({
        repository: {
          issueOrPullRequest:
            variables["number"] === open.number ? { comments: page(commentNodes) } : null,
        },
      }),
    )
    .onGraphql("node(id", (variables) =>
      data({
        node:
          commentNodes.find((comment) => `IC_${comment.fullDatabaseId}` === variables["id"]) ??
          null,
      }),
    );
  return transport;
}

function subject(): ConformanceSubject {
  const state = { truncateThreads: false };
  const inner = world(state);
  let failure: ConformanceFailure | undefined;
  const transport: HttpTransport = {
    request(request: HttpRequest): Promise<HttpResponse> {
      const next = failure;
      failure = undefined;
      // What the transport itself throws for GitHub's 429, 502 and 403 answers.
      if (next === "rate_limited") {
        return Promise.reject(
          new RateLimited("rate limited", "primary", new Date("2026-01-01T01:00:00Z")),
        );
      }
      if (next === "transient")
        return Promise.reject(new HostError("transient", "bad gateway", 502));
      if (next === "forbidden") return Promise.reject(new HostError("forbidden", "forbidden", 403));
      if (next === "truncated") state.truncateThreads = true;
      return inner.request(request);
    },
  };
  const host = createGitHubCodeHost({
    forgeId: "github",
    defaultForgeId: "github",
    transport,
    tokens,
    webhookSecrets: [WEBHOOK_SECRET],
    apiUrl: API,
    webUrl: WEB,
    pacer: UNPACED,
    maxPages: 3,
  });
  return {
    host,
    failNext: (next) => {
      failure = next;
    },
    commentDelivery: (comment, pr) => {
      const rawBody = new TextEncoder().encode(
        JSON.stringify({
          action: "created",
          issue: {
            number: pr.number,
            pull_request: { url: `${API}${R}/pulls/${String(pr.number)}` },
          },
          comment: {
            id: Number(comment.id),
            body: comment.body,
            user: user(comment.author.login),
            created_at: comment.createdAt,
            updated_at: comment.updatedAt ?? comment.createdAt,
          },
          repository: { id: 11, full_name: pr.repo.slug },
          sender: user(comment.author.login),
        }),
      );
      return {
        rawBody,
        headers: {
          "x-github-delivery": "0a1b2c3d-0000-4000-8000-000000000001",
          "x-github-event": "issue_comment",
          "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex")}`,
        },
      };
    },
  };
}

describeCodeHostConformance({
  repoId: "4711",
  name: "GitHub adapter (stub transport)",
  capabilities: githubCapabilities("app"),
  create: subject,
  statefulWrites: false,
  labelProvenance: true,
});
