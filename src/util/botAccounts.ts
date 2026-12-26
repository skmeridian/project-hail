/** Accounts that are programs, as the installation lists them: Hail itself and other bots. */
export interface BotAccounts {
  /** Stable account ids. */
  readonly ids: readonly string[];
  /** Their logins, where the installation wrote them. A second net only. */
  readonly logins: readonly string[];
}

/**
 * True when the account is a listed bot, by stable id or by login in any
 * case. Not every bot is flagged by its code host: one may work from the
 * account of an ordinary user.
 *
 * Invariant: either match is enough, because the answer only takes away. A
 * bot has no role, opts nothing in and approves nothing.
 */
export function isListedBot(
  account: { readonly id?: string | undefined; readonly login?: string | undefined },
  bots: BotAccounts,
): boolean {
  const { id = "", login = "" } = account;
  if (id !== "" && bots.ids.includes(id)) return true;
  const name = login.toLowerCase();
  return name !== "" && bots.logins.some((listed) => listed.toLowerCase() === name);
}
