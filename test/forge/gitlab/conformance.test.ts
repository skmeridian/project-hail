import { createGitLabCodeHost } from "../../../src/forge/gitlab/codeHost.js";
import { gitlabCapabilities } from "../../../src/forge/gitlab/config.js";
import type { GitLabConfig } from "../../../src/forge/gitlab/config.js";
import { createGitLabTokenProvider } from "../../../src/forge/gitlab/tokens.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";
import { CONFORMANCE, describeCodeHostConformance } from "../conformance.js";
import type { ConformanceFailure, ConformanceSubject } from "../conformance.js";
import { discussion, mergeRequest, note, user } from "./fixtures.js";
import { ok, okText } from "./stubTransport.js";

const INSTANCE = "https://gitlab.example";
const config: GitLabConfig = {
  forgeId: "gl",
  defaultForgeId: "main",
  baseUrl: INSTANCE,
  webhook: { secretToken: ["invented", "conformance", "secret"].join("-") },
  mergeTrains: true,
  maxPages: 3,
};
const world = CONFORMANCE;
/** A project in a subgroup: a GitLab path has as many segments as its groups are deep. */
const SLUG = "octo-org/gadgets/widgets";
const PROJECT = `/api/v4/projects/${encodeURIComponent(SLUG)}`;

const notFound = (): HostError => new HostError("not_found", "404 Not Found", 404);
const staleHead = (): HostError => new HostError("conflict", "SHA does not match HEAD", 409);

const open = mergeRequest({
  iid: world.open.number,
  title: world.open.title,
  description: world.open.body,
  author: user(world.open.author),
  source_branch: world.open.headBranch,
  target_branch: world.defaultBranch,
  sha: world.open.headSha,
  labels: [...world.open.labels],
  reviewers: [],
  changes_count: String(world.open.files.length),
  web_url: `${INSTANCE}/${SLUG}/-/merge_requests/${String(world.open.number)}`,
});
const closed = mergeRequest({
  id: 9002,
  iid: world.closed.number,
  title: world.closed.title,
  state: "closed",
  author: user(world.closed.author),
  source_branch: world.closed.headBranch,
  web_url: `${INSTANCE}/${SLUG}/-/merge_requests/${String(world.closed.number)}`,
});
const comments = world.open.comments.map((comment, index) =>
  note(100 + index, { body: comment.body, author: user(comment.author) }),
);
const discussions = [
  ...comments.map((comment, index) => discussion(`c${String(index)}`, [comment], true)),
  ...world.open.threads.map((thread, index) =>
    discussion(`${String(index)}abc`, [
      note(200 + index, {
        type: "DiffNote",
        body: thread.body,
        author: user(thread.author),
        resolvable: true,
        resolved: thread.resolved,
        position: { head_sha: world.open.headSha, new_path: thread.path, new_line: thread.line },
      }),
    ]),
  ),
];
const diffs = world.open.files.map((file) => ({
  old_path: file.path,
  new_path: file.path,
  diff: file.patch,
  new_file: file.status === "added",
}));
const statuses = world.open.checks.map((check, index) => ({
  id: index + 1,
  sha: world.open.headSha,
  author: user("alice"),
  name: check.name,
  status: check.status === "completed" ? "success" : "running",
}));

const labelEvents = world.open.labels.map((name, index) => ({
  id: 300 + index,
  action: "add",
  user: user(world.open.labelAppliedBy),
  created_at: "2026-01-01T12:00:00.000Z",
  resource_type: "MergeRequest",
  resource_id: 9001,
  label: { id: 70 + index, name },
}));

/** A minimal GitLab that serves the conformance world and enforces the head guards. */
function serve(request: HttpRequest): HttpResponse {
  const [path = "", query = ""] = (request.path ?? "").split("?");
  const params = new URLSearchParams(query);
  const route = `${request.method} ${path.startsWith(PROJECT) ? path.slice(PROJECT.length) : path}`;
  const mr = `/merge_requests/${String(world.open.number)}`;
  const body = (request.body ?? {}) as { sha?: string };
  const guarded = (): HttpResponse => {
    if (body.sha !== world.open.headSha) throw staleHead();
    return ok(open);
  };
  switch (route) {
    case "GET ":
      return ok({ id: 31, default_branch: world.defaultBranch, merge_trains_enabled: true });
    case "GET /api/v4/user":
      return ok(user("hail-bot", { bot: true }));
    case "GET /merge_requests": {
      const state = params.get("state");
      const branch = params.get("source_branch");
      return ok(
        [open, closed].filter(
          (item) =>
            (state === "all" || item["state"] === state) &&
            (branch === null || item["source_branch"] === branch),
        ),
      );
    }
    case `GET ${mr}`:
      return ok(open);
    case `GET ${mr}/diffs`:
      return ok(diffs);
    case `GET ${mr}/raw_diffs`:
      return okText(world.open.files.map((f) => `diff --git a/${f.path} b/${f.path}\n`).join(""));
    case `GET ${mr}/discussions`:
      return ok(discussions);
    case `GET ${mr}/notes/100`:
      return ok(comments[0]);
    case `GET ${mr}/approvals`:
      return ok({ approved: false, approved_by: [], user_has_approved: false });
    case `GET ${mr}/reviewers`:
      return ok([]);
    case `GET ${mr}/resource_label_events`:
      return ok(labelEvents);
    case `GET /repository/commits/${world.open.headSha}/statuses`:
      return ok(statuses);
    case `GET /repository/branches/${world.defaultBranch}`:
      return ok({ name: world.defaultBranch, commit: { id: world.baseSha } });
    case `GET /repository/branches/${encodeURIComponent(world.open.headBranch)}`:
      return ok({ name: world.open.headBranch, commit: { id: world.open.headSha } });
    case `PUT ${mr}/merge`:
    case `POST ${mr}/approve`:
    case `POST /merge_trains${mr}`:
      return guarded();
    default:
      throw notFound();
  }
}

function subject(): ConformanceSubject {
  let failure: ConformanceFailure | null = null;
  const transport: HttpTransport = {
    request: (request) => {
      const pending = failure;
      if (pending !== "truncated") failure = null;
      try {
        if (pending === "rate_limited") {
          throw new RateLimited("Retry later", "primary", new Date("2026-01-01T00:01:00Z"));
        }
        if (pending === "transient") throw new HostError("transient", "502", 502);
        if (pending === "forbidden") throw new HostError("forbidden", "403 Forbidden", 403);
        const response = serve(request);
        // A list that never ends: every page announces another one.
        return Promise.resolve(
          pending === "truncated"
            ? { ...response, headers: { ...response.headers, "x-next-page": "2" } }
            : response,
        );
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
  const tokens = createGitLabTokenProvider({ bot: () => "invented-token-value" });
  const host = createGitLabCodeHost(config, { transport, tokens, now: () => new Date(0) });
  return {
    host,
    failNext: (next) => void (failure = next),
    commentDelivery: (comment, pr) => ({
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          object_kind: "note",
          user: user(comment.author.login),
          project: { id: 31, path_with_namespace: pr.repo.slug },
          object_attributes: {
            id: Number(comment.id),
            note: comment.body,
            noteable_type: "MergeRequest",
            system: false,
            action: "create",
            created_at: comment.createdAt,
            updated_at: comment.updatedAt ?? comment.createdAt,
          },
          merge_request: { iid: pr.number, last_commit: { id: world.open.headSha } },
        }),
      ),
      headers: {
        "x-gitlab-event": "Note Hook",
        "x-gitlab-token": config.webhook.secretToken,
        "idempotency-key": "0a1b2c3d-0000-4000-8000-000000000001",
      },
    }),
  };
}

describeCodeHostConformance({
  repoId: "31",
  name: "GitLab adapter over a stub transport",
  capabilities: gitlabCapabilities(config),
  create: subject,
  // The stub replays canned answers; the stale-head refusals still run.
  statefulWrites: false,
  slug: SLUG,
  labelProvenance: true,
});
