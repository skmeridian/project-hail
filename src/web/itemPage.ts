/** The page of one issue or pull request. Pure. No script and no outside address. */
import type { PathStep, SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import {
  STATES,
  WHAT,
  WORK,
  about,
  header,
  itemLink,
  moment,
  row,
  span,
  tooOld,
  whole,
} from "./pageParts.js";
import { isOver } from "./placePage.js";

type Run = SnapshotEntry["runs"][number];
export const ENDED: Readonly<Record<Run["ended"], string>> = {
  running: "at work",
  done: "done",
  failed: "failed",
  unknown: "not on record",
};
export const UNKNOWN = "not known";
export const dollars = (usd: number): string => `$${usd.toFixed(2)}`;
const count = (number: number, one: string): string =>
  `${number.toLocaleString("en-US")} ${number === 1 ? one : `${one}s`}`;

function runRow(run: Run, now: Date): Markup {
  const until = run.endedAt ?? (run.ended === "running" ? now : null);
  const cells: readonly (readonly [string, Markup | string])[] = [
    ["Work", WORK[run.job]],
    ["Model", run.model ?? UNKNOWN],
    ["Effort", run.effort ?? UNKNOWN],
    ["Began", moment(run.startedAt, now)],
    ["Took", until === null ? UNKNOWN : span(until.getTime() - run.startedAt.getTime())],
    ["Result", ENDED[run.ended]],
    ["Tokens", run.tokens === null ? UNKNOWN : run.tokens.toLocaleString("en-US")],
    ["Cost", run.costUsd === null ? UNKNOWN : dollars(run.costUsd)],
  ];
  return html`<tr>
    ${cells.map(([name, value]) => html`<td data-label="${name}">${value}</td>`)}
  </tr>`;
}

const COLUMNS = ["Work", "Model", "Effort", "Began", "Took", "Result", "Tokens", "Cost"];

const STEP_WORDS: Readonly<Record<PathStep, string>> = {
  "opted-in": "A maintainer asked Hail for it",
  planned: "An AI finished its look for a plan",
  built: "The change was built",
  "review-passed": "A review passed",
  "changes-requested": "A review asked for changes",
  merged: "Merged",
  closed: "Closed",
};

function pathOf({ path = [] }: SnapshotEntry, now: Date): Markup | null {
  if (path.length === 0) return null;
  return html`<h2>What happened</h2>
    <ol>
      ${path.map(({ step, at }) => html`<li>${STEP_WORDS[step]}, ${moment(at, now)}</li>`)}
    </ol>`;
}

export function costOf({ costUsd, unpriced }: SnapshotEntry["usage"]): string {
  if (costUsd === null) return UNKNOWN;
  if (unpriced === 0) return dollars(costUsd);
  return `at least ${dollars(costUsd)}; the cost of ${count(unpriced, "run")} is not known`;
}

function work({ runs, usage }: SnapshotEntry, now: Date): Markup {
  if (usage.runs === 0) return html`<p>Nothing is on record.</p>`;
  const table = html`<table class="runs">
    <thead>
      <tr>
        ${COLUMNS.map((name) => html`<th scope="col">${name}</th>`)}
      </tr>
    </thead>
    <tbody>
      ${runs.map((run) => runRow(run, now))}
    </tbody>
  </table>`;
  return html`<dl>
      ${row("Runs", usage.runs.toLocaleString("en-US"))}${row("Tokens", usage.tokens.toLocaleString("en-US"))}${row("Cost", costOf(usage))}
    </dl>
    ${runs.length === 0 ? null : table}${usage.runs > runs.length ? html`<p class="note">The newest ${runs.length} of ${usage.runs}.</p>` : null}`;
}

/** The issues that a pull request was built for, as far as the snapshot has them. */
export function builtFor(
  entry: SnapshotEntry,
  { issues }: StatusSnapshot,
): readonly SnapshotEntry[] {
  if (entry.kind !== "pull-request") return [];
  return issues.entries.filter(
    ({ repository, pullRequest }) =>
      repository === entry.repository && pullRequest === entry.number,
  );
}

function builtForRow(entry: SnapshotEntry, snapshot: StatusSnapshot): Markup | null {
  const own = builtFor(entry, snapshot);
  return own.length === 0
    ? null
    : row(
        "Built for",
        html`${own.map(({ repository, number }) => itemLink(repository, "issue", number, `issue #${String(number)}`))}`,
      );
}

/** The page of one entry of this snapshot. A snapshot that is too old says nothing about it. */
export function itemPage(
  snapshot: StatusSnapshot,
  entry: SnapshotEntry,
  options: {
    readonly now: Date;
    readonly arrivedAt?: Date;
    readonly footer?: Markup;
    readonly mayChange?: boolean;
  },
): string {
  const { now, arrivedAt, footer } = options;
  const title = `${WHAT[entry.kind]} ${entry.repository}#${String(entry.number)}`;
  const content = tooOld(snapshot, now, arrivedAt)
    ? null
    : html`<p class="state">
          <strong>${STATES[entry.state][1]}</strong
          >${entry.shadow === true ? " · Hail only looks" : null}
        </p>
        ${about(entry, now, builtForRow(entry, snapshot))} ${pathOf(entry, now)}
        <h2>What was run</h2>
        ${work(entry, now)}`;
  return whole(
    html`<h1>${title}</h1>`,
    header(snapshot, now, arrivedAt),
    html`<main>
      ${content}
      <p>${itemLink(entry.repository, entry.kind, entry.number, "Copy for my AI", "/copy")}</p>
      ${
        options.mayChange === true && !isOver(entry)
          ? html`<p>
              ${itemLink(entry.repository, entry.kind, entry.number, "Change its place in line", "/settings/place")}
            </p>`
          : null
      }
      <p><a href="/">All issues and pull requests</a></p>
    </main>`,
    { title, footer },
  );
}
