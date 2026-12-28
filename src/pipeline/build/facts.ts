/** A fact the host read, or did not. Unknown and unreadable are both `ok: false`. */
export type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/** A usable digest is non-empty and has no surrounding whitespace. */
export function isDigest(value: string): boolean {
  return value !== "" && value === value.trim();
}

/** A role an account can hold. A higher role includes a lower one. */
export type HeldRole = "operator" | "maintainer" | "contributor" | "none";

/** Who did one thing, by the forge's account id and the role held then. */
export interface AccountRole {
  readonly accountId: string;
  readonly role: HeldRole;
}

/**
 * True when the account is a maintainer. An operator is one: a higher role
 * includes maintainer. A blank id is nobody.
 */
export function maintains(account: AccountRole): boolean {
  return (
    account.accountId !== "" &&
    !/\s/u.test(account.accountId) &&
    (account.role === "maintainer" || account.role === "operator")
  );
}

/** True when two labels are the same, without regard to case. */
export function sameLabel(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Milliseconds of an instant, or null when the text is not one. Blank edges
 * do not count: a time the host did not read cleanly is unreadable.
 */
export function atMillis(text: string): number | null {
  if (text === "" || text.trim() !== text) return null;
  const value = Date.parse(text);
  return Number.isFinite(value) ? value : null;
}
