/** The status page: one snapshot as a whole HTML document. Pure. No script and no outside address. */
import type { IssueStatusState } from "../core/issueStatus.js";
import type { StatusState } from "../core/status.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { STATUS_PAGE_STYLE } from "./statusPageStyle.js";

type Group = "person" | "now" | "line" | "rest";
const HEADINGS: Readonly<Record<Group, string>> = {
  person: "Needs somebody",
  now: "Running now",
  line: "Waiting",
  rest: "Everything else",
};
const GROUPS: readonly Group[] = ["person", "now", "line", "rest"];

/** Where each state stands, and its name in plain words. */
const STATES: Readonly<Record<StatusState | IssueStatusState, readonly [Group, string]>> = {
  "needs-answer": ["person", "Needs an answer"],
  "needs-approval": ["person", "Needs an approval"],
  "needs-you": ["person", "Needs a person"],
  stuck: ["person", "Looks stuck"],
  stopped: ["person", "Stopped"],
  held: ["person", "On hold"],
  working: ["now", "Hail is at work"],
  ready: ["line", "Ready to merge"],
  queued: ["line", "In line"],
  waiting: ["line", "Waiting"],
  paused: ["line", "Paused"],
  split: ["rest", "Split into parts"],
  "pull-request-open": ["rest", "Pull request open"],
  unknown: ["rest", "Not known"],
  off: ["rest", "Switched off"],
  "not-opted-in": ["rest", "Not asked for"],
  done: ["rest", "Done"],
  merged: ["rest", "Merged"],
  closed: ["rest", "Closed"],
};
const WHO: Readonly<Record<SnapshotEntry["who"], string>> = {
  nobody: "Nobody has to act",
  author: "The author has to act",
  maintainer: "A maintainer has to act",
  operator: "The operator of Hail has to act",
};
const WORKER: Readonly<Record<StatusSnapshot["worker"]["state"], string>> = {
  running: "Hail is running.",
  stopped: "Hail is not running. It was stopped or was done, which is normal on a schedule.",
  lost: "Hail does not answer. Its last worker fell silent without stopping.",
  unknown: "It is not known whether Hail is running.",
};
const VERDICTS = { pass: "passed", changes: "asks for changes", other: "gave no verdict" };

const MINUTE = 60_000;
/** From when a snapshot is called old at the least, and from when it says nothing about now. */
const OLD_MS = 10 * MINUTE;
/** How far ahead a snapshot may be: two clocks are never quite the same. */
const AHEAD_MS = 5 * MINUTE;
const USELESS_MS = 60 * MINUTE;

/** A report that comes seldom is late only after two were missed. */
function limitsOf({ everySeconds }: StatusSnapshot): {
  readonly old: number;
  readonly useless: number;
} {
  const old = Math.max(OLD_MS, 2.5 * everySeconds * 1000);
  return { old, useless: Math.max(USELESS_MS, 2 * old) };
}

/** A length of time in words, such as `2 d 3 h`. */
function span(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  const [days, hours, rest] = [
    Math.floor(minutes / 1440),
    Math.floor(minutes / 60) % 24,
    minutes % 60,
  ];
  if (days > 0) return `${String(days)} d ${String(hours)} h`;
  return hours > 0 ? `${String(hours)} h ${String(rest)} min` : `${String(rest)} min`;
}

/** A moment, seen from now; the full time stands in the title and for machines. */
function moment(at: Date, now: Date): Markup {
  const iso = at.toISOString();
  const ms = now.getTime() - at.getTime();
  const words = ms < 0 ? `in ${span(-ms)}` : `${span(ms)} ago`;
  return html`<time datetime="${iso}" title="${`${iso.slice(0, 16).replace("T", " ")} UTC`}"
    >${words}</time
  >`;
}

const row = (name: string, value: Markup | string | null): Markup | null =>
  value === null
    ? null
    : html`<div>
        <dt>${name}</dt>
        <dd>${value}</dd>
      </div>`;

function partsOf({ parts }: SnapshotEntry): string | null {
  if (parts.length === 0) return null;
  const each = parts.map(({ number, issue, done }) => {
    const where = issue === null ? "not created yet" : `#${String(issue)}`;
    return `${String(number)}: ${where}${done ? ", done" : ""}`;
  });
  return each.join("; ");
}

function reviewsOf({ reviews }: SnapshotEntry): string | null {
  const now = reviews.filter(({ forThisHead, source }) => forThisHead && source !== "decline");
  if (now.length === 0) return null;
  return now.map(({ source, verdict }) => `${source}: ${VERDICTS[verdict]}`).join("; ");
}

function card(entry: SnapshotEntry, now: Date): Markup {
  const [group, words] = STATES[entry.state];
  const kind = entry.kind === "issue" ? "Issue" : "Pull request";
  const { part, parent } = entry;
  const rows = [
    row("Since", entry.since === null ? null : moment(entry.since, now)),
    row("Agent at work since", entry.doingSince === null ? null : moment(entry.doingSince, now)),
    row("Hail looks again", entry.next === null ? null : moment(entry.next, now)),
    row("Reviews of this version", reviewsOf(entry)),
    row("Pull request", entry.pullRequest === null ? null : `#${String(entry.pullRequest)}`),
    row("Waits for", entry.waitsFor === null ? null : `issue #${String(entry.waitsFor)}`),
    row("Part", parent === null ? null : `${String(part ?? "?")} of issue #${String(parent)}`),
    row("Parts", partsOf(entry)),
    row("What to do", entry.command),
  ];
  return html`<li class="card ${group}">
    <h3>${entry.repository}#${entry.number}</h3>
    <p class="state">
      <strong>${words}</strong> · ${kind}${entry.shadow === true ? " · Hail only looks" : null}
    </p>
    <p>${WHO[entry.who]}. ${entry.assumed ? "It looks like this: " : null}${entry.cause}</p>
    <dl>${rows}</dl>
  </li>`;
}

function section(
  group: Group,
  entries: readonly SnapshotEntry[],
  now: Date,
  complete: boolean,
): Markup | null {
  const own = entries.filter(({ state }) => STATES[state][0] === group);
  if (own.length === 0 && group !== "person") return null;
  const list =
    own.length === 0
      ? html`<p>
          ${complete ? "Nothing waits for a person." : "Nothing of what this page shows waits for a person."}
        </p>`
      : html`<ul class="cards">
          ${own.map((entry) => card(entry, now))}
        </ul>`;
  return html`<section>
    <h2>${HEADINGS[group]} <span class="count">${own.length}</span></h2>
    ${list}
  </section>`;
}

/** Links that filter by repository, without a script. */
function filter(repositories: readonly string[], chosen: string | null): Markup | null {
  if (repositories.length < 2 && chosen === null) return null;
  const link = (name: string, target: string, current: boolean): Markup =>
    current
      ? html`<li><a href="${target}" aria-current="page">${name}</a></li>`
      : html`<li><a href="${target}">${name}</a></li>`;
  return html`<nav aria-label="Repositories">
    <ul>
      ${link("All repositories", "?", chosen === null)}${repositories.map((name) =>
        link(name, `?repo=${encodeURIComponent(name)}`, name === chosen),
      )}
    </ul>
  </nav>`;
}

function body(snapshot: StatusSnapshot, chosen: string | null, now: Date): Markup {
  const { pullRequests, issues } = snapshot;
  const all = [...pullRequests.entries, ...issues.entries];
  const entries = all.filter(({ repository }) => chosen === null || repository === chosen);
  const repositories = [...new Set(all.map(({ repository }) => repository))].sort();
  const missing = pullRequests.total - pullRequests.shown + issues.total - issues.shown;
  const more =
    missing > 0 ? html`<p class="note">${missing} more are not shown on this page.</p>` : null;
  const none = html`<p>
    ${chosen === null ? "Hail works on nothing now." : missing > 0 ? "Nothing of this repository is among what this page shows. There is more that it does not show." : "Nothing of this repository is on this page."}
  </p>`;
  return html`${filter(repositories, chosen)}
    <main>
      ${entries.length === 0 ? none : GROUPS.map((group) => section(group, entries, now, missing === 0))}${more}
    </main>`;
}

/**
 * The page for one snapshot. `repo` shows only that repository, by its exact name.
 *
 * Invariant: a snapshot that is older than an hour, or than five of its own intervals, or from the future, says
 * nothing about how things stand now, so its entries are not shown.
 */
export function statusPage(
  snapshot: StatusSnapshot,
  options: {
    readonly now: Date;
    readonly repo?: string;
    readonly title?: string;
    /** When the snapshot came in from another machine, by the clock of this one. Its age counts from then. */
    readonly arrivedAt?: Date;
    readonly footer?: Markup;
  },
): string {
  const { now, title = "Hail", repo, arrivedAt, footer } = options;
  const reportedAt = arrivedAt ?? snapshot.readAt;
  const age = now.getTime() - reportedAt.getTime();
  const read = moment(reportedAt, now);
  const limits = limitsOf(snapshot);
  const useless = age > limits.useless || age < -AHEAD_MS;
  const alive = useless
    ? html`<p class="warning">
        <strong>How things stand now is not known.</strong>
        ${age < 0 ? "The time of the last report is ahead of the clock." : html`Hail last reported ${read}.`}
      </p>`
    : age > limits.old
      ? html`<p class="warning">
          <strong>This may be out of date.</strong> Hail last reported ${read}.
        </p>`
      : html`<p>
          ${WORKER[snapshot.worker.state]} ${arrivedAt === undefined ? "Read" : "Reported"} ${read}.
        </p>`;
  const content = useless ? html`<main></main>` : body(snapshot, repo ?? null, now);
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        ${STATUS_PAGE_STYLE}
      </head>
      <body>
        <header>
          <h1>${title}</h1>
          ${alive}
        </header>
        ${content} ${footer === undefined ? null : html`<footer>${footer}</footer>`}
      </body>
    </html> `.toString();
}
