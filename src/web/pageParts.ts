/** What the status, health and item pages share, so that they say the same. Pure. */
import { givenPlaceSentence } from "../core/issueStatus.js";
import type { IssueStatusState } from "../core/issueStatus.js";
import type { StatusState } from "../core/status.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { STATUS_PAGE_STYLE } from "./statusPageStyle.js";

export type Group = "person" | "now" | "line" | "rest";

/** Where each state stands, and its name in plain words. */
export const STATES: Readonly<Record<StatusState | IssueStatusState, readonly [Group, string]>> = {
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
export const WHO: Readonly<Record<SnapshotEntry["who"], string>> = {
  nobody: "Nobody has to act",
  author: "The author has to act",
  maintainer: "A maintainer has to act",
  operator: "The operator of Hail has to act",
};
export const WORKER: Readonly<Record<StatusSnapshot["worker"]["state"], string>> = {
  running: "Hail is running.",
  stopped: "Hail is not running. It was stopped or was done, which is normal on a schedule.",
  lost: "Hail does not answer. Its last worker fell silent without stopping.",
  unknown: "It is not known whether Hail is running.",
};

export const WHAT: Readonly<Record<SnapshotEntry["kind"], string>> = {
  issue: "Issue",
  "pull-request": "Pull request",
};
export const WORK: Readonly<Record<SnapshotEntry["runs"][number]["job"], string>> = {
  plan: "plan",
  build: "build",
  review: "review",
  fix: "fix",
  resolve: "merge conflict",
  external: "external review",
  other: "other",
};

const MINUTE = 60_000;
/** From when a snapshot is called old at the least, and from when it says nothing about now. */
const OLD_MS = 10 * MINUTE;
const USELESS_MS = 60 * MINUTE;
/** How far ahead a snapshot may be: two clocks are never quite the same. */
const AHEAD_MS = 5 * MINUTE;

/** A report that comes seldom is late only after two were missed. */
export const oldAfter = ({ everySeconds }: StatusSnapshot): number =>
  Math.max(OLD_MS, 2.5 * everySeconds * 1000);

/** Whether a report is overdue, so that it may be out of date. */
export const isLate = (snapshot: StatusSnapshot, now: Date, arrivedAt = snapshot.readAt): boolean =>
  now.getTime() - arrivedAt.getTime() > oldAfter(snapshot);

/** Whether a snapshot says nothing about how things stand now. Its entries are not shown then. */
export function tooOld(snapshot: StatusSnapshot, now: Date, arrivedAt = snapshot.readAt): boolean {
  const age = now.getTime() - arrivedAt.getTime();
  return age > Math.max(USELESS_MS, 2 * oldAfter(snapshot)) || age < -AHEAD_MS;
}

/** A length of time in words, such as `2 d 3 h`. */
export function span(ms: number): string {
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
export function moment(at: Date, now: Date): Markup {
  const iso = at.toISOString();
  const ms = now.getTime() - at.getTime();
  const words = ms < 0 ? `in ${span(-ms)}` : `${span(ms)} ago`;
  return html`<time datetime="${iso}" title="${`${iso.slice(0, 16).replace("T", " ")} UTC`}"
    >${words}</time
  >`;
}

export const row = (name: string, value: Markup | string | null): Markup | null =>
  value === null
    ? null
    : html`<div>
        <dt>${name}</dt>
        <dd>${value}</dd>
      </div>`;

/** The page of one issue or pull request on this site. */
export function itemLink(
  repository: string,
  kind: SnapshotEntry["kind"],
  number: number,
  words: string,
  page: "/item" | "/copy" | "/settings/place" = "/item",
): Markup {
  const query = new URLSearchParams({ repo: repository, kind, number: String(number) });
  return html`<a href="${`${page}?${query.toString()}`}">${words}</a>`;
}

const VERDICTS = { pass: "passed", changes: "asks for changes", other: "gave no verdict" };

export function reviewsOf({ reviews }: SnapshotEntry): string | null {
  const now = reviews.filter(({ forThisHead, source }) => forThisHead && source !== "decline");
  if (now.length === 0) return null;
  return now.map(({ source, verdict }) => `${source}: ${VERDICTS[verdict]}`).join("; ");
}

/** Who has to act, why, and everything that is known about it, without its runs. `more`: rows of the caller. */
export function about(entry: SnapshotEntry, now: Date, more: Markup | null = null): Markup {
  const { repository, part, parent, parts, waitsFor, pullRequest } = entry;
  const time = (at: Date | null): Markup | null => (at === null ? null : moment(at, now));
  const issue = (number: number): Markup =>
    itemLink(repository, "issue", number, `#${String(number)}`);
  const each = parts.map(
    ({ number, issue: own, done }, index) =>
      html`${index === 0 ? null : "; "}${number}:
      ${own === null ? "not created yet" : issue(own)}${done ? ", done" : null}`,
  );
  return html`<p>
      ${WHO[entry.who]}. ${entry.assumed ? "It looks like this: " : null}${entry.cause}
    </p>
    <dl>
      ${row("Since", time(entry.since))}${row("Agent at work since", time(entry.doingSince))}${row("Hail looks again", time(entry.next))}${row("Reviews of this version", reviewsOf(entry))}${row(
        "Place in line",
        entry.place === null ? null : String(entry.place),
      )}${row("Order", givenPlaceSentence(entry.order))}${row(
        "Pull request",
        pullRequest === null
          ? null
          : itemLink(repository, "pull-request", pullRequest, `#${String(pullRequest)}`),
      )}${row("Waits for", waitsFor === null ? null : html`issue ${issue(waitsFor)}`)}${row("Part", parent === null ? null : html`${part ?? "?"} of issue ${issue(parent)}`)}${row("Parts", each.length === 0 ? null : html`${each}`)}${more}${row("What to do", entry.command)}
    </dl>`;
}

/** Whether Hail is alive, and how old that news is. */
export function header(snapshot: StatusSnapshot, now: Date, arrivedAt?: Date): Markup {
  const reportedAt = arrivedAt ?? snapshot.readAt;
  const age = now.getTime() - reportedAt.getTime();
  const read = moment(reportedAt, now);
  if (tooOld(snapshot, now, arrivedAt))
    return html`<p class="warning">
      <strong>How things stand now is not known.</strong>
      ${age < 0 ? "The time of the last report is ahead of the clock." : html`Hail last reported ${read}.`}
    </p>`;
  if (isLate(snapshot, now, arrivedAt))
    return html`<p class="warning">
      <strong>This may be out of date.</strong> Hail last reported ${read}.
    </p>`;
  return html`<p>
    ${WORKER[snapshot.worker.state]} ${arrivedAt === undefined ? "Read" : "Reported"} ${read}.
    <a href="/health">Health details</a>.
  </p>`;
}

/** The whole document. */
export function whole(
  heading: Markup,
  alive: Markup,
  content: Markup,
  { title, footer }: { readonly title: string; readonly footer: Markup | undefined },
): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        ${STATUS_PAGE_STYLE}
      </head>
      <body>
        <header>${heading} ${alive}</header>
        ${content} ${footer === undefined ? null : html`<footer>${footer}</footer>`}
      </body>
    </html> `.toString();
}
