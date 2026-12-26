# forge/gitea

**Responsibility:** the Gitea and Forgejo implementation of the forge interface, for self-hosted instances: REST calls through the shared HTTP transport, webhook signature verification and mapping of webhook payloads to host-neutral events. One adapter serves both products; the `flavor` option selects the few places where their published references differ.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`.

**Rules:**

- Talks to the API over the `HttpTransport` it is given; it never spawns a command-line client and never reads the environment.
- Tokens stay in the token provider and the transport; they are never passed to agent processes, logged or put in a URL.
- Every response field is narrowed from `unknown` before use. A response that is not what the reference describes is an error, not a default.
- A list is complete or the call throws `truncated`.

**Status: experimental.** Written against the published API references and webhook documentation; not yet verified against a live instance. What was checked, what is emulated and what is unverified is in [docs/forges/gitea.md](../../../docs/forges/gitea.md).

| File                                            | Holds                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `codeHost.ts`                                   | `createGiteaCodeHost` and the capability declaration                           |
| `context.ts`                                    | Options, base URL and slug validation, path building                           |
| `wire.ts`                                       | Narrowing of untrusted response values                                         |
| `paginate.ts`                                   | Complete-or-`truncated` list reading                                           |
| `mappers.ts`                                    | Response objects to forge-neutral types                                        |
| `requiredChecks.ts`                             | The status checks a branch requires, from the branch response                  |
| `readPulls.ts`, `readReviews.ts`, `readMisc.ts` | Read services; `reads.ts` groups them                                          |
| `writePulls.ts`, `writeMisc.ts`                 | Write services, each check-then-act                                            |
| `provenance.ts`                                 | Who applied a label (issue timeline), for `label` consent                      |
| `permissions.ts`                                | Live permission and team reads, addressed by login and confirmed by account id |
| `webhookVerify.ts`, `webhookParse.ts`           | Signature check and event normalisation; `webhooks.ts` joins them              |
| `errors.ts`                                     | HTTP status to `HostError` mapping for this API                                |
| `tokens.ts`                                     | Access-token provider                                                          |
