import { z } from "zod";

import { createAgentReviewer, type AgentReviewLauncher, type AgentReviewerSpec } from "./agent.js";
import { createCommentSummonedReviewer, type CommentSummonedSpec } from "./commentSummoned.js";
import {
  createNativeReviewReviewer,
  type NativeReviewOptions,
  type NativeReviewSpec,
} from "./nativeReview.js";
import { ReviewerSpecError } from "./shared.js";
import { createStatusCheckReviewer, type StatusCheckSpec } from "./statusCheck.js";
import type { ExternalReviewer, ReviewerChain, ReviewerPolicy } from "./types.js";

/** Any reviewer definition Hail can build without custom code. */
export type ReviewerSpec =
  CommentSummonedSpec | NativeReviewSpec | StatusCheckSpec | AgentReviewerSpec;

/**
 * Policy defaults per kind. People are not re-pinged and a check cannot be
 * summoned, so only reviewers that answer a request get a retry budget and a
 * short silence window. Time-bound approval is off everywhere.
 */
const POLICY_DEFAULTS: Readonly<Record<ReviewerSpec["kind"], ReviewerPolicy>> = {
  "comment-summoned": policyOf(3, 20, false),
  "native-review": policyOf(1, 0, false),
  "status-check": policyOf(0, 60, true),
  agent: policyOf(2, 120, false),
};

function policyOf(max: number, silence: number, auto: boolean): ReviewerPolicy {
  return {
    maxSummonsPerHead: max,
    silenceMinutes: silence,
    summonIdentity: "bot",
    autoReviewsOnPush: auto,
    allowTimeBoundApproval: false,
  };
}

const text = z.string().min(1);
const policySchema = z
  .strictObject({
    max_summons_per_head: z.number().int().min(0).max(20),
    silence_minutes: z.number().min(0),
    summon_identity: z.enum(["bot", "operator"]),
    auto_reviews_on_push: z.boolean(),
    allow_time_bound_approval: z.boolean(),
  })
  .partial()
  .optional();

const conclusion = z.enum(["success", "skipped", "neutral"]);

const specSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("comment-summoned"),
    id: text,
    actors: z.array(text).min(1),
    summon: z
      .strictObject({ comment: text.optional(), request_review: z.array(text).optional() })
      .optional(),
    approved: z.strictObject({
      in: z.array(z.enum(["comment", "review"])).min(1),
      match: text,
      commit: text.optional(),
      commit_from_review: z.boolean().optional(),
    }),
    changes: z
      .strictObject({
        unresolved_threads: z.boolean().optional(),
        changes_requested_reviews: z.boolean().optional(),
        match: text.optional(),
      })
      .optional(),
    declined: z
      .array(z.strictObject({ match: text, reason: text, retryable: z.boolean() }))
      .optional(),
    pending: z.strictObject({ match: text }).optional(),
    unrecognised: z.enum(["declined", "pending"]).optional(),
    policy: policySchema,
  }),
  z.strictObject({
    kind: z.literal("native-review"),
    id: text,
    users: z.array(text).optional(),
    teams: z.array(text).optional(),
    min_approvals: z.number().int().min(1).optional(),
    request_review: z.array(text).optional(),
    unresolved_threads: z.boolean().optional(),
    policy: policySchema,
  }),
  z.strictObject({
    kind: z.literal("status-check"),
    id: text,
    check: text,
    source: text.optional(),
    accept: z.array(conclusion).min(1).optional(),
    policy: policySchema,
  }),
  z.strictObject({ kind: z.literal("agent"), id: text, policy: policySchema }),
]);

const chainSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.enum(["all", "any"]), reviewers: z.array(text).min(1) }),
  z.strictObject({
    mode: z.literal("quorum"),
    quorum: z.number().int().min(1),
    reviewers: z.array(text).min(1),
  }),
]);

/** Where each problem is, without repeating configured values. */
function describe(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/** Drops keys whose value is undefined, so optional fields stay absent rather than present and undefined. */
function compact<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) if (v !== undefined) out[key] = v;
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

/**
 * Validates one reviewer definition as written in configuration (snake_case
 * keys) and returns the typed spec with policy defaults applied. Unknown keys
 * are refused, so a misspelt option cannot silently weaken a reviewer.
 */
export function parseReviewerSpec(input: unknown): ReviewerSpec {
  const parsed = specSchema.safeParse(input);
  if (!parsed.success) {
    const id =
      typeof input === "object" && input !== null && "id" in input && typeof input.id === "string"
        ? input.id
        : "(unnamed)";
    throw new ReviewerSpecError(id, describe(parsed.error));
  }
  const raw = parsed.data;
  const p = raw.policy ?? {};
  const base = POLICY_DEFAULTS[raw.kind];
  const policy: ReviewerPolicy = {
    maxSummonsPerHead: p.max_summons_per_head ?? base.maxSummonsPerHead,
    silenceMinutes: p.silence_minutes ?? base.silenceMinutes,
    summonIdentity: p.summon_identity ?? base.summonIdentity,
    autoReviewsOnPush: p.auto_reviews_on_push ?? base.autoReviewsOnPush,
    allowTimeBoundApproval: p.allow_time_bound_approval ?? base.allowTimeBoundApproval,
  };

  switch (raw.kind) {
    case "comment-summoned":
      return compact({
        kind: raw.kind,
        id: raw.id,
        actors: raw.actors,
        summon: compact({
          comment: raw.summon?.comment,
          requestReview: raw.summon?.request_review,
        }),
        approved: compact({
          in: raw.approved.in,
          match: raw.approved.match,
          commit: raw.approved.commit,
          commitFromReview: raw.approved.commit_from_review,
        }),
        changes: compact({
          unresolvedThreads: raw.changes?.unresolved_threads ?? true,
          changesRequestedReviews: raw.changes?.changes_requested_reviews ?? true,
          match: raw.changes?.match,
        }),
        declined: raw.declined ?? [],
        pending: raw.pending,
        unrecognised: raw.unrecognised,
        policy,
      });
    case "native-review":
      return compact({
        kind: raw.kind,
        id: raw.id,
        users: raw.users,
        teams: raw.teams,
        minApprovals: raw.min_approvals,
        requestReview: raw.request_review,
        unresolvedThreads: raw.unresolved_threads,
        policy,
      });
    case "status-check":
      return compact({
        kind: raw.kind,
        id: raw.id,
        check: raw.check,
        source: raw.source,
        accept: raw.accept,
        // A check cannot be asked; it reports by itself or not at all.
        policy: { ...policy, autoReviewsOnPush: true },
      });
    case "agent":
      return { kind: raw.kind, id: raw.id, policy };
  }
}

/** Validates a chain as written in configuration. */
export function parseReviewerChain(input: unknown): ReviewerChain {
  const parsed = chainSchema.safeParse(input);
  if (!parsed.success) throw new ReviewerSpecError("(chain)", describe(parsed.error));
  return parsed.data;
}

/** What building reviewers may need from the host. */
export interface BuildOptions extends NativeReviewOptions {
  /** Required only when an `agent` reviewer is defined. */
  readonly agentLauncher?: AgentReviewLauncher;
}

/**
 * Builds the reviewer a spec describes, running every definition check. An
 * `agent` reviewer without a launcher is refused rather than built inert.
 */
export function buildReviewer(spec: ReviewerSpec, options: BuildOptions = {}): ExternalReviewer {
  switch (spec.kind) {
    case "comment-summoned":
      return createCommentSummonedReviewer(spec);
    case "native-review":
      return createNativeReviewReviewer(spec, options);
    case "status-check":
      return createStatusCheckReviewer(spec);
    case "agent":
      if (options.agentLauncher === undefined) {
        throw new ReviewerSpecError(spec.id, "agent reviewers are not available in this build");
      }
      return createAgentReviewer(spec, options.agentLauncher);
  }
}
