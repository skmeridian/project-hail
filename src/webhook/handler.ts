import { ingestOnce } from "../core/processedEvents.js";
import type { IngestResult } from "../core/types.js";
import { HostError, deliveryOf, jobOf } from "../forge/types.js";
import { MissingIssueRepositoryId } from "../forge/issueLook.js";
import type { NormalisedEvent, WebhookSource } from "../forge/types.js";
import { errorName, jsonResponse } from "./respond.js";
import type { DeliveryResult, HandleWebhook, WebhookDeps, WebhookRequest } from "./types.js";

/**
 * `/webhook/<forgeId>`, with an optional trailing slash. The forge id is
 * restricted to a short safe alphabet, so it can be logged and used as a
 * registry key without carrying arbitrary request text.
 */
const WEBHOOK_PATH = /^\/webhook\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/?$/;

/** Path of the liveness answer a serverless host can route to the same function. */
const HEALTH_PATH = "/health";

/** Seconds a sender is asked to wait before it retries after a store failure. */
const RETRY_AFTER_SECONDS = "30";

/**
 * Extracts the forge id from a request path, or returns undefined when the
 * path is not a webhook path. Pure; exported so hosts and tests agree on the
 * route shape.
 */
export function forgeIdOf(path: string): string | undefined {
  return WEBHOOK_PATH.exec(path)?.[1];
}

/**
 * Builds the framework-free webhook handler.
 *
 * Invariants it protects:
 * - The body is verified over its raw bytes before anything parses it; a body
 *   that fails verification never reaches `parse`.
 * - It makes no decision: a verified event becomes exactly the delivery and
 *   job that `deliveryOf` and `jobOf` derive, recorded in one store call,
 *   unless the comment or review version it reports was already taken in
 *   (by an earlier delivery or by polling); that is answered as a duplicate.
 * - An event of a repository that is not served leaves one log line and no
 *   row, so whoever may sign events cannot fill the queue with foreign ones.
 * - It keeps no state between calls and touches no file, so any number of
 *   copies can run anywhere, including inside a serverless function.
 * - It never throws and never puts an error message, a stack trace or request
 *   text into a response.
 */
export function createWebhookHandler(deps: WebhookDeps): HandleWebhook {
  return async (request) => {
    const started = deps.clock.now().getTime();
    const forgeId = forgeIdOf(request.path);
    const log = forgeId === undefined ? deps.log : deps.log.child({ forge: forgeId });
    log.event("webhook.received", {
      method: request.method.slice(0, 16),
      bytes: request.rawBody.byteLength,
    });

    const ended = (result: DeliveryResult): void => {
      if (forgeId === undefined || deps.sourceFor(forgeId) === undefined) return;
      try {
        deps.onDelivery?.(forgeId, result);
      } catch (error) {
        log.event("webhook.hook.failed", { error: errorName(error) });
      }
    };
    const reject = (status: number, reason: string, headers?: Record<string, string>) => {
      ended(reason === "verification_failed" ? "unverified" : "refused");
      log.event("webhook.rejected", { status, reason });
      return jsonResponse(status, { status: "rejected", reason }, headers);
    };

    if (forgeId === undefined) {
      if (request.path === HEALTH_PATH && isRead(request.method)) {
        return jsonResponse(200, { status: "ok" });
      }
      return reject(404, "not_found");
    }
    if (request.method.toUpperCase() !== "POST") {
      return reject(405, "method_not_allowed", { allow: "POST" });
    }
    if (request.rawBody.byteLength > deps.maxBodyBytes) {
      return reject(413, "body_too_large");
    }
    const source = deps.sourceFor(forgeId);
    if (source === undefined) return reject(404, "unknown_forge");

    if (!verified(source, request)) return reject(401, "verification_failed");

    let event: NormalisedEvent | null;
    try {
      event = source.parse(request.rawBody, request.headers);
    } catch (error) {
      if (error instanceof MissingIssueRepositoryId) {
        ended("ignored");
        log.event("issue.repository_id.missing");
        return jsonResponse(200, { status: "ignored" });
      }
      ended("malformed");
      const kind = error instanceof HostError ? error.kind : errorName(error);
      log.event("webhook.rejected", { status: 400, reason: "malformed", error: kind });
      return jsonResponse(400, { status: "rejected", reason: "malformed" });
    }
    if (event === null) {
      ended("ignored");
      log.event("webhook.ignored");
      return jsonResponse(200, { status: "ignored" });
    }

    let result: IngestResult;
    try {
      if (!(await deps.serves(event.repo))) {
        ended("ignored");
        log.event("repo.unconfigured.warn", {
          repo: event.repo.slug,
          delivery: event.deliveryId,
        });
        return jsonResponse(200, { status: "ignored" });
      }
      result = await ingestOnce(
        { jobs: deps.store, processed: deps.processedEvents, now: () => deps.clock.now() },
        deliveryOf(event),
        [jobOf(event)],
      );
    } catch (error) {
      ended("unavailable");
      log.event("webhook.store_unavailable", {
        delivery: event.deliveryId,
        error: errorName(error),
      });
      return jsonResponse(
        503,
        { status: "unavailable", reason: "store_unavailable" },
        { "retry-after": RETRY_AFTER_SECONDS },
      );
    }

    const fields = {
      delivery: event.deliveryId,
      kind: event.kind,
      repo: event.repo.slug,
      ms: deps.clock.now().getTime() - started,
    };
    ended(result.duplicate ? "duplicate" : "accepted");
    if (result.duplicate) {
      log.event("webhook.duplicate", fields);
      return jsonResponse(200, { status: "duplicate" });
    }
    log.event("webhook.accepted", { ...fields, jobs: result.jobs.length });
    return jsonResponse(202, { status: "accepted" });
  };
}

/**
 * Runs the source's verification, failing closed: the contract says `verify`
 * never throws, and if an adapter breaks that promise the request is treated
 * as unauthentic rather than let through.
 */
function verified(source: WebhookSource, request: WebhookRequest): boolean {
  try {
    return source.verify(request.rawBody, request.headers) === true;
  } catch {
    return false;
  }
}

function isRead(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD";
}
