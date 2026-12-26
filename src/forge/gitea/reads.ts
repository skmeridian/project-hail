import type { Checks } from "../types.js";
import type { GiteaContext } from "./context.js";
import { createCheckReads, createCommentReads, createIdentityReads } from "./readMisc.js";
import { createLabelReads, createRepoReads } from "./readMisc.js";
import type { CommentReads, IdentityReads, LabelReads, RepoReads } from "./readMisc.js";
import { createPullReads } from "./readPulls.js";
import type { PullReads } from "./readPulls.js";
import { createRequiredChecks } from "./requiredChecks.js";
import { createReviewReads, createThreadReads } from "./readReviews.js";
import type { ReviewReads, ThreadReads } from "./readReviews.js";

/** Every read the adapter offers, grouped as the `CodeHost` services are. None of them writes. */
export interface GiteaReads {
  readonly prs: PullReads;
  readonly comments: CommentReads;
  readonly labels: LabelReads;
  readonly reviews: ReviewReads;
  readonly threads: ThreadReads;
  readonly checks: Checks & Required<Pick<Checks, "requiredFor">>;
  readonly repo: RepoReads;
  readonly identity: IdentityReads;
}

/** Builds the read services over one context. */
export function createGiteaReads(context: GiteaContext): GiteaReads {
  return {
    prs: createPullReads(context),
    comments: createCommentReads(context),
    labels: createLabelReads(context),
    reviews: createReviewReads(context),
    threads: createThreadReads(context),
    checks: { ...createCheckReads(context), requiredFor: createRequiredChecks(context) },
    repo: createRepoReads(context),
    identity: createIdentityReads(context),
  };
}
