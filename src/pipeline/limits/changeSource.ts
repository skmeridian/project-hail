import type { ChangedFile, PrSize, PullRequest } from "../../forge/types.js";
import type { DiffStatFile, LockfileRule, SizeTreeFacts } from "./sizeTypes.js";

/** One pull request at one exact commit, for the host's own checkout to read. */
export interface CheckoutQuestion {
  readonly threadKey: string;
  readonly pull: PullRequest;
  /** The commit that is measured; equal to `pull.headSha`. */
  readonly headSha: string;
  /** Lockfiles whose manifests the reader looks for, in the base tree and in the head tree. */
  readonly lockfiles: readonly LockfileRule[];
}

/** What the host's own checkout says about a change. */
export interface CheckoutFacts {
  /** The tip of the base branch the change was compared with. */
  readonly baseSha: string;
  /** Every file that differs between the merge base and the head, with line counts and the length at each side. */
  readonly files: readonly DiffStatFile[];
  readonly tree: SizeTreeFacts;
}

/**
 * The one port a change is measured through: the forge's own account of the
 * pull request, and the host's checkout of it.
 *
 * Invariant: every method throws rather than return part of an answer. A
 * list that cannot be read whole is an error (`truncated`), never a shorter
 * list.
 */
export interface ChangeSource {
  /** The pull request now. Used to prove the figures are about the commit asked for. */
  pull(threadKey: string): Promise<PullRequest>;
  size(threadKey: string): Promise<PrSize>;
  files(threadKey: string): Promise<readonly ChangedFile[]>;
  /** Host git only: no agent runs in this checkout, and nothing the pull request wrote configures it. */
  checkout(question: CheckoutQuestion): Promise<CheckoutFacts>;
}
