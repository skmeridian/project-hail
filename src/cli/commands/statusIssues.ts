/** The issues in the answer of `hail status`, for people and for `--json`. Pure. */
import { givenPlaceSentence } from "../../core/issueStatus.js";
import type { IssueStatusEntry } from "../../core/issueStatusRead.js";
import type { WhoActs } from "../../core/statusReasons.js";
import { plain, time } from "./decisions.js";

export const ACTS: Readonly<Record<WhoActs, string>> = {
  nobody: "nobody has to act",
  author: "the author must act",
  maintainer: "a maintainer must act",
  operator: "the operator of Hail must act",
};

/** A span in words, such as `2 d 3 h` or `14 min`. Pure. */
export function spanOf(from: Date, to: Date): string {
  const minutes = Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60_000));
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24];
  if (days > 0) return `${String(days)} d ${String(hours)} h`;
  return hours > 0 ? `${String(hours)} h ${String(minutes % 60)} min` : `${String(minutes)} min`;
}

const MAX_NAME = 200;
/** As a thread key names it; with the code host only where the answer has issues of several. */
const nameOf = ({ facts }: IssueStatusEntry, withHost = false): string =>
  `${plain(facts.repo.slice(0, MAX_NAME))}#${String(facts.issue)}${withHost ? `@${plain(facts.forge.slice(0, MAX_NAME))}` : ""}`;
const severalHosts = (entries: readonly IssueStatusEntry[]): boolean =>
  new Set(entries.map(({ facts }) => facts.forge)).size > 1;

/** One issue for `--json`. The shape is a contract with scripts and assistants. */
export function issueJsonOf(entry: IssueStatusEntry): Record<string, unknown> {
  const { facts, status } = entry;
  return {
    issue: nameOf(entry),
    forge: facts.forge,
    state: status.state,
    whoActs: status.who,
    cause: status.cause,
    causeCode: status.code,
    certainty: status.certainty,
    since: status.since,
    nextLookAt: status.nextLookAt,
    doing: status.doing,
    command: status.command,
    place: facts.place ?? null,
    order: facts.order ?? null,
    pullRequest: facts.pullNumber,
    parent: facts.parentIssue,
    part: facts.part,
    parts: facts.parts,
    waitsFor: status.waitsFor,
    attempts: facts.attempts,
    round: facts.round,
    held: facts.held,
    unknown: status.unknown,
  };
}

const placeText = ({ place, order }: IssueStatusEntry["facts"]): string =>
  [place == null ? null : `Place in line: ${String(place)}.`, givenPlaceSentence(order)]
    .filter((sentence) => sentence !== null)
    .join(" ");

function headline(entry: IssueStatusEntry): string {
  const { status } = entry;
  const looks = status.certainty === "assumption" ? "It looks like this: " : "";
  const front = status.waitsFor === null ? "" : ` It waits for issue #${String(status.waitsFor)}.`;
  return `${ACTS[status.who]}. ${looks}${status.cause}${front}`;
}

/** Issues for people, one text each. */
export function issueTextsOf(entries: readonly IssueStatusEntry[], now: Date): string[] {
  const withHost = severalHosts(entries);
  return entries.map((entry) => issueTextOf(entry, now, withHost));
}

/** One issue for people. The first two lines are the answer. */
export function issueTextOf(entry: IssueStatusEntry, now: Date, withHost = false): string {
  const { facts, status } = entry;
  const age =
    status.since === null ? "" : `Since ${time(status.since)} (${spanOf(status.since, now)}). `;
  const move = status.command === null ? "" : `To move it, write ${status.command} on the issue.`;
  const lines = [`Issue ${nameOf(entry, withHost)}: ${headline(entry)}`, `${age}${move}`.trim()];
  lines.push(placeText(facts));
  if (status.doing !== null) lines.push(`The agent now: ${status.doing}`);
  if (status.nextLookAt !== null) lines.push(`Hail looks again: ${time(status.nextLookAt)}`);
  if (facts.pullNumber !== null) lines.push(`Pull request: #${String(facts.pullNumber)}`);
  if (facts.parentIssue !== null) {
    lines.push(`Part ${String(facts.part ?? "?")} of issue #${String(facts.parentIssue)}`);
  }
  if (facts.parts.length > 0) {
    const parts = facts.parts.map(({ number, issue, done }) => {
      const where = issue === null ? "not created yet" : `#${String(issue)}`;
      return `${String(number)} ${where}${done ? " done" : ""}`;
    });
    lines.push(`Parts: ${parts.join(", ")}`);
  }
  lines.push(
    `State: ${status.state}. Round ${String(facts.round)}, failed attempts ${String(facts.attempts)}. Read ${time(now)}.`,
    status.unknown.length === 0 ? "" : `Not known: ${status.unknown.join("; ")}`,
  );
  return `${lines.filter((line) => line !== "").join("\n")}\n`;
}

/** The issues in the list, one line each. Empty when Hail knows of none. */
export function issuesListText(
  entries: readonly IssueStatusEntry[],
  total: number,
  counts: ReadonlyMap<string, number>,
  readAt: Date,
  most: number,
): string {
  if (total === 0) return "";
  const withHost = severalHosts(entries);
  const rows = entries.slice(0, most).map((entry) => {
    const { state, since, command } = entry.status;
    const age = since === null ? "" : `, for ${spanOf(since, readAt)}`;
    const move = command === null ? "" : ` Write ${command} on the issue.`;
    const place = placeText(entry.facts);
    return `${nameOf(entry, withHost)}  ${state}${age}: ${headline(entry)}${place === "" ? "" : ` ${place}`}${move}\n`;
  });
  const states = [...counts].map(([state, count]) => `${String(count)} ${state}`).join(", ");
  const rest = total - rows.length;
  return [
    `\n${String(total)} issue(s) to build: ${states}.\n`,
    ...rows,
    ...(rest > 0 ? [`${String(rest)} more not shown; use --repo to see fewer\n`] : []),
  ].join("");
}
