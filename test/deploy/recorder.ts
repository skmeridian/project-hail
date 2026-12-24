import type { HandleWebhook, WebhookRequest, WebhookResponse } from "../../src/webhook/types.js";

/** A fake ingest handler that records what it was called with. */
export interface Recorder {
  readonly handle: HandleWebhook;
  readonly calls: WebhookRequest[];
}

/** Builds a recording handler that answers with `response` (or throws `failure`). */
export function recorder(
  response: WebhookResponse = { status: 202, headers: { "x-hail": "queued" }, body: "accepted" },
  failure?: Error,
): Recorder {
  const calls: WebhookRequest[] = [];
  return {
    calls,
    handle: (request) => {
      calls.push(request);
      return failure === undefined ? Promise.resolve(response) : Promise.reject(failure);
    },
  };
}
