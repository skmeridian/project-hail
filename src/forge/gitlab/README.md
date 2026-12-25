# forge/gitlab

**Responsibility:** the GitLab implementation of the forge interface, for gitlab.com and self-managed instances: REST API v4 calls through the shared `HttpTransport`, webhook authentication (secret token and signing token), and mapping GitLab payloads to host-neutral types and events. Merge requests are pull requests, resolvable discussions are review threads, and a project path such as `group/sub/project` is the repository slug.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`, and `node:crypto`.

**Rules:**

- Talks to GitLab over HTTP only; it never shells out to a command-line client.
- A project path is validated and URL-encoded before it enters a request path. A pagination link is followed only under this instance's API root.
- Lists are read whole or fail with `truncated`.
- Tokens come from a `TokenProvider` and are never logged, returned in errors or passed to agent processes.
- Webhook bodies are authenticated over the raw bytes, in constant time, before they are parsed.

**Status: experimental.** Written against GitLab's published documentation and tested with invented fixtures through a stub transport. It has not been run against a live GitLab instance. See [docs/forges/gitlab.md](../../../docs/forges/gitlab.md) for the endpoint used per capability and what is and is not verified.

| File                                  | What it holds                                                    |
| ------------------------------------- | ---------------------------------------------------------------- |
| `config.ts`                           | Instance configuration, base URL rules, capability declaration   |
| `api.ts`                              | REST client: paths, pagination, request budget                   |
| `rateLimit.ts`                        | Rate-limit headers to `RateBudget` and `RateLimited`             |
| `wire.ts`                             | Narrowing helpers for untyped JSON                               |
| `map.ts`, `approvals.ts`              | Pure mapping from GitLab JSON to forge domain types              |
| `reads.ts`                            | Read side of the forge services                                  |
| `writes.ts`, `draft.ts`               | Write side: merge, notes, labels, approvals, threads, branches   |
| `provenance.ts`                       | Who applied a label (resource label events), for `label` consent |
| `permissions.ts`                      | Live permission and group membership reads by account id         |
| `trains.ts`                           | Merge trains as the merge queue; CI pipelines                    |
| `codeHost.ts`                         | Assembles the `CodeHost`                                         |
| `tokens.ts`                           | `TokenProvider` for access tokens                                |
| `webhookVerify.ts`, `webhookParse.ts` | Webhook authentication and event normalisation                   |
| `webhook.ts`                          | The `WebhookSource`                                              |
