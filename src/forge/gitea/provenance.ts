import { HostError } from "../types.js";
import type { ConsentGrant, EditHistory, Target } from "../types.js";
import { assertOwnRepo } from "./context.js";
import type { GiteaContext } from "./context.js";
import { toActor } from "./mappers.js";
import { listAll } from "./paginate.js";
import { issuePath } from "./readMisc.js";
import { asWire, int, isWire, optStr, optWire, str } from "./wire.js";

/**
 * The timeline entry type of a label change, and the `body` of one that
 * added the label. Neither value is listed in the API reference (the type is
 * a plain string there); both are how the products spell it. A different
 * spelling makes every read below yield no grant or an error: never a grant
 * for the wrong account.
 */
const LABEL_EVENT = "label";
const LABEL_ADDED = "1";

/**
 * Who last added a label, from an issue timeline and the labels the pull
 * request carries now.
 *
 * Invariants (fail closed):
 * - No grant unless the label is on the pull request now.
 * - The grant names the newest label entry for that label, by entry id. If
 *   that entry does not say "added", the timeline and the label list
 *   contradict each other and the answer is `transient`, never a guess at an
 *   older entry.
 * - An entry without a user, or whose user has no id, names nobody: no grant.
 */
export function labelGrantOf(
  timeline: readonly unknown[],
  labelsNow: readonly string[],
  label: string,
): ConsentGrant | null {
  if (!labelsNow.includes(label)) return null;
  let newest: { id: number; body: string; user: unknown; at: string } | undefined;
  for (const item of timeline) {
    const entry = asWire(item, "timeline entry");
    if (optStr(entry, "type") !== LABEL_EVENT) continue;
    if (optStr(optWire(entry, "label") ?? {}, "name") !== label) continue;
    const id = int(entry, "id", "timeline entry");
    if (newest !== undefined && newest.id > id) continue;
    newest = {
      id,
      body: optStr(entry, "body") ?? "",
      user: entry["user"],
      at: str(entry, "created_at", "timeline entry"),
    };
  }
  if (newest === undefined) return null;
  if (newest.body !== LABEL_ADDED) {
    throw new HostError("transient", "the timeline and the label list disagree; read again");
  }
  if (!isWire(newest.user) || optStr(newest.user, "login") === undefined) return null;
  const actor = toActor(newest.user, "timeline entry user");
  return actor.id === undefined ? null : { actor: { ...actor, id: actor.id }, at: newest.at };
}

/**
 * Label provenance for pull requests. Only `labelAppliedBy` and
 * `labelAddedAt` are answered: no documented route reports who last edited a
 * body or title, so `lastEditors` throws `unsupported` and the `editHistory`
 * capability stays false. The whole timeline is read or the read fails with
 * `truncated`; the labels are read after it, so a label removed meanwhile is
 * seen as absent.
 */
export function createLabelProvenance(context: GiteaContext): EditHistory & {
  labelAppliedBy(target: Target, label: string): Promise<ConsentGrant | null>;
} {
  const labelAppliedBy = async (target: Target, label: string): Promise<ConsentGrant | null> => {
    assertOwnRepo(context, target.repo);
    if (target.kind !== "pr") {
      throw new HostError("unsupported", "label provenance is read for pull requests only");
    }
    const timeline = await listAll(context, issuePath(target, "/timeline"), { repo: target.repo });
    const labels = await listAll(context, issuePath(target, "/labels"), {
      repo: target.repo,
      paged: false,
    });
    const names = labels.map((entry) => str(asWire(entry, "label"), "name", "label"));
    return labelGrantOf(timeline, names, label);
  };
  return {
    lastEditors: () =>
      Promise.reject(
        new HostError("unsupported", "the API does not report who last edited a body or title"),
      ),
    labelAddedAt: async (target, label) => (await labelAppliedBy(target, label))?.at ?? null,
    labelAppliedBy,
  };
}
