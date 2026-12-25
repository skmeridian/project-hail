import type { CodeHost, Comment, PrRef, Sha } from "../forge/types.js";
import { HostError } from "../forge/types.js";
import { isGuarded, isShadowId, WriteRefusedError, writeModeOf } from "../forge/writeGuard.js";
import type { SummonContext, SummonRecord } from "./types.js";

/** Everything about one summon that is not a write to the forge. */
export interface SummonContextInput {
  readonly pr: PrRef;
  readonly head: Sha;
  readonly attempt: number;
  readonly now: Date;
  /** Namespace of the hidden markers this installation writes. */
  readonly markerNamespace: string;
  /** The host's durable record of this summon, over the effect store. */
  readonly summonRecord: SummonRecord;
  /** Hail's own conversation comments on the pull request, read from the forge now. */
  listOwnComments(): Promise<readonly Comment[]>;
  /**
   * The outbound guard: every comment body passes through it before it is
   * posted (secrets removed, size limited).
   */
  outbound(body: string): string;
}

const built = new WeakSet<object>();

/**
 * Builds the only kind of {@link SummonContext} a reviewer accepts. Its
 * `postComment` and `requestReview` are the guarded host's own methods, so a
 * summon obeys the repository's write mode like every other write: sent when
 * live, logged as `effect.would` in shadow, refused when off.
 *
 * Throws {@link WriteRefusedError} for a host that `guardWrites` did not
 * produce: a context over an unguarded host would be a way around the guard.
 *
 * Outside `live` nothing is written to the summon record either. A comment
 * shadow mode held back was never posted, so neither "a post was started"
 * nor its synthetic id may be stored as fact. The one exception is a
 * read-back that did not find a comment: reading is real in every mode. What
 * is dropped is forgetting that absence, because that announces a new post.
 */
export function createSummonContext(host: CodeHost, input: SummonContextInput): SummonContext {
  const { pr } = input;
  if (!isGuarded(host)) {
    throw new WriteRefusedError("summon", pr.repo.slug, "the host is not write-guarded");
  }
  // Read once: a post that was sent is on record as sent, whatever the mode is by then.
  const live = writeModeOf(host, pr.repo) === "live";
  const record = input.summonRecord;
  const context: SummonContext = {
    pr,
    head: input.head,
    attempt: input.attempt,
    now: input.now,
    markerNamespace: input.markerNamespace,
    listOwnComments: () => input.listOwnComments(),
    summonRecord: {
      read: () => record.read(),
      begin: (at) => (live ? record.begin(at) : Promise.resolve()),
      noteAbsent: (at) => (live || at !== null ? record.noteAbsent(at) : Promise.resolve()),
      confirm: (commentId) =>
        live && !isShadowId(commentId) ? record.confirm(commentId) : Promise.resolve(),
    },
    async postComment(body, options) {
      const target = { kind: "pr", ...pr } as const;
      const posted = await host.comments.post(target, input.outbound(body), options);
      return { id: posted.id };
    },
    requestReview(logins) {
      if (host.reviews.requestReview === undefined) {
        return Promise.reject(
          new HostError("unsupported", "this forge cannot request a review from an account"),
        );
      }
      return host.reviews.requestReview(pr, logins);
    },
  };
  built.add(context);
  return context;
}

/**
 * Throws unless `context` came from {@link createSummonContext}. Every
 * reviewer calls this before it asks for anything, so a hand-made context
 * whose actions are plain closures over an unguarded host is never used.
 */
export function assertSummonContext(context: SummonContext): void {
  if (!built.has(context)) {
    throw new WriteRefusedError(
      "summon",
      context.pr.repo.slug,
      "the summon context was not built from the write-guarded host",
    );
  }
}
