# webhook

**Responsibility:** stateless webhook ingest: verify the signature over the raw request bytes, normalise the event, and enqueue jobs. It does no other work, so it can run as a small HTTP server or be wrapped as a serverless function.

**Allowed dependencies:** `src/core`, `src/forge`, `src/util`.

**Rules:**

- The HMAC is verified over the raw bytes before any parsing; a request that fails verification is rejected without being parsed.
- Never runs agents and never holds state outside Postgres.
- Makes no decision. A verified event becomes exactly the delivery and the job that `deliveryOf` and `jobOf` derive; routing and consent happen later, in a worker. Issue events are normalised in the forge adapter and ignored until intake is on. Ingest does not write a build-item row.
- No response and no log line carries the request body, a signature, an error message or a stack trace.

## Files

| File         | What it holds                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `types.ts`   | The contract: `WebhookRequest`, `WebhookResponse`, `HandleWebhook`, `WebhookDeps`.                   |
| `handler.ts` | `createWebhookHandler(deps)`: the whole of ingest as one framework-free function.                    |
| `health.ts`  | `createHealthMonitor`: a background database probe, plus the pure `/health` and `/ready` answers.    |
| `server.ts`  | `createWebhookServer`: the `node:http` adapter (body size cap, health endpoints, graceful shutdown). |
| `respond.ts` | `jsonResponse`: the one place a response is built, so every body is a small fixed-shape JSON object. |

## The handler

`createWebhookHandler` returns a `HandleWebhook`. Any host converts its own request into a `WebhookRequest` and calls it; the `node:http` server here and the serverless wrappers are all thin adapters around the same function.

Each forge instance has its own endpoint, `POST /webhook/<forgeId>`, where `<forgeId>` is the key of the forge in configuration. The handler looks the id up through `sourceFor` and uses that forge's `WebhookSource`, so one installation can receive from several forges at once.

The steps, in order:

1. Log `webhook.received` (forge id, method, body size).
2. Match the path and method: `404` for anything that is not `/webhook/<forgeId>`, `405` for anything but `POST`.
3. Reject a body over `maxBodyBytes` with `413`, before verification.
4. Find the source: `404` for an unknown forge id.
5. `verify` over the raw bytes: `401` when it returns false. A `verify` that throws is treated as false.
6. `parse`: `400` when it throws, `200` (`ignored`) when it returns null.
7. `serves(event.repo)`: `200` (`ignored`) and no row when it returns false. `hail serve` answers true for a configured repository and for one whose immutable id has a thread already (it was renamed; the worker decides). Only the GitHub adapter puts the id into an event so far.
8. `store.ingest(deliveryOf(event), [jobOf(event)])`: `202` when recorded, `200` (`duplicate`) when the delivery id was already recorded or when the comment or review version the event reports was already taken in (by an earlier delivery or by polling; `ingestOnce` in `src/core/processedEvents.ts` over `deps.processedEvents`), `503` with `retry-after` when the store fails.

A `503` is safe to send again (GitHub does so only when somebody asks it to): ingest is idempotent on the delivery id, so a write whose outcome is unknown is settled by the retry, not guessed.

The handler also answers `GET /health` with a plain `200`, so a serverless host can route a liveness check to the same function. It has no database state to report there.

Log events: `webhook.received`, then exactly one of `webhook.accepted`, `webhook.duplicate`, `webhook.ignored`, `repo.unconfigured.warn` (the repository is not served), `webhook.rejected` (with `status` and `reason`) or `webhook.store_unavailable`. An issue event with no immutable repository id logs `issue.repository_id.missing` instead, without issue text.

## The HTTP server

`createWebhookServer` wraps a `HandleWebhook` in `node:http`:

- It stops reading a body as soon as it is known to exceed `maxBodyBytes` (from the declared length, or from the bytes counted so far) and answers `413` without calling the handler.
- `GET /health` is liveness: always `200`, with the last known database state for humans. `GET /ready` is readiness: `200` only when the last probe reached the database and the server is not shutting down. Both are answered from memory. The probe is one cheap round trip supplied by the caller; it never measures queue depth.
- `close(graceMs)` stops accepting connections, reports not-ready, lets requests in flight finish and cuts whatever is still open after the grace period. A delivery cut off there was never acknowledged, so the sender knows that it failed.

The health monitor's remembered state is a cache for a load balancer. It is never an input to ingest, which always calls the store and reports what happened.

Signal handling and wiring (the real store, the source registry built from configuration, the database probe) belong to `hail serve` (`src/cli/compose/serve.ts`), not to this module.
