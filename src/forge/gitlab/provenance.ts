import { HostError } from "../types.js";
import type { ConsentGrant, EditHistory, Target } from "../types.js";
import type { GitLabApi } from "./api.js";
import { actorOf } from "./map.js";
import { mergeRequestPath } from "./reads.js";
import { asObject, int, list, optObject, optStr, str } from "./wire.js";

/** One label event that concerns the label asked about. */
interface LabelEvent {
  readonly id: number;
  readonly action: string;
  readonly user: unknown;
  readonly at: string;
}

/**
 * Who last added a label, from the resource label events of a merge request
 * and the labels it carries now.
 *
 * Invariants (fail closed):
 * - No grant unless the label is on the merge request now.
 * - The grant names the newest event for that label, by event id. If that
 *   event is not an `add`, the events and the label list contradict each
 *   other (a change raced the two reads) and the answer is `transient`,
 *   never a guess at an older event.
 * - An event whose user or user id is missing names nobody: no grant.
 * - Events for a label that has since been deleted carry no label and are
 *   skipped; a label set with no event on record yields no grant.
 */
export function labelGrantOf(
  mergeRequest: unknown,
  events: readonly unknown[],
  label: string,
): ConsentGrant | null {
  const labels = list(asObject(mergeRequest, "merge request"), "labels");
  if (!labels.includes(label)) return null;
  let newest: LabelEvent | undefined;
  for (const item of events) {
    const event = asObject(item, "label event");
    const named = optObject(event, "label");
    if (named === undefined || optStr(named, "name") !== label) continue;
    const id = int(event, "id", "label event");
    if (newest !== undefined && newest.id > id) continue;
    newest = {
      id,
      action: str(event, "action", "label event"),
      user: event["user"],
      at: str(event, "created_at", "label event"),
    };
  }
  if (newest === undefined) return null;
  if (newest.action !== "add") {
    throw new HostError("transient", "the label events and the label list disagree; read again");
  }
  if (typeof newest.user !== "object" || newest.user === null) return null;
  const actor = actorOf(newest.user, "label event user");
  return actor.id === undefined ? null : { actor: { ...actor, id: actor.id }, at: newest.at };
}

/**
 * Label provenance for merge requests. Only `labelAppliedBy` and
 * `labelAddedAt` are answered: the REST API does not report who last edited
 * a description or title, so `lastEditors` throws `unsupported` and the
 * `editHistory` capability stays false. Issues are refused, not guessed.
 */
export function gitlabLabelProvenance(api: GitLabApi): EditHistory & {
  labelAppliedBy(target: Target, label: string): Promise<ConsentGrant | null>;
} {
  const labelAppliedBy = async (target: Target, label: string): Promise<ConsentGrant | null> => {
    if (target.kind !== "pr") {
      throw new HostError("unsupported", "label provenance is read for merge requests only");
    }
    const path = mergeRequestPath(api, target, "/resource_label_events");
    const events = await api.all({ path, repo: target.repo });
    // The label list is read after the events, so a label removed meanwhile is seen as absent.
    const mergeRequest = await api.json({ path: mergeRequestPath(api, target), repo: target.repo });
    return labelGrantOf(mergeRequest, events, label);
  };
  return {
    lastEditors: () =>
      Promise.reject(
        new HostError("unsupported", "GitLab's REST API does not report who last edited a body"),
      ),
    labelAddedAt: async (target, label) => (await labelAppliedBy(target, label))?.at ?? null,
    labelAppliedBy,
  };
}
