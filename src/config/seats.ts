/**
 * Agent ids named by a seat. Failover may be an id or `{ agent, model, effort }`.
 * The first object that sets a model or an effort wins for that agent. An object
 * that sets neither matches a plain id: the role's model is dropped and its effort is kept.
 */
import type { FailoverEntry, WhenRule } from "./schema/agents.js";

export type { FailoverEntry, WhenRule };

/** The agent id of one failover entry. */
export function failoverId(entry: FailoverEntry): string {
  return typeof entry === "string" ? entry : entry.agent;
}

/** Agent ids of a failover list, in order. */
export function failoverIds(entries: readonly FailoverEntry[]): string[] {
  return entries.map(failoverId);
}

/** Model and effort written on failover objects. The first such object for an agent wins. */
export function failoverSpecsOf(
  entries: readonly FailoverEntry[],
): Record<string, { readonly model?: string; readonly effort?: string }> {
  const specs: Record<string, { model?: string; effort?: string }> = {};
  for (const entry of entries) {
    if (typeof entry === "string" || Object.hasOwn(specs, entry.agent)) continue;
    if (entry.model === undefined && entry.effort === undefined) continue;
    specs[entry.agent] = {
      ...(entry.model === undefined ? {} : { model: entry.model }),
      ...(entry.effort === undefined ? {} : { effort: entry.effort }),
    };
  }
  return specs;
}

interface RuleAgents {
  readonly agents?: readonly string[] | undefined;
  readonly failover?: readonly FailoverEntry[] | undefined;
}

/** Agents a `when` list names, in the rules' order. */
export function whenAgentIds(rules: readonly RuleAgents[] | undefined): string[] {
  if (rules === undefined) return [];
  return rules.flatMap((rule) => [...(rule.agents ?? []), ...failoverIds(rule.failover ?? [])]);
}

/** Every agent a seat may run: its list, its pin, its backups and its rules. */
export function seatAgentIds(seat: {
  readonly agents?: readonly string[] | undefined;
  readonly pinned?: string | undefined;
  readonly failover?: readonly FailoverEntry[] | undefined;
  readonly when?: readonly RuleAgents[] | undefined;
}): string[] {
  return [
    ...new Set([
      ...(seat.agents ?? []),
      ...(seat.pinned === undefined ? [] : [seat.pinned]),
      ...failoverIds(seat.failover ?? []),
      ...whenAgentIds(seat.when),
    ]),
  ];
}
