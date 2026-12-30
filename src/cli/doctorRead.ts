/**
 * The one read of the newest delivery per repository and ingest kind. Poll
 * deliveries are the ones polling records; everything else arrived as a webhook.
 */
import type { Queryable } from "../core/db.js";
import type { StatusList } from "../core/statusRead.js";
import { formatIssueThreadKey } from "../util/threadKey.js";
import type { StuckEntry } from "./doctor.js";

/** The worker seen last alone decides whether the last worker stopped cleanly. */
export function newestWorkerStoppedCleanly(
  workers: readonly { readonly lastSeenAt: Date; readonly endedAt: Date | null }[],
): boolean {
  const newest = workers.reduce<(typeof workers)[number] | undefined>(
    (latest, worker) =>
      latest === undefined || worker.lastSeenAt > latest.lastSeenAt ? worker : latest,
    undefined,
  );
  return newest?.endedAt != null;
}

/** When nobody is live, use the newest host cleanup sign, or report never. */
export function janitorFromHostSigns(
  hosts: readonly { readonly lastSeenAt: Date }[],
  now: Date,
  lateAfterMs: number,
): { readonly state: "never" } | { readonly state: "seen"; readonly recent: boolean } {
  const newest = hosts.reduce<Date | null>(
    (latest, host) => (latest === null || host.lastSeenAt > latest ? host.lastSeenAt : latest),
    null,
  );
  return newest === null
    ? { state: "never" }
    : { state: "seen", recent: now.getTime() - newest.getTime() <= lateAfterMs };
}

/** The statement. `$1` is the served repositories, in any letter case. */
export const LAST_EVENTS = `
SELECT DISTINCT ON (repo, via) repo, event, delivery_guid, received_at
  FROM (
    SELECT lower(repo) AS repo, event, delivery_guid, received_at,
           CASE WHEN event = 'poll' OR delivery_guid LIKE 'poll:%' OR delivery_guid LIKE '%:poll:%'
                THEN 'poll' ELSE 'webhook' END AS via
      FROM delivery
     WHERE repo IS NOT NULL AND lower(repo) = ANY ($1::text[])
  ) AS deliveries
 ORDER BY repo, via, received_at DESC`;

/** How a delivery arrived. Polling's event is `poll` and its id starts with `poll:`. */
export function eventVia(event: string, deliveryGuid: string): "webhook" | "poll" {
  if (event === "poll" || deliveryGuid.startsWith("poll:") || deliveryGuid.includes(":poll:")) {
    return "poll";
  }
  return "webhook";
}

interface EventRow {
  readonly repo: string;
  readonly event: string;
  readonly delivery_guid: string;
  readonly received_at: Date | string;
}

/** The newest delivery of each named repository, keyed by the lower-case name. */
export async function readLastEvents(
  db: Queryable,
  repos: readonly string[],
): Promise<Map<string, { readonly at: Date; readonly via: "webhook" | "poll" }[]>> {
  const found = new Map<string, { readonly at: Date; readonly via: "webhook" | "poll" }[]>();
  if (repos.length === 0) return found;
  const { rows } = await db.query<EventRow>(LAST_EVENTS, [repos.map((repo) => repo.toLowerCase())]);
  for (const row of rows) {
    const at = row.received_at instanceof Date ? row.received_at : new Date(row.received_at);
    if (Number.isNaN(at.getTime())) continue;
    if (typeof row.repo !== "string" || typeof row.event !== "string") continue;
    if (typeof row.delivery_guid !== "string") continue;
    const value = { at, via: eventVia(row.event, row.delivery_guid) };
    found.set(row.repo, [...(found.get(row.repo) ?? []), value]);
  }
  return found;
}

/** The roles whose every agent is paused now, or all of them while everything is paused. */
export async function readPausedRoles(
  db: Queryable,
  roles: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<string[]> {
  const result = await db.query<{ scope: string; scope_id: string }>(
    `SELECT scope, scope_id FROM breaker
      WHERE scope IN ('runner', 'global') AND (until IS NULL OR until > now())`,
  );
  const everything = result.rows.some((row) => row.scope === "global");
  const paused = new Set(
    result.rows.filter((row) => row.scope === "runner").map((row) => row.scope_id),
  );
  return [...roles]
    .filter(([, ids]) => ids.size > 0 && (everything || [...ids].every((id) => paused.has(id))))
    .map(([role]) => role);
}

/** Where an issue moves by a step of its own. In the line, split or with a pull request it waits for others. */
const OWN_STEPS: ReadonlySet<string> = new Set(["planning", "building", "opening"]);

/**
 * Every pull request and issue of a status, as the check for work that stands still needs it.
 * What is being worked on does not stand still: a silent worker or agent is "stuck" by itself.
 */
export function stuckEntriesOf(
  list: StatusList,
  isLive: (repo: string) => boolean,
): readonly StuckEntry[] {
  return [
    ...list.entries.map(({ facts, status }) => ({
      name: facts.threadKey,
      live: isLive(facts.repo),
      // A due step that no worker takes up is "queued" there, and up to the operator.
      stuck: status.state === "stuck" || (status.state === "queued" && status.who === "operator"),
      who: status.who,
      since: status.since,
      over: ["merged", "closed", "off", "working"].includes(status.state),
      notNow: facts.order?.kind === "not-now",
      nextLookAt: status.next?.at ?? null,
    })),
    ...list.issues.map(({ facts, status }) => ({
      name: formatIssueThreadKey(facts.forge, facts.repoId, facts.issue),
      live: isLive(facts.repo),
      stuck: status.state === "stuck",
      who: status.who,
      since: status.since,
      over: status.state === "working" || (status.state !== "stuck" && !OWN_STEPS.has(facts.state)),
      notNow: facts.order?.kind === "not-now",
      nextLookAt: status.nextLookAt,
    })),
  ];
}
