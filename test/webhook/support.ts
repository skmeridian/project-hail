import type {
  Clock,
  EnqueueResult,
  IngestAdmission,
  IngestResult,
  JobStore,
  NewDelivery,
  NewJob,
  TimerHandle,
} from "../../src/core/types.js";
import { HostError } from "../../src/forge/types.js";
import type { NormalisedEvent, WebhookHeaders, WebhookSource } from "../../src/forge/types.js";
import type { WebhookRequest } from "../../src/webhook/types.js";
import { inMemoryTransaction } from "../fakes/memoryTx.js";

/** Header the fake source authenticates with. Not a real forge's header. */
export const FAKE_SIGNATURE_HEADER = "x-fake-signature";

/** One recorded `ingest` call. */
export interface IngestCall {
  readonly delivery: NewDelivery;
  readonly jobs: readonly NewJob[];
}

/**
 * The ingest half of a job store, in memory. Idempotent on the delivery id,
 * as the contract requires; `failWith` makes every call reject, to model an
 * unreachable database.
 */
export class FakeIngestStore implements Pick<JobStore, "ingest"> {
  readonly calls: IngestCall[] = [];
  readonly recorded = new Map<string, IngestCall>();
  failWith: Error | undefined;

  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    this.calls.push({ delivery, jobs });
    const failWith = this.failWith;
    if (failWith !== undefined) return Promise.reject(failWith);
    return inMemoryTransaction(async (tx) => {
      if (admit !== undefined && !(await admit(tx))) {
        return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
      }
      if (this.recorded.has(delivery.deliveryId)) {
        return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
      }
      this.recorded.set(delivery.deliveryId, { delivery, jobs });
      const results: EnqueueResult[] = jobs.map((_, index) => ({
        jobId: `${delivery.deliveryId}-${String(index)}`,
        created: true,
      }));
      return { duplicate: false, deliveryId: delivery.deliveryId, jobs: results };
    });
  }
}

/**
 * A webhook source for an invented forge. A request is authentic when its
 * signature header equals the configured secret word. The body is JSON:
 * `{"delivery": "d-1", "pr": 7}`, or `{"ignore": true}` for an event Hail
 * does not act on. Every call is recorded so a test can prove the order.
 */
export class FakeWebhookSource implements WebhookSource {
  readonly verified: Uint8Array[] = [];
  readonly parsed: Uint8Array[] = [];
  /** When set, the next `verify` or `parse` throws it, breaking the contract on purpose. */
  verifyThrows: Error | undefined;
  parseThrows: Error | undefined;

  constructor(
    readonly forgeId: string,
    private readonly secret: string = "valid",
  ) {}

  verify(rawBody: Uint8Array, headers: WebhookHeaders): boolean {
    this.verified.push(rawBody);
    if (this.verifyThrows !== undefined) throw this.verifyThrows;
    return headers[FAKE_SIGNATURE_HEADER] === this.secret;
  }

  parse(rawBody: Uint8Array): NormalisedEvent | null {
    this.parsed.push(rawBody);
    if (this.parseThrows !== undefined) throw this.parseThrows;
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      throw new HostError("validation", "the body is not JSON");
    }
    if (typeof body !== "object" || body === null) {
      throw new HostError("validation", "the body is not an object");
    }
    const fields = body as { delivery?: unknown; pr?: unknown; ignore?: unknown };
    if (fields.ignore === true) return null;
    if (typeof fields.delivery !== "string" || typeof fields.pr !== "number") {
      throw new HostError("validation", "the body lacks delivery or pr");
    }
    return eventFor(this.forgeId, fields.delivery, fields.pr);
  }
}

/** The event the fake source produces for a delivery id and pull request number. */
export function eventFor(forgeId: string, deliveryId: string, pr: number): NormalisedEvent {
  const threadKey = `octo-org/widgets#${String(pr)}`;
  return {
    deliveryId,
    event: "pull_request",
    action: "opened",
    kind: "pr.opened",
    repo: { forgeId, slug: "octo-org/widgets" },
    threadKey,
    concurrencyKey: threadKey,
    dedupeKey: `${threadKey}:pr.opened`,
    payload: { pr, author: "alice" },
  };
}

/** Encodes text as the raw bytes a sender would put on the wire. */
export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A signed `POST /webhook/<forgeId>` in framework-free form. */
export function signedRequest(
  forgeId: string,
  body: string,
  overrides: Partial<WebhookRequest> = {},
): WebhookRequest {
  return {
    method: "POST",
    path: `/webhook/${forgeId}`,
    headers: { "content-type": "application/json", [FAKE_SIGNATURE_HEADER]: "valid" },
    rawBody: bytes(body),
    ...overrides,
  };
}

/** Parses a JSON response body in a test. */
export function bodyOf(response: { readonly body: string }): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

/** Lets promise callbacks that are already due run. */
export function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A clock over real timers, for the tests that drive a real `node:http` server. */
export const realClock: Clock = {
  now: () => new Date(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  setTimer(fn, ms): TimerHandle {
    const timer = setTimeout(fn, ms);
    return {
      cancel: () => {
        clearTimeout(timer);
      },
    };
  },
};
