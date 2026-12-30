/** The status page: one snapshot as a whole HTML document. Pure. No script and no outside address. */
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { STATES, WHAT, WORK, about, header, itemLink, tooOld, whole } from "./pageParts.js";
import type { Group } from "./pageParts.js";

const HEADINGS: Readonly<Record<Group, string>> = {
  person: "Needs somebody",
  now: "Running now",
  line: "Waiting",
  rest: "Everything else",
};
const GROUPS: readonly Group[] = ["person", "now", "line", "rest"];

/** The run at work now, in words. */
function atWork({ runs }: SnapshotEntry): Markup | null {
  const run = runs.find(({ ended }) => ended === "running");
  if (run === undefined) return null;
  const words = [WORK[run.job], run.model, run.effort].filter((value) => value !== null);
  return html`<p>At work: ${words.join(" · ")}</p>`;
}

function card(entry: SnapshotEntry, now: Date): Markup {
  const [group, words] = STATES[entry.state];
  const name = `${entry.repository}#${String(entry.number)}`;
  return html`<li class="card ${group}">
    <h3>${itemLink(entry.repository, entry.kind, entry.number, name)}</h3>
    <p class="state">
      <strong>${words}</strong> ·
      ${WHAT[entry.kind]}${entry.shadow === true ? " · Hail only looks" : null}
    </p>
    ${group === "now" ? atWork(entry) : null}${about(entry, now)}
  </li>`;
}

function section(
  group: Group,
  entries: readonly SnapshotEntry[],
  now: Date,
  complete: boolean,
): Markup | null {
  const own = entries
    .filter(({ state }) => STATES[state][0] === group)
    // Those with a place come first, in that order; the others stay as they are.
    .sort((a, b) => (group === "line" ? (a.place ?? Infinity) - (b.place ?? Infinity) || 0 : 0));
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

function body(
  snapshot: StatusSnapshot,
  chosen: string | null,
  now: Date,
  settings: boolean,
): Markup {
  const { pullRequests, issues } = snapshot;
  const all = [...pullRequests.entries, ...issues.entries];
  const entries = all.filter(({ repository }) => chosen === null || repository === chosen);
  const repositories = [...new Set(all.map(({ repository }) => repository))].sort();
  const missing = pullRequests.total - pullRequests.shown + issues.total - issues.shown;
  const more =
    missing > 0 ? html`<p class="note">${missing} more are not shown on this page.</p>` : null;
  const none = html`<p>
    ${chosen === null ? (missing > 0 ? "Hail works on something, but nothing of it is shown on this page." : "Hail works on nothing now.") : missing > 0 ? "Nothing of this repository is among what this page shows. There is more that it does not show." : "Nothing of this repository is on this page."}
  </p>`;
  return html`${filter(repositories, chosen)}
    <main>
      <p>
        <a href="/copy">Copy for my AI</a
        >${settings ? html` · <a href="/settings">Settings</a>` : null}
      </p>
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
    /** Whether this person may change settings. */
    readonly settings?: boolean;
  },
): string {
  const { now, title = "Hail", repo, arrivedAt, footer, settings = false } = options;
  const content = tooOld(snapshot, now, arrivedAt)
    ? html`<main></main>`
    : body(snapshot, repo ?? null, now, settings);
  return whole(html`<h1>${title}</h1>`, header(snapshot, now, arrivedAt), content, {
    title,
    footer,
  });
}
