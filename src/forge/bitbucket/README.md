# forge/bitbucket

**Responsibility:** the Bitbucket Cloud implementation of the forge interface: REST calls through the injected `HttpTransport`, webhook signature verification, and mapping Bitbucket payloads to host-neutral events.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`.

**Rules:**

- Talks to the Bitbucket Cloud REST API (`https://api.bitbucket.org/2.0`) over HTTP only; it never shells out.
- Every network call goes through the injected transport. A pagination link is followed only when it stays under the configured API base.
- Lists are complete or throw `truncated`. Reads throw `HostError`; they never return a default in place of an answer.
- An account is identified by its UUID. Display names and nicknames are not unique and are never used for identity.
- Commit ids handed to the rest of Hail are always the full 40 digits, although Bitbucket abbreviates them on pull request objects.
- Tokens are held by the token provider and the transport and are never passed to agent processes.

| File             | Holds                                                                  |
| ---------------- | ---------------------------------------------------------------------- |
| `config.ts`      | options, the capability declaration, slug parsing and path building    |
| `wire.ts`        | narrowing of untrusted JSON and the small mappers                      |
| `client.ts`      | the transport wrapper: pagination, commit id resolution, error mapping |
| `auth.ts`        | the `TokenProvider` and git credentials                                |
| `webhook.ts`     | `X-Hub-Signature` verification and event normalisation                 |
| `pulls.ts`       | pull request reads                                                     |
| `discussion.ts`  | comments, inline comment threads and approvals (reads)                 |
| `meta.ts`        | build statuses as checks, repository facts, identity                   |
| `permissions.ts` | live repository permission reads by account UUID                       |
| `merge.ts`       | merge with the emulated head guard                                     |
| `writes.ts`      | comments, threads, approvals, pull request and branch writes, statuses |
| `host.ts`        | `createBitbucketCodeHost`, the full `CodeHost`                         |
| `index.ts`       | `createBitbucketReads` (read-only composition) and the public exports  |

Status: **experimental**. Written against the Bitbucket Cloud documentation and exercised only through a stub transport; it has not been run against a live workspace. What was checked, what is emulated and what is unsupported is in [docs/forges/bitbucket.md](../../../docs/forges/bitbucket.md). Bitbucket Data Center has a different API and is not supported.
