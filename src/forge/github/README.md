# forge/github

**Responsibility:** the GitHub implementation of the forge interface: REST and GraphQL calls through one typed client, webhook signature verification, and mapping GitHub payloads to host-neutral events.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`.

**Rules:**

- Talks to the GitHub API over HTTP; it never shells out to a command-line client.
- Tokens are held here and are never passed to agent processes.
- Every field read from a webhook body or an API response goes through the narrowing helpers in `json.ts`; a surprising shape is a `HostError`, never an `undefined` that flows on.
- Error messages name a field path, never an untrusted value.

## What is here

| File           | What it does                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `signature.ts` | HMAC-SHA256 verification of `X-Hub-Signature-256` over the raw bytes, constant-time, with secret rotation |
| `events.ts`    | Pure mapping from a verified delivery to a `NormalisedEvent` (job kind, thread key, dedupe key, payload)  |
| `webhook.ts`   | `createGitHubWebhookSource`: the `WebhookSource` built from the two files above                           |
| `types.ts`     | Additive, optional extensions to the shared forge contracts (to be moved into `src/forge/types`)          |
| `json.ts`      | Narrowing helpers for untrusted JSON                                                                      |

## Webhook events

Subscribe the webhook (content type `application/json`) to exactly the events in `GITHUB_WEBHOOK_EVENTS`:

| Event                 | Actions kept                                                                    | Job kind       | Dedupe key                                |
| --------------------- | ------------------------------------------------------------------------------- | -------------- | ----------------------------------------- |
| `issue_comment`       | `created`, `edited` (pull requests only)                                        | `comment`      | `<thread>:comment:<comment id>`           |
| `pull_request`        | `opened`, `synchronize`, `closed`, `reopened`, `edited`, `labeled`, `unlabeled` | `pr.<action>`  | `<thread>:pr.<action>`                    |
| `pull_request`        | `ready_for_review`                                                              | `pr.opened`    | `<thread>:pr.opened`                      |
| `pull_request`        | `enqueued`, `dequeued`                                                          | `pr.edited`    | `<thread>:pr.edited:merge-queue`          |
| `pull_request_review` | `submitted`, `dismissed`                                                        | `review`       | `<thread>:review:<review id>`             |
| `push`                | (none)                                                                          | `push`         | `<repository>:push:<ref>`                 |
| `check_suite`         | `completed`                                                                     | `check_suite`  | `<repository>:check_suite:<head commit>`  |
| `workflow_run`        | `completed`                                                                     | `workflow_run` | `<repository>:workflow_run:<head commit>` |

Everything else, including `ping`, parses to `null`. The native action is always kept in the event, so a handler can tell `ready_for_review` from `opened` and `enqueued` from `dequeued`.

An event whose sender is one of the configured `selfLogins` is still returned, flagged `selfAuthored`, so the bot's own writes are recorded but never start work by themselves.

Status: the webhook source and authentication (app JWT, installation tokens, personal access tokens; `auth.ts`) are implemented. The REST and GraphQL client is not implemented yet, so there is no GitHub `CodeHost`.
