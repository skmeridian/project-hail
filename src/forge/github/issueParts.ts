import { HostError, isHostError } from "../types.js";
import type { Identity, IssuePartDraft, IssueParts, RepoRef } from "../types.js";
import type { IssuePartCreateResult, IssuePartLink, MarkerLookup } from "../types.js";
import { isOutcomeUnknown } from "../transport.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { isRecord, reqInt } from "./json.js";
import type { WritePacer } from "./pacing.js";

/**
 * GitHub writes for the parts of an issue. The split handler calls create and link.
 * The shapes were taken from GitHub's documentation and were not run on a host.
 *
 * Finding a marker lists issues Hail itself created
 * (`GET /repos/{owner}/{repo}/issues?creator=<login>&state=all&sort=created&direction=desc`),
 * newest first, and stops once an issue is older than the caller's time.
 * A hit counts only when `user.id` is Hail's own account id. Two such issues
 * yield the lowest number, and `duplicate` says there were two. A list that
 * stops early is `unknown`, not "no issue". Search is not used.
 *
 * Sub-issues: `GET` and `POST /repos/{owner}/{repo}/issues/{n}/sub_issues`,
 * with `sub_issue_id` the issue's numeric id. A `404` on that GET, after the
 * parent itself was found, is the route being absent: `link` returns
 * `not-linked` and does not edit the parent's text. The caller names the
 * parts in a comment. A missing parent is not that absence. A POST whose
 * outcome is unknown is not followed by another write.
 * `close` reads the issue first, does nothing when it is already closed, and
 * otherwise sends `state_reason: "completed"`.
 */

const WHAT = "GitHub issue part";
const MARKER = /^[a-z0-9][a-z0-9.-]{7,63}$/u;
const BODY_LIMIT = 60_000;
const MAX_INT = 2_147_483_647;
const CREATED_AT_MARGIN_MS = 10 * 60_000;

/** Pages of Hail's own issues. A further page is unknown, not an empty list. */
export const OWN_ISSUE_PAGES = 4;

function fail(expected: string): never {
  throw new HostError("validation", `${WHAT}: expected ${expected}`);
}

function issueNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1 || number > MAX_INT) {
    fail("a positive issue number");
  }
  return number;
}

function markerComment(marker: string): string {
  if (!MARKER.test(marker)) fail("a marker of 8 to 64 letters, digits, dots or hyphens");
  return `<!-- ${marker} -->`;
}

function checkedTitle(title: string): string {
  if (title.trim() === "" || title.length > 256 || /[\r\n]/u.test(title)) {
    fail("a title of 1 to 256 characters");
  }
  return title;
}

function checkedBody(title: string, body: string, marker: string): string {
  const comment = markerComment(marker);
  const text = body.includes(comment)
    ? body
    : `${body}${body === "" || body.endsWith("\n") ? "" : "\n"}${comment}\n`;
  if (title.length + text.length > BODY_LIMIT) fail("a title and body within 60000 characters");
  return text;
}

function sinceMs(since: Date): number {
  if (!(since instanceof Date) || Number.isNaN(since.getTime())) fail("a time to list issues from");
  return since.getTime();
}

/**
 * The login `creator` filters on. GraphQL reports an App as `name` while the
 * issues it opens are authored as `name[bot]`, the same spelling `graphqlActor`
 * restores. A login that already ends with `[bot]` is left as it is.
 */
function listLogin(actor: { readonly login: string; readonly isBot?: boolean }): string {
  if (actor.login === "") fail("Hail's own login");
  if (actor.isBot === true && !actor.login.endsWith("[bot]")) return `${actor.login}[bot]`;
  return actor.login;
}

/** True when this newest-first page has already passed the caller's time. */
function pagePassed(page: readonly unknown[], from: number): boolean {
  for (const item of page) {
    if (!isRecord(item)) continue;
    const created = item["created_at"];
    if (typeof created !== "string") continue;
    const at = Date.parse(created);
    if (!Number.isNaN(at) && at < from) return true;
  }
  return false;
}

function oneHit(
  item: unknown,
  comment: string,
  ownId: string,
  from: number,
): number | "skip" | "unknown" {
  if (!isRecord(item)) return "unknown";
  const created = item["created_at"];
  if (typeof created !== "string" || created === "") return "unknown";
  const at = Date.parse(created);
  if (Number.isNaN(at)) return "unknown";
  if (at < from) return "skip";
  if (item["pull_request"] !== undefined && item["pull_request"] !== null) return "skip";
  if (!("body" in item)) return "unknown";
  if (item["body"] === null) return "skip";
  if (typeof item["body"] !== "string") return "unknown";
  if (!item["body"].includes(comment)) return "skip";
  const user = item["user"];
  if (!isRecord(user)) return "unknown";
  const id = user["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return "unknown";
  if (String(id) !== ownId) return "skip";
  const number = item["number"];
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > MAX_INT
  ) {
    return "unknown";
  }
  return number;
}

function markerHits(
  items: readonly unknown[],
  marker: string,
  ownId: string,
  from: number,
  cutOff: boolean,
): MarkerLookup {
  if (cutOff) return { outcome: "unknown" };
  const comment = markerComment(marker);
  const hits: number[] = [];
  for (const item of items) {
    const hit = oneHit(item, comment, ownId, from);
    if (hit === "unknown") return { outcome: "unknown" };
    if (hit === "skip") continue;
    hits.push(hit);
  }
  hits.sort((left, right) => left - right);
  const number = hits[0];
  if (number === undefined) return { outcome: "none" };
  return {
    outcome: "found",
    number,
    duplicate: hits.length > 1,
    otherNumber: hits[1] ?? null,
  };
}

/** The GitHub `IssueParts`. Writes go through the pacer. The list does not. */
export function createGitHubIssueParts(
  api: GitHubApi,
  pacer: WritePacer,
  identity: Pick<Identity, "whoami">,
): IssueParts {
  async function find(repo: RepoRef, marker: string, since: Date): Promise<MarkerLookup> {
    markerComment(marker);
    const from = sinceMs(since) - CREATED_AT_MARGIN_MS;
    const actor = await identity.whoami("bot", repo);
    if (actor.id === undefined || actor.id === "") return { outcome: "unknown" };
    const listed = await api.readCapped(
      {
        method: "GET",
        path: `${repoPath(repo)}/issues`,
        repo,
        query: {
          creator: listLogin(actor),
          state: "all",
          sort: "created",
          direction: "desc",
        },
      },
      OWN_ISSUE_PAGES,
      (page) => pagePassed(page, from),
    );
    return markerHits(listed.items, marker, actor.id, from, listed.cutOff);
  }

  return {
    async create(repo: RepoRef, draft: IssuePartDraft): Promise<IssuePartCreateResult> {
      const title = checkedTitle(draft.title);
      const body = checkedBody(title, draft.body, draft.marker);
      const existing = await find(repo, draft.marker, draft.since);
      if (existing.outcome === "unknown") {
        throw new HostError("truncated", `${WHAT}: Hail's own issues are not known`);
      }
      if (existing.outcome === "found") {
        return {
          number: existing.number,
          duplicate: existing.duplicate,
          otherNumber: existing.otherNumber,
          reason:
            existing.otherNumber === null ? null : `duplicate-part-${String(existing.otherNumber)}`,
        };
      }
      try {
        const json = await pacer.run(undefined, () =>
          api.json({
            method: "POST",
            path: `${repoPath(repo)}/issues`,
            repo,
            body: { title, body },
          }),
        );
        const number = reqInt(json, "number", WHAT);
        if (number < 1) fail("a positive issue number");
        return { number, duplicate: false, otherNumber: null, reason: null };
      } catch (err) {
        if (!isOutcomeUnknown(err)) throw err;
        try {
          const again = await find(repo, draft.marker, draft.since);
          if (again.outcome === "found") {
            return {
              number: again.number,
              duplicate: again.duplicate,
              otherNumber: again.otherNumber,
              reason:
                again.otherNumber === null ? null : `duplicate-part-${String(again.otherNumber)}`,
            };
          }
        } catch (againErr) {
          if (isHostError(againErr, "validation")) throw againErr;
        }
        throw err;
      }
    },

    findByMarker(repo: RepoRef, marker: string, since: Date): Promise<MarkerLookup> {
      return find(repo, marker, since);
    },

    async link(repo: RepoRef, parent: number, child: number): Promise<IssuePartLink> {
      const parentNumber = issueNumber(parent);
      const childNumber = issueNumber(child);
      if (parentNumber === childNumber) fail("a parent and a different child");
      const path = `${repoPath(repo)}/issues/${String(parentNumber)}`;
      await api.json({ method: "GET", path, repo });
      const childIssue = await api.json({
        method: "GET",
        path: `${repoPath(repo)}/issues/${String(childNumber)}`,
        repo,
      });
      const childId = reqInt(childIssue, "id", WHAT);
      if (childId < 1) fail("a child id");
      let items: readonly unknown[];
      try {
        items = await api.paginate({ method: "GET", path: `${path}/sub_issues`, repo });
      } catch (err) {
        if (!isHostError(err, "not_found")) throw err;
        return { outcome: "not-linked" };
      }
      const numbers = items.map((item) => reqInt(item, "number", WHAT));
      if (numbers.includes(childNumber)) return { outcome: "linked" };
      await pacer.run(undefined, () =>
        api.rest({
          method: "POST",
          path: `${path}/sub_issues`,
          repo,
          body: { sub_issue_id: childId },
        }),
      );
      return { outcome: "linked" };
    },

    async close(repo: RepoRef, number: number): Promise<void> {
      const issue = issueNumber(number);
      const path = `${repoPath(repo)}/issues/${String(issue)}`;
      const current = await api.json({ method: "GET", path, repo });
      if (!isRecord(current)) fail("an issue");
      const state = current["state"];
      if (state === "closed") return;
      if (state !== "open") fail("an open or closed issue");
      await pacer.run(undefined, () =>
        api.rest({
          method: "PATCH",
          path,
          repo,
          body: { state: "closed", state_reason: "completed" },
        }),
      );
    },
  };
}
