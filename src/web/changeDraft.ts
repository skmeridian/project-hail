/** What a person saw and asks for, carried by the page itself between looking and confirming. Pure. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ChangeEntry, OrderEntry } from "./changeMessage.js";

export type Ask =
  { readonly set: readonly ChangeEntry[] } | { readonly order: readonly OrderEntry[] };
export interface Draft {
  readonly nonce: string;
  readonly ask: Ask;
  readonly revision: number;
  readonly before: readonly unknown[];
}

const PURPOSE = "hail-change-draft-v1";
const TEN_MINUTES = 10 * 60_000;
const MAX_BYTES = 24 * 1024;
const mac = (secret: string, session: string, until: string, body: string): string =>
  createHmac("sha256", secret).update(`${PURPOSE}\n${session}\n${until}\n${body}`).digest("hex");

/** `session`: the cookie, so that a page of one person is worth nothing to another. */
export function writeDraft(secret: string, session: string, draft: Draft, now: Date): string {
  const body = Buffer.from(JSON.stringify(draft), "utf8").toString("base64url");
  const until = String(now.getTime() + TEN_MINUTES);
  return `${body}.${until}.${mac(secret, session, until, body)}`;
}

/** Null: not written for this session, changed, or older than ten minutes. */
export function readDraft(
  secret: string,
  session: string,
  text: string,
  now: Date,
): { readonly draft: Draft; readonly until: number } | null {
  if (text.length > MAX_BYTES) return null;
  const [body = "", untilText = "", signature = "", ...more] = text.split(".");
  if (more.length > 0 || !/^[a-f0-9]{64}$/u.test(signature)) return null;
  const expected = mac(secret, session, untilText, body);
  if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) return null;
  const until = Number(untilText);
  if (until <= now.getTime()) return null;
  // Only this site can have written it, so its shape is known.
  return { draft: JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Draft, until };
}

/** The text that is signed for Hail. */
export function messageOf(
  draft: Pick<Draft, "ask" | "revision">,
  identity: {
    readonly site: string;
    readonly account: string;
    readonly id: string;
    readonly at: Date;
  },
): string {
  return JSON.stringify({
    schema: 1,
    site: identity.site,
    id: identity.id,
    account: identity.account,
    at: identity.at.toISOString(),
    revision: draft.revision,
    ...draft.ask,
  });
}
