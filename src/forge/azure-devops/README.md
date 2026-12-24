# forge/azure-devops

**Responsibility:** the Azure DevOps (Azure Repos) adapter: a `CodeHost` for Azure Repos pull requests (reads, guarded writes, checks), service-hook authentication and normalisation, and token providers, over the shared `HttpTransport`. No vendor SDK.

**Allowed dependencies:** `src/forge` (types), `src/core` (types only), `src/util`, and `zod` for decoding responses.

**Status: experimental.** Checked against the vendor documentation, not against a live instance. See [docs/forges/azure-devops.md](../../../docs/forges/azure-devops.md) for the endpoint used per capability, what is emulated and what is unverified.

| File                                                                  | What it holds                                                                                                                             |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion.ts`                                                       | The pinned `api-version` values                                                                                                           |
| `slug.ts`                                                             | `organization/project/repository` slugs and request paths                                                                                 |
| `wire.ts`                                                             | Schemas for the response fields the adapter reads                                                                                         |
| `client.ts`                                                           | Request building, list paging with a `truncated` limit                                                                                    |
| `rateLimit.ts`                                                        | Error status and rate-limit header mapping                                                                                                |
| `mappers.ts`, `checks.ts`                                             | Pure translation to the forge-neutral domain types                                                                                        |
| `prReads.ts`, `conversationReads.ts`, `checkReads.ts`, `repoReads.ts` | Read services                                                                                                                             |
| `identity.ts`, `auth.ts`                                              | The bot account, access-token and service-principal token providers                                                                       |
| `prWrites.ts`, `conversationWrites.ts`, `repoWrites.ts`               | Write services: completion with the head guard, auto-complete, comments, thread status, votes, labels, branch deletion, status publishing |
| `host.ts`                                                             | `createAzureDevOpsHost`: the capability declaration and the `CodeHost` assembly                                                           |
| `webhookAuth.ts`, `webhook.ts`                                        | Service-hook verification and event normalisation                                                                                         |

**Rules:**

- Every request names an explicit `api-version`.
- Everything read from the service is decoded through a schema in `wire.ts` before use.
- A list is returned whole or throws `truncated`.
- Every write reads the current state first and writes only the difference; a guarded write re-reads the head immediately before and the merge is confirmed by reading back.
- Only a state the vendor documents as success maps to success; anything unrecognised is unknown or unresolved.
