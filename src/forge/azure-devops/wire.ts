import { z } from "zod";

import { HostError } from "../types.js";

/**
 * Shapes of the Azure DevOps REST responses this adapter reads, limited to the
 * fields it uses. Everything read from the forge is decoded through one of
 * these before use, so a response that is not what the documentation describes
 * fails as `HostError("validation")` instead of flowing on as `undefined`.
 * Unknown fields are ignored; fields the service may omit or null are optional.
 */

const text = z.string().nullish();

/** `IdentityRef`: an account or group. */
export const identitySchema = z.object({
  id: text,
  displayName: text,
  uniqueName: text,
  isContainer: z.boolean().nullish(),
});
/** Decoded `IdentityRef`. */
export type WireIdentity = z.infer<typeof identitySchema>;

/** `IdentityRefWithVote`: a reviewer and their vote. */
export const reviewerSchema = identitySchema.extend({
  vote: z.number().nullish(),
  isRequired: z.boolean().nullish(),
  hasDeclined: z.boolean().nullish(),
});
/** Decoded `IdentityRefWithVote`. */
export type WireReviewer = z.infer<typeof reviewerSchema>;

const commitRefSchema = z.object({ commitId: z.string() });

/** `WebApiTagDefinition`: a pull request label. */
export const labelSchema = z.object({ name: z.string(), active: z.boolean().nullish() });

/** `GitPullRequest`. */
export const pullRequestSchema = z.object({
  pullRequestId: z.number().int().positive(),
  codeReviewId: z.number().nullish(),
  status: z.string(),
  isDraft: z.boolean().nullish(),
  title: text,
  description: text,
  createdBy: identitySchema,
  creationDate: z.string(),
  closedDate: text,
  sourceRefName: z.string(),
  targetRefName: z.string(),
  mergeStatus: text,
  lastMergeSourceCommit: commitRefSchema.nullish(),
  lastMergeCommit: commitRefSchema.nullish(),
  reviewers: z.array(reviewerSchema).nullish(),
  labels: z.array(labelSchema).nullish(),
  autoCompleteSetBy: identitySchema.nullish(),
  forkSource: z.object({ repository: z.object({ id: text }).nullish() }).nullish(),
  repository: z
    .object({
      id: text,
      name: text,
      project: z.object({ id: text, name: text }).nullish(),
    })
    .nullish(),
});
/** Decoded `GitPullRequest`. */
export type WirePullRequest = z.infer<typeof pullRequestSchema>;

/** `Comment`: one comment in a thread. */
export const commentSchema = z.object({
  id: z.number(),
  parentCommentId: z.number().nullish(),
  author: identitySchema.nullish(),
  content: text,
  commentType: text,
  isDeleted: z.boolean().nullish(),
  publishedDate: text,
  lastUpdatedDate: text,
  lastContentUpdatedDate: text,
});
/** Decoded `Comment`. */
export type WireComment = z.infer<typeof commentSchema>;

const positionSchema = z.object({ line: z.number().nullish() }).nullish();

/** `GitPullRequestCommentThread`. */
export const threadSchema = z.object({
  id: z.number(),
  status: text,
  isDeleted: z.boolean().nullish(),
  publishedDate: text,
  comments: z.array(commentSchema).nullish(),
  threadContext: z
    .object({ filePath: text, rightFileStart: positionSchema, leftFileStart: positionSchema })
    .nullish(),
  properties: z.record(z.string(), z.unknown()).nullish(),
});
/** Decoded `GitPullRequestCommentThread`. */
export type WireThread = z.infer<typeof threadSchema>;

/** `GitStatus` and `GitPullRequestStatus`. */
export const statusSchema = z.object({
  state: z.string(),
  context: z.object({ name: z.string(), genre: text }),
  targetUrl: text,
  creationDate: text,
  updatedDate: text,
  iterationId: z.number().nullish(),
  createdBy: identitySchema.nullish(),
});
/** Decoded `GitStatus` or `GitPullRequestStatus`. */
export type WireStatus = z.infer<typeof statusSchema>;

/** `PolicyEvaluationRecord`. */
export const policyEvaluationSchema = z.object({
  evaluationId: text,
  status: z.string(),
  completedDate: text,
  configuration: z.object({
    id: z.number().nullish(),
    isBlocking: z.boolean().nullish(),
    isEnabled: z.boolean().nullish(),
    type: z.object({ displayName: text }).nullish(),
    settings: z.unknown().optional(),
  }),
});
/** Decoded `PolicyEvaluationRecord`. */
export type WirePolicyEvaluation = z.infer<typeof policyEvaluationSchema>;

/** `GitPullRequestIteration`. */
export const iterationSchema = z.object({
  id: z.number().int().positive(),
  sourceRefCommit: commitRefSchema.nullish(),
});

/** `GitPullRequestIterationChanges`: one page of changed files. */
export const iterationChangesSchema = z.object({
  changeEntries: z.array(
    z.object({
      changeType: text,
      originalPath: text,
      item: z.object({ path: text }).nullish(),
    }),
  ),
  nextSkip: z.number().nullish(),
  nextTop: z.number().nullish(),
});
/** Decoded `GitPullRequestIterationChanges`. */
export type WireIterationChanges = z.infer<typeof iterationChangesSchema>;

/** `GitRef`. */
export const refSchema = z.object({ name: z.string(), objectId: z.string() });

/** `GitRepository`. */
export const repositorySchema = z.object({
  id: z.string(),
  name: z.string(),
  defaultBranch: text,
  project: z.object({ id: z.string(), name: text }),
});
/** Decoded `GitRepository`. */
export type WireRepository = z.infer<typeof repositorySchema>;

/** The `{ value: [...] }` envelope Azure DevOps wraps every list in. */
export function listOf<T extends z.ZodType>(item: T) {
  return z.object({ value: z.array(item), count: z.number().nullish() });
}

/**
 * Decodes a response body. Throws `HostError("validation")` naming what was
 * expected; the message never includes the body, which is untrusted and may be
 * large.
 */
export function decode<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const where = result.error.issues[0]?.path.join(".") ?? "";
    throw new HostError(
      "validation",
      `Azure DevOps answered with an unexpected ${what}${where === "" ? "" : ` (at ${where})`}`,
    );
  }
  return result.data;
}
