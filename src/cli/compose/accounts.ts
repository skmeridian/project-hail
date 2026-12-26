import type { HailConfig } from "../../config/types.js";
import type { AgentAccount } from "../../pipeline/handlers/ports.js";

/** What decides which account one subscription agent belongs to. */
export interface AccountMember {
  readonly agentId: string;
  /** The agent's `account` setting. */
  readonly named?: string;
  /** Where the CLI keeps its sign-in: the name of the variable, or of the adapter that has none. */
  readonly signIn: string;
  /** The CLI renews its sign-in file, so two runs at once can spoil it. */
  readonly renews: boolean;
}

/**
 * The account of each subscription agent. Pure.
 *
 * Invariants:
 * - Agents that name one account share it on every host. Without a name the
 *   agents that use the same sign-in directory share one on their own host.
 * - The operator's `max_runs` wins. Without it an account is limited to one
 *   run as soon as the CLI of one of its agents renews its sign-in file.
 * - A run whose worker died frees its place after `leaseMs` (`jobs.lease`).
 * - The account's text holds names from the configuration, never a path.
 */
export function agentAccounts(
  accounts: HailConfig["accounts"],
  members: readonly AccountMember[],
  leaseMs: number,
): ReadonlyMap<string, AgentAccount> {
  const keyOf = (member: AccountMember): string =>
    member.named === undefined ? `dir:${member.signIn}` : `name:${member.named}`;
  const renewing = new Set(members.filter((member) => member.renews).map(keyOf));
  return new Map(
    members.map((member) => {
      const account = keyOf(member);
      const settings = member.named === undefined ? undefined : accounts[member.named];
      return [
        member.agentId,
        {
          account,
          maxRuns: settings?.max_runs ?? (renewing.has(account) ? 1 : null),
          everyHost: member.named !== undefined,
          leaseMs,
          whenBusy: settings?.when_busy ?? "wait",
        },
      ];
    }),
  );
}
