import type { StatusSnapshot } from "../core/statusSnapshot.js";
import { MAX_BYTES, parseEnvelope } from "./wire.js";
import type { Envelope } from "./wire.js";
import { verifyBody } from "./signature.js";

/** The clocks of the two machines may differ by this much. */
const MAX_SKEW_MS = 5 * 60_000;

export type ReceiveResult =
  | { readonly kind: "store"; readonly envelope: Envelope; readonly arrivedAt: Date }
  | { readonly kind: "refused"; readonly status: 401 | 409 | 413 | 422 };

/**
 * Whether an envelope that arrived is taken. Pure; nothing of it is parsed
 * before its signature is good. An envelope whose facts were read long ago is
 * refused, although it is signed now: its age counts from its arrival, so the
 * page would show old facts as new ones.
 */
export function receive(input: {
  readonly raw: Uint8Array;
  readonly headers: { readonly time: string; readonly signature: string };
  readonly secrets: readonly string[];
  readonly now: Date;
  readonly stored: { readonly readAt: Date } | null;
}): ReceiveResult {
  if (input.raw.byteLength > MAX_BYTES) return { kind: "refused", status: 413 };
  if (verifyBody(input.secrets, input.headers, input.raw, input.now) !== "good") {
    return { kind: "refused", status: 401 };
  }
  const parsed = parseEnvelope(input.raw);
  if (!parsed.ok) return { kind: "refused", status: parsed.why === "size" ? 413 : 422 };
  if (input.stored !== null && parsed.envelope.readAt.getTime() <= input.stored.readAt.getTime()) {
    return { kind: "refused", status: 409 };
  }
  const { readAt, views } = parsed.envelope;
  const readTimes = [readAt, ...views.map(({ snapshot }) => snapshot.readAt)];
  if (readTimes.some((at) => Math.abs(at.getTime() - input.now.getTime()) > MAX_SKEW_MS)) {
    return { kind: "refused", status: 422 };
  }
  return { kind: "store", envelope: parsed.envelope, arrivedAt: input.now };
}

/** What this account may see, or null when no view names it. */
export function viewFor(envelope: Envelope, accountId: string): StatusSnapshot | null {
  return envelope.views.find(({ readers }) => readers.includes(accountId))?.snapshot ?? null;
}
