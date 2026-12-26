import { authorizeCommand } from "../../authz/command.js";
import { authorize } from "../../authz/matrix.js";
import { readRoleFacts } from "../../authz/roleReader.js";
import { isBotIdentity, resolveRole } from "../../authz/roles.js";
import type { Account, RoleFacts } from "../../authz/types.js";
import type { HoldRecord } from "../../core/types.js";
import type { Actor, BodyRevision, Comment, PullRequest } from "../../forge/types.js";
import { holdMarks } from "../../util/holdTag.js";
import type { HoldMark } from "../../util/holdTag.js";
import { mentionsTag } from "../../util/tags.js";
import { tagHint } from "../notices.js";
import { isStopId } from "../consent/index.js";
import { bodyHolds } from "../trust.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import { isAnswered, writtenAt } from "./commandTime.js";
import type { HandlerDeps } from "./deps.js";

/** What reading and recording holds needs of the handler's dependencies. */
export type HoldDeps = Pick<HandlerDeps, "effects" | "holds" | "permissions">;

/** One recorded hold. */
export interface PlacedHold {
  readonly id: string;
  readonly reason: string;
  /** The role of the comment's author could not be read, so the hold counts until it can. */
  readonly unsure?: true;
}

/** The holds in force on a pull request, by where they stand. */
export interface HoldsInForce {
  /** The recorded holds: those asked for in a comment, and one of the description whose line is gone. */
  readonly byCommand: readonly PlacedHold[];
  /** The holds in the description, with their lines. The reasons are untrusted text. */
  readonly inBody: readonly HoldMark[];
}

/** A hold asked for in a comment is stored under this and the comment's id. */
const COMMENT = "comment:";
/** A hold in the description is stored under this and a number: the first one, the second one after that was lifted. */
export const DESCRIPTION = "description:";
/** Effect kind: the line of a hold was taken out, and not surely by a person who may lift it. Key = the hold's id. */
export const HOLD_LINE_GONE_EFFECT = "hold-line-gone";

/** Every word that holds in a comment: the command, and what holds in a description. Pure. */
export function holdTagsOf(settings: Pick<Scope["settings"], "holdMarkers" | "tags">): string[] {
  return [settings.tags.hold, ...settings.holdMarkers];
}

/** Whether a comment asks for a hold: the command, or a tag of the description in any of its forms. Pure. */
export function asksToHold(
  body: string,
  settings: Pick<Scope["settings"], "holdMarkers" | "tags">,
): boolean {
  return (
    mentionsTag(body, settings.tags.hold) ||
    holdTagsOf(settings).some((tag) => holdMarks(body, tag).length > 0)
  );
}

/** Whether an account may lift a hold; null when its role cannot be read. */
async function mayLift(deps: HoldDeps, scope: Scope, by: Account): Promise<boolean | null> {
  const { sources, matrix } = scope.settings.authz;
  if (by.id === "" || isBotIdentity(by, sources)) return false;
  const lookup = deps.permissions(scope.repo.forgeId);
  const facts = await readRoleFacts(lookup, sources, { actor: by, repo: scope.repo });
  const { role, unreadable } = resolveRole(by, sources, facts);
  if (authorize("unhold", role, matrix).allowed) return true;
  return unreadable.length > 0 ? null : false;
}

/**
 * Everybody who took a hold out of the description since `since`, newest
 * first: the editor of each version that asks for fewer holds than the one
 * before it. Null stands for an editor who is not known. Empty when the
 * versions do not show it: they are not known, or not of this text. Pure.
 *
 * Invariant: a version whose time is not surely before `since` counts, and so
 * does every version when `since` is null.
 */
export function removersOf(
  { body }: Pick<PullRequest, "body">,
  revisions: readonly BodyRevision[] | undefined,
  markers: readonly string[],
  since: Date | null,
): (Actor | null)[] {
  const lines = (text: string): string => text.replaceAll("\r\n", "\n");
  if (revisions?.[0] === undefined || lines(revisions[0].body) !== lines(body)) return [];
  const older = revisions.findIndex(
    ({ editedAt }) => since !== null && Date.parse(editedAt ?? "") < since.getTime(),
  );
  const seen = older < 0 ? revisions : revisions.slice(0, older + 1);
  const holds = seen.map((version) => bodyHolds(version.body, markers).length);
  return seen
    .filter((_, index) => (holds[index] ?? 0) < (holds[index + 1] ?? 0))
    .map(({ editor }) => editor);
}

/** Whether all of them may lift a hold; false when there is nobody, null when a role cannot be read. */
async function allMayLift(
  deps: HoldDeps,
  scope: Scope,
  removers: readonly (Actor | null)[],
): Promise<boolean | null> {
  const accounts = new Map<string, Account>();
  for (const remover of removers) {
    if (remover === null) return false;
    const account = accountOf(remover);
    accounts.set(account.id, account);
  }
  let all: boolean | null = accounts.size > 0;
  for (const account of accounts.values()) {
    const may = await mayLift(deps, scope, account);
    if (may === false) return false;
    if (may === null) all = null;
  }
  return all;
}

/**
 * Records the hold that the description asks for, or decides whether one that
 * was recorded ends now that its line is gone. Returns it while it still
 * holds without its line, else null. `pull` must have been read just now.
 *
 * Invariants:
 * - Taking the line out lifts the hold only when the account that did it may
 *   lift a hold, by account id. Everybody who may edit the description could
 *   take the line out, its untrusted author included.
 * - Every removal since the hold was recorded counts, not only the last one.
 *   Otherwise a trusted account that writes and removes a hold of its own would
 *   lift the one that somebody else had taken out before.
 * - When any other account took it out, or the code host does not show who did,
 *   only the command lifts the hold. That is decided once.
 * - While the line stands it holds by itself, whatever the record says.
 */
export async function descriptionHold(
  deps: HoldDeps,
  scope: Scope,
  threadKey: string,
  pull: PullRequest,
): Promise<HoldRecord | null> {
  const [mark] = bodyHolds(pull.body, scope.settings.holdMarkers);
  const known = (await deps.holds.history(threadKey)).filter(({ id }) =>
    id.startsWith(DESCRIPTION),
  );
  const open = known.find(({ liftedAt }) => liftedAt === null);
  if (mark !== undefined) {
    if (open === undefined) {
      // Who wrote the line is not known, nor when: not after the pull request last changed.
      const saidAt = Date.parse(pull.updatedAt);
      const id = `${DESCRIPTION}${String(known.length + 1)}`;
      const at = Number.isNaN(saidAt) ? null : new Date(saidAt);
      await deps.holds.place(threadKey, id, mark.reason, { id: "", login: "" }, at);
    }
    return null;
  }
  if (open === undefined) return null;
  if ((await deps.effects.get(threadKey, HOLD_LINE_GONE_EFFECT, open.id)) !== null) return open;
  const { holdEndsWithLine, holdMarkers } = scope.settings;
  const history = holdEndsWithLine
    ? await scope.host.editHistory?.bodyHistory?.(pull, { anyText: true })
    : undefined;
  const removers = removersOf(pull, history?.revisions, holdMarkers, open.saidAt);
  const may = await allMayLift(deps, scope, removers);
  const last = removers[0] ?? null;
  if (last !== null && may === true) {
    const { id, login } = accountOf(last);
    await deps.holds.lift(threadKey, open.id, { id, login });
    return null;
  }
  // A role that cannot be read decides nothing: the hold stays, and the next look asks again.
  if (may === false) await deps.effects.record(threadKey, HOLD_LINE_GONE_EFFECT, open.id, {});
  return open;
}

/**
 * Records the holds in `comments` that no job has handled yet, and returns
 * those whose author's role cannot be read. A comment event can be late (with
 * polling), or lost.
 *
 * Invariants:
 * - `authorizeCommand` judges, as for every command. An edit is on purpose
 *   irrelevant for a hold, here and when its event is handled: it only stops.
 * - A comment that was recorded once is not looked at again, and one older
 *   than an allowed `unhold` is not recorded, so a lifted hold stays lifted.
 */
async function unhandledHolds(
  deps: HoldDeps,
  scope: Scope,
  threadKey: string,
  comments: readonly Comment[],
): Promise<PlacedHold[]> {
  const { settings, repo } = scope;
  const asking = comments.filter(({ body }) => asksToHold(body, settings));
  if (asking.length === 0) return [];
  const known = new Set((await deps.holds.history(threadKey)).map(({ id }) => id));
  const roles = new Map<string, RoleFacts>();
  const unsure: PlacedHold[] = [];
  for (const comment of asking) {
    const id = `${COMMENT}${comment.id}`;
    if (known.has(id) || (await isAnswered(deps, threadKey, "unhold", writtenAt(comment))))
      continue;
    const author = accountOf(comment.author);
    const { sources } = settings.authz;
    const authorFacts =
      roles.get(author.id) ??
      (await readRoleFacts(deps.permissions(repo.forgeId), sources, { actor: author, repo }));
    // Accounts that the code host gives no id are not one account.
    if (author.id !== "") roles.set(author.id, authorFacts);
    const decision = authorizeCommand({
      action: "hold",
      tag: settings.tags.hold,
      holdTags: holdTagsOf(settings),
      // `authorizeCommand` looks at neither for a hold, so what stands here decides nothing.
      comment: { ...comment, author, edit: { kind: "unknown" } },
      ...{ authorFacts, editorFacts: null },
      optIn: { ok: true, value: null },
      policy: settings.authz,
    });
    if (decision.allowed) {
      const by = { id: author.id, login: author.login };
      await deps.holds.place(threadKey, id, "held by command", by, writtenAt(comment));
    } else if (decision.reason === "role-unreadable") unsure.push({ id, reason: "", unsure: true });
  }
  return unsure;
}

/**
 * Reads every hold in force: those asked for in a comment, handled or not, and
 * those written in the description. The gate, the fixer, the merge and the
 * look at the merge queue all ask here, so what holds the merge also holds
 * the fixer. A hold found here is recorded.
 *
 * Invariant: fails closed. A store or comments that cannot be read throw.
 * `pull` must have been read just now, and so must `comments`; they are read
 * here when they are not given.
 */
export async function holdsInForce(
  deps: HoldDeps,
  scope: Scope,
  threadKey: string,
  pull: PullRequest,
  comments?: Promise<readonly Comment[]>,
): Promise<HoldsInForce> {
  const target = { kind: "pr" as const, ...scope.pr };
  const written = await (comments ?? scope.host.comments.list(target));
  const unsure = await unhandledHolds(deps, scope, threadKey, written);
  const gone = await descriptionHold(deps, scope, threadKey, pull);
  const placed = (await deps.holds.active(threadKey)).filter(
    ({ id }) => !isStopId(id) && (!id.startsWith(DESCRIPTION) || id === gone?.id),
  );
  return {
    byCommand: [...placed.map(({ id, reason }) => ({ id, reason })), ...unsure],
    inBody: bodyHolds(pull.body, scope.settings.holdMarkers),
  };
}

const MAX_PLACES = 5;

function listed(places: readonly string[]): string {
  const more = places.length - MAX_PLACES;
  return [...places.slice(0, MAX_PLACES), ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
}

/**
 * Where the holds stand and how to lift each, one sentence per place. Pure.
 *
 * Invariant: no reason is repeated and nobody is named; only line numbers and
 * the ids of comments appear.
 */
export function describeHolds(
  { byCommand, inBody }: HoldsInForce,
  settings: Pick<Scope["settings"], "holdMarkers" | "tags">,
): string[] {
  const unhold = tagHint(settings.tags.unhold);
  const places = (holds: readonly PlacedHold[]): string =>
    listed(
      holds.map(({ id }) => {
        const comment = /^comment:([A-Za-z0-9_-]{1,64})$/u.exec(id)?.[1];
        return comment === undefined ? "a command" : `comment ${comment}`;
      }),
    );
  const ofBody = byCommand.some(({ id }) => id.startsWith(DESCRIPTION));
  const placed = byCommand.filter((hold) => !hold.id.startsWith(DESCRIPTION) && !hold.unsure);
  const unsure = byCommand.filter((hold) => hold.unsure === true);
  const lines = inBody.map(({ line }) => String(line));
  return [
    ...(placed.length > 0
      ? [`A hold was placed by ${places(placed)}. Lift it with ${unhold}.`]
      : []),
    ...(unsure.length > 0
      ? [
          `A hold is asked for by ${places(unsure)}. Hail could not read whether its author may place one, so it counts. Lift it with ${unhold}.`,
        ]
      : []),
    ...(ofBody
      ? [
          `The description asked for a hold. Its line is gone, but Hail cannot tell that a person who may lift a hold removed it. Lift it with ${unhold}.`,
        ]
      : []),
    ...(lines.length > 0
      ? [
          `The description holds the merge with ${settings.holdMarkers.map(tagHint).join(" or ")} on line ${listed(lines)}. Remove it there. Then comment ${tagHint(settings.tags.retry)}. If Hail cannot tell that a person who may lift a hold removed it, ${unhold} is needed as well.`,
        ]
      : []),
  ];
}
