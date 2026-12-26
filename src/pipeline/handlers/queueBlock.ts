import { evaluateGate } from "../gate/evaluate.js";
import { DEFAULT_GATE_CONFIG } from "../gate/inputs.js";
import { conditionsAtQueue, noHumanChangesRequested, threadsResolved } from "../gate/predicates.js";
import type { Predicate } from "../gate/predicates.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";
import type { GateFacts } from "./gateFacts.js";

/** The kill switch as a {@link QueueBlock}. It is no condition of the gate's list; the merge asks for it itself. */
const KILL_SWITCH = "kill-switch";

/** A person's `off` in a comment as a {@link QueueBlock}. For the gate it is a part of consent, whose other parts take nothing back. */
const OFF = "off";

/** Something that says that a queued pull request must not merge now, although the gate passed before. */
export interface QueueBlock {
  /** The id of the gate's condition, `kill-switch` or `off`. */
  readonly what: string;
  /** The gate's words for a notice. Null: it could not be read, which counts as blocked. */
  readonly detail: string | null;
}

/** Reason of the notice that Hail's own check on the queue's commit is pending because of a block. */
export const QUEUE_CHECK_PENDING = "queue-check-pending";
/** The same when a person requested changes, so that an earlier notice about a thread does not hide it. */
export const QUEUE_CHANGES_REQUESTED = "queue-changes-requested";

/** Fixed words for the check itself: what is in the way and what lifts it, or that it could not be read. */
const WORDS: Readonly<Record<string, readonly [known: string, unread: string]>> = {
  [KILL_SWITCH]: [
    "An operator stopped all merging. It goes on when an operator allows merging again.",
    "Hail could not read whether an operator stopped all merging.",
  ],
  [OFF]: [
    "A person switched Hail off for this pull request with a comment. Opt the pull request in again.",
    "Hail could not read whether a person switched it off for this pull request.",
  ],
  hold: [
    "A merge hold is in force. Lift the hold.",
    "Hail could not read whether a merge hold is in force.",
  ],
  "human-review": [
    "A person requested changes. That person has to approve, or somebody who may lift a hold has to clear the request.",
    "Hail could not read whether a person requested changes.",
  ],
  "threads-resolved": [
    "A review thread is open, or was resolved without an answer. Answer and resolve it.",
    "Hail could not read whether a review thread is open.",
  ],
};

const judge = (predicates: readonly Predicate[], { snapshot, inputs }: GateFacts) =>
  evaluateGate(predicates, snapshot, { config: DEFAULT_GATE_CONFIG, inputs });

/**
 * What blocks the merge of a queued pull request now: the kill switch, a
 * person's `off`, and the gate's own conditions that take a success back
 * (`conditionsAtQueue`): a hold, a person's request for changes and a review
 * thread. Pure.
 *
 * Invariants:
 * - What could not be read counts as there. `facts` null: nothing could be read.
 * - An `off` and a hold count from the moment they are written, whether or
 *   not a job handled the comment.
 * - Consent is not in it. Taking the opt-in away says that Hail must not
 *   drive the pull request, and not that it must not merge. An `off` is a
 *   stop in a person's words (ADR 0011).
 *
 * @param killSwitch Null when it could not be read.
 */
export function queueBlocks(facts: GateFacts | null, killSwitch: boolean | null): QueueBlock[] {
  const blocks: QueueBlock[] = [];
  if (killSwitch !== false) {
    blocks.push({ what: KILL_SWITCH, detail: killSwitch === null ? null : "" });
  }
  const off = facts?.off ?? null;
  if (off !== false) blocks.push({ what: OFF, detail: off === null ? null : "" });
  for (const condition of conditionsAtQueue("takes-back")) {
    const what = condition.id;
    const result = facts === null ? null : judge([condition], facts);
    if (result?.kind === "pass") continue;
    const read =
      facts?.snapshot.pr.ok === true && condition.inputs.every((field) => facts.snapshot[field].ok);
    blocks.push({ what, detail: read ? (result?.blockers[0]?.message ?? null) : null });
  }
  return blocks;
}

/** Whether Hail may work on the pull request: a trusted author and the opt-in, by the gate's own conditions. Pure. */
export function mayAct(facts: GateFacts): boolean {
  return judge(conditionsAtQueue("needed"), facts).kind === "pass";
}

/** Whether a person switched Hail off, so that it says nothing more on the pull request. Pure. */
export function isSwitchedOff(blocks: readonly QueueBlock[]): boolean {
  return blocks.some(({ what, detail }) => what === OFF && detail !== null);
}

/**
 * Whether a comment or an event waits for its job and may be a command, so
 * that there is no new success yet. It takes none back: what does is read
 * from the comment itself. Pure.
 */
export function hasUnheard({ inputs: { newComments } }: GateFacts): boolean {
  return !newComments.ok || newComments.value !== false;
}

/** What the check says about `blocks`. Fixed words only. Pure. */
export function blockWords(blocks: readonly QueueBlock[]): string {
  return blocks
    .map(({ what, detail }) => {
      const words = WORDS[what] ?? [
        `The condition ${what} does not hold.`,
        `Hail could not read the condition ${what}.`,
      ];
      return words[detail === null ? 1 : 0];
    })
    .join(" ");
}

/**
 * The notice that the queue waits because a person requested changes or a
 * review thread is open. Null when neither is the cause, or it could not be
 * read. Pure.
 *
 * Invariant: a hold and an operator's stop have their own words elsewhere (the
 * gate's notice, and the operator's), so they get no second one here. After
 * an `off` Hail says nothing about the merge.
 */
export function blockNotice(
  blocks: readonly QueueBlock[],
  about: { readonly threadKey: string; readonly head: string; readonly check: string },
): Notice | null {
  const read = blocks.flatMap(({ detail }) => (detail === null ? [] : [detail]));
  const caused = ({ id }: Predicate): boolean =>
    blocks.some(({ what, detail }) => what === id && detail !== null);
  const requested = caused(noHumanChangesRequested);
  if (!requested && !caused(threadsResolved)) return null;
  if (isSwitchedOff(blocks) || blocks.some(({ what }) => what === KILL_SWITCH)) return null;
  const { threadKey, head, check } = about;
  const reason = requested ? QUEUE_CHANGES_REQUESTED : QUEUE_CHECK_PENDING;
  return buildNotice({
    ...{ kind: "gate-blocked", threadKey, head, reason },
    what: "The pull request is in the merge queue and waits there.",
    why: `The pull request is in the merge queue, and Hail's check \`${check}\` on the queue's commit is pending. ${read.join(" ")}`,
    actions: [
      "Hail sets the check again when nothing is in the way any more and the pull request is still in the queue. A queue drops a pull request whose checks take too long. If that happened, queue it again.",
    ],
  });
}
