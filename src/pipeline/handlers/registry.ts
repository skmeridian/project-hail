import { createHandlerRegistry } from "../../core/handlers.js";
import type { Handler, HandlerRegistry, JobKind, Outcome } from "../../core/types.js";

import { buildLookHandler } from "./buildLook.js";
import { commandHandler } from "./command.js";
import type { HandlerDeps } from "./deps.js";
import { externalAgentHandler } from "./externalAgent.js";
import { measureHandler } from "./externalLimit.js";
import { externalReviewHandler } from "./externalReview.js";
import { createFixHandler } from "./fix.js";
import { gateHandler } from "./gate.js";
import { gateDepsOf } from "./gateFacts.js";
import { announceWarnings } from "./limitWarning.js";
import { mergeHandler } from "./merge.js";
import { noticeHandler } from "./notice.js";
import { reconcileHandler } from "./reconcile.js";
import { createResolveConflictHandler } from "./resolveConflict.js";
import { createReviewHandler } from "./review.js";
import { routeHandler } from "./route.js";
import { reviewCheckHandler } from "./reviewLook.js";
import { followOff, stoppableStep } from "./runWatch.js";
import { scanHandler } from "./scanStep.js";
import { createUpdateBranchHandler } from "./updateBranch.js";
import { checksHandler } from "./wake.js";
import { whileOpening } from "./whileOpening.js";

/** Builds the handler of one job kind from the dependency bundle. Must not do IO. */
export type HandlerFactory = (deps: HandlerDeps) => Handler;

/** Reason code of the outcome a kind without an implementation ends with. */
export const UNHANDLED_REASON = "unhandled";

/**
 * The handler of a job kind nobody has implemented yet.
 *
 * Invariant: never a silent success, and a stop is never silent. A `run.*`
 * job is a step of a thread somebody is waiting on, so it FAILS with reason
 * `unhandled` and the job runner stores the one notice job with the failure.
 * Any other kind (an event) ends `ignored`. Both log `handler.unhandled`.
 */
export function notImplemented(kind: JobKind): HandlerFactory {
  return () => (ctx) => {
    ctx.log.event("handler.unhandled", { kind });
    const outcome: Outcome = {
      kind: kind.startsWith("run.") ? "failed" : "ignored",
      summary: `no handler is implemented for job kind "${kind}"`,
      reason: UNHANDLED_REASON,
    };
    return Promise.resolve(outcome);
  };
}

/**
 * The handler factory of every job kind.
 *
 * Invariant: the type is exhaustive over the job kinds contract, so adding a
 * kind without deciding who handles it fails the type check. One line per
 * kind; replace `notImplemented` with the real factory when it exists.
 */
export const HANDLER_FACTORIES: Readonly<Record<JobKind, HandlerFactory>> = {
  comment: commandHandler,
  review: routeHandler,
  "pr.opened": routeHandler,
  "pr.synchronize": routeHandler,
  "pr.closed": routeHandler,
  "pr.reopened": routeHandler,
  "pr.edited": routeHandler,
  "pr.labeled": routeHandler,
  "pr.unlabeled": routeHandler,
  push: notImplemented("push"),
  check_suite: checksHandler,
  workflow_run: checksHandler,

  "run.fixer": stoppableStep(createFixHandler),

  "run.internal-review": stoppableStep(createReviewHandler),

  "run.measure": measureHandler,
  "run.external-review": (deps) => externalReviewHandler(gateDepsOf(deps)),
  "run.external-agent": stoppableStep((deps) => externalAgentHandler(gateDepsOf(deps))),
  "run.scan": (deps) => scanHandler(gateDepsOf(deps)),
  // The gate decides; its pass is carried out by the merge executor under the same kind.
  "run.merge": (deps) => {
    const stage = gateDepsOf(deps);
    return gateHandler(stage, mergeHandler(stage));
  },
  "run.review-check": (deps) => reviewCheckHandler(gateDepsOf(deps)),
  "run.resolve-conflict": stoppableStep((deps) =>
    createResolveConflictHandler(deps, deps.agentStep.conflicts),
  ),
  "run.update-branch": stoppableStep(createUpdateBranchHandler),
  "reconcile.repo": reconcileHandler,

  "run.notice": noticeHandler,
  // Ingest does not enqueue this while BUILD_LOOK_INTAKE is off.
  "run.build-look": buildLookHandler,
};

/**
 * Registers a handler for every job kind and returns the registry the worker
 * reads. `factories` replaces individual kinds (tests; an installation that
 * swaps one handler).
 *
 * Invariant: every kind gets exactly one handler, built from the same
 * dependency bundle, so a claimed job can never meet "no handler". Every
 * one is wrapped by {@link announceWarnings}, so no handler has to remember
 * to pass on a warning of the loop governor, and by {@link followOff}, so an
 * `off` that any of them finds before a write ends the job and is answered.
 * {@link whileOpening} keeps all of them off a pull request that is being opened.
 */
export function registerHandlers(
  deps: HandlerDeps,
  factories: Readonly<Partial<Record<JobKind, HandlerFactory>>> = {},
  registry: HandlerRegistry = createHandlerRegistry(),
): HandlerRegistry {
  for (const kind of Object.keys(HANDLER_FACTORIES) as JobKind[]) {
    const create = whileOpening(followOff(factories[kind] ?? HANDLER_FACTORIES[kind]));
    registry.register(kind, announceWarnings(create)(deps));
  }
  return registry;
}
