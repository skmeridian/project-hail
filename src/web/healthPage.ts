/** A short, plain account of the worker and the shared health facts. Pure. */
import type { DueJob, HealthPause, PausedProgram, PauseReason } from "../core/statusHealth.js";
import type { StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { WORKER, isLate, moment, row, tooOld, whole } from "./pageParts.js";

const REASON: Readonly<Record<PauseReason, string>> = {
  allowance: "its allowance is used up",
  "sign-in": "a person has to sign it in on the computer of Hail",
  outdated: "a person has to update it on the computer of Hail",
  other: "the reason is not told here",
};

const PROGRAM: Readonly<Record<PausedProgram, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  aider: "Aider",
  other: "Another AI program",
  all: "Everything",
};

const DUE: Readonly<Record<DueJob, string>> = {
  "run.build-look": "plan",
  "run.internal-review": "review",
  "run.external-review": "external review",
  "run.fixer": "fix",
  "run.resolve-conflict": "solving a merge conflict",
  "run.update-branch": "bringing a branch up to date",
  "run.merge": "merge",
  "run.notice": "posting a notice",
  event: "news from the code host",
};

function fact(name: string, value: Markup | string): Markup {
  return row(name, value) ?? html``;
}

export function healthSentence(
  snapshot: StatusSnapshot,
  pauses: readonly HealthPause[],
  now: Date,
  arrivedAt?: Date,
): string {
  if (tooOld(snapshot, now, arrivedAt)) return "How things stand now is not known.";
  const late = isLate(snapshot, now, arrivedAt);
  // A late report knows nothing of the time since, so nothing waited longer because of it.
  const last = lastReported(snapshot, pauses, late ? snapshot.readAt : now);
  if (!late) return last ?? "All is well.";
  return `The report is overdue. ${last === null ? "The last one named nothing that is wrong now." : `The last one said: ${last}`}`;
}

/** The worst that a report says, or null when nothing is wrong. */
function lastReported(
  { health, worker }: StatusSnapshot,
  pauses: readonly HealthPause[],
  now: Date,
): string | null {
  if (worker.state !== "running") return WORKER[worker.state];
  if (health === null) return "Hail is running, but it did not report the rest.";
  if (health.mergingStopped) return "Merging is stopped by a person.";
  if (pauses.some(({ program }) => program === "all")) return "Everything is paused.";
  if (pauses.length > 0) return "Some AI programs are paused.";
  if (health.oldestDue !== null && now.getTime() - health.oldestDue.since.getTime() > 30 * 60_000)
    return "A job has waited for more than 30 minutes.";
  return null;
}

function pauseLine({ program, reason, until }: HealthPause, now: Date): Markup {
  const ends =
    until === null ? "It stays until a person ends it." : html`It ends ${moment(until, now)}.`;
  return html`${PROGRAM[program]}: ${REASON[reason]}. ${ends}`;
}

/** The health page for one checked snapshot, including reports that do not include health facts. */
export function healthPage(
  snapshot: StatusSnapshot,
  options: { readonly now: Date; readonly arrivedAt?: Date; readonly footer?: Markup },
): string {
  const { now, arrivedAt, footer } = options;
  const health = snapshot.health;
  // A pause can have ended since the report.
  const pauses = health?.pauses.filter(({ until }) => until === null || until > now) ?? [];
  const stamp = arrivedAt ?? snapshot.readAt;
  const rows: Markup[] = [];
  const useless = tooOld(snapshot, now, arrivedAt);
  if (!useless) rows.push(fact("Worker", WORKER[snapshot.worker.state]));
  if (useless) {
    // Nothing of such a report says how it is now.
  } else if (health === null) {
    rows.push(fact("Merging", "Hail did not report this."));
    rows.push(fact("Pauses", "Hail did not report this."));
    rows.push(fact("Waiting longest", "Hail did not report this."));
  } else {
    rows.push(
      fact(
        "Merging",
        health.mergingStopped
          ? html`Stopped by a person. On the computer of Hail,
              <code>hail kill-switch off</code> lets it go on.`
          : "On.",
      ),
    );
    rows.push(
      fact(
        "Pauses",
        pauses.length === 0
          ? "None."
          : html`<ul>
              ${pauses.map((pause) => html`<li>${pauseLine(pause, now)}</li>`)}
            </ul>`,
      ),
    );
    rows.push(
      fact(
        "Waiting longest",
        health.oldestDue === null
          ? "None."
          : html`${DUE[health.oldestDue.job]}, since ${moment(health.oldestDue.since, now)}.`,
      ),
    );
  }
  rows.push(fact("Reported", moment(stamp, now)));
  const title = "How Hail is doing";
  return whole(
    html`<h1>${title}</h1>`,
    html`<p class="state"><strong>${healthSentence(snapshot, pauses, now, arrivedAt)}</strong></p>`,
    html`<main>
      <dl>${rows}</dl>
      <p><a href="/">All issues and pull requests</a></p>
    </main>`,
    { title, footer },
  );
}
