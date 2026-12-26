/**
 * Who took which turn of a pull request, read from Hail's own records: what
 * rotation continues from, and what the independence rule compares with.
 */
import type { VerdictRecord } from "../../core/types.js";
import type { RoleAssignment } from "../../runners/types.js";
import type { Ticket } from "./agentTurn.js";
import type { Scope } from "./common.js";
import { recordFact, standingRow } from "./effect.js";
import type { AgentStepDeps } from "./ports.js";
import { INTERNAL_SOURCE } from "./reviewAtHead.js";

/** The record of whose turn a fix round used, keyed by the round's number: `{ turnOf: id }`. */
export const FIX_TURN_EFFECT = "fix-turn";

const text = (value: unknown): string[] => (typeof value === "string" ? [value] : []);

/** What a verdict's detail keeps when the reviewer stood in for another: whose turn it used. */
export function turnDetail(ticket: Ticket): { readonly turnOf?: string } {
  return ticket.turnOf === ticket.runner.id ? {} : { turnOf: ticket.turnOf };
}

/** Whose turns the reviews of one source used, oldest first. A carried verdict was no turn. Pure. */
export function reviewTurns(records: readonly VerdictRecord[]): string[] {
  return records
    .filter((record) => record.carriedFrom === undefined)
    .flatMap((record) => text(record.detail["turnOf"] ?? record.runner));
}

/**
 * The agents whose findings stand at `head`: from the newest row of each
 * source, when it asks for changes. An external reviewer that is no agent of
 * this installation has no id here. Pure.
 *
 * @throws when an internal review names no agent: who raised the findings is
 * then unknown, which is never read as "nobody to keep away from".
 */
export function reviewersAt(records: readonly VerdictRecord[], head: string): string[] {
  const newest = new Map<string, VerdictRecord>();
  for (const record of records) {
    if (record.headSha !== head) continue;
    const known = newest.get(record.source);
    if (known === undefined || (record.seq ?? Infinity) >= (known.seq ?? 0)) {
      newest.set(record.source, record);
    }
  }
  const agents = [...newest.values()].flatMap(({ source, verdict, runner }) => {
    if (verdict !== "changes") return [];
    if (runner === undefined && source === INTERNAL_SOURCE) {
      throw new Error("the record of an internal review names no agent");
    }
    return runner ?? [];
  });
  return [...new Set(agents)];
}

const keyOf = (threadKey: string, round: number) => ({
  ...{ threadKey, kind: FIX_TURN_EFFECT },
  key: String(round),
});

const rotates = (role: RoleAssignment): boolean => (role.rotateEveryRounds ?? 0) > 0;

/**
 * Records whose turn fix round `round` used. Bound to no head, so a retry of
 * a head does not make the rotation forget it. A role that does not rotate
 * leaves no record.
 */
export async function recordFixTurn(
  deps: AgentStepDeps,
  scope: Scope,
  threadKey: string,
  role: RoleAssignment,
  round: number,
  ticket: Ticket,
): Promise<void> {
  if (!rotates(role)) return;
  await recordFact(deps.kit, scope, keyOf(threadKey, round), { turnOf: ticket.turnOf });
}

/** Whose turns the fix rounds before `round` used, oldest first. A round without a record is left out. */
export async function fixTurns(
  deps: AgentStepDeps,
  scope: Scope,
  threadKey: string,
  role: RoleAssignment,
  round: number,
): Promise<string[]> {
  const turns: string[] = [];
  if (!rotates(role)) return turns;
  for (let past = 1; past < round; past += 1) {
    const row = await standingRow(deps.kit, scope, keyOf(threadKey, past));
    turns.push(...text(row?.detail?.["turnOf"]));
  }
  return turns;
}
