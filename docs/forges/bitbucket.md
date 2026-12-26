# Bitbucket Cloud

How Project Hail talks to Bitbucket Cloud. Hail's forge adapters all implement the same `CodeHost` contract (see [architecture.md](../architecture.md)); this page says what that contract maps to on Bitbucket Cloud, what is emulated and what is missing.

> **Status: experimental.** Every endpoint, field, header and status code below was verified against Atlassian's published documentation on **2026-12-24**: the Bitbucket Cloud REST API reference and its OpenAPI description, the REST introduction (pagination, filtering, partial responses), and the support pages on webhooks, event payloads, access tokens, API tokens and request limits. It has **not** been verified against a live Bitbucket workspace. The tests drive the adapter through a stub transport with invented fixtures shaped like the documented payloads. Items marked _unverified_ are places where the documentation is silent and the adapter makes a stated assumption.

The adapter covers **Bitbucket Cloud only**. See [Bitbucket Data Center](#bitbucket-data-center) for what differs there.

## Configuration

A repository is addressed by its `workspace/repo` slug. The adapter takes:

| Option          | Meaning                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `forgeId`       | The configuration key of this forge instance.                                                                                 |
| `apiBase`       | REST base. Default `https://api.bitbucket.org/2.0`. Must be HTTPS.                                                            |
| `webBase`       | Web and git base. Default `https://bitbucket.org`. Must be HTTPS.                                                             |
| `webhookSecret` | The webhook secret. Without one every webhook is rejected (use polling ingest).                                               |
| `botUuid`       | The bot account's UUID in Bitbucket's `{…}` form. Required with an access token, which cannot read the current-user endpoint. |
| `maxPages`      | Upper bound on pages followed for one list (default 50). Past it the list is an error, never a partial result.                |

### Identity is a UUID

Bitbucket Cloud removed unique user names from its API. An account has a `uuid`, an `account_id`, a `nickname` and a `display_name`; only the first two are unique and stable. Hail therefore uses the **account UUID, braces included, as the login** everywhere: in the trusted-author allowlist, in reviewer consent and in the bot's own identity. Nicknames and display names are never used to identify anyone, because anyone can choose one that matches a trusted person's.

The stable account id Hail's role lists use (`Actor.id`) is the same UUID in one canonical spelling: lower case, without braces, for example `11111111-1111-4111-8111-111111111111`.

## Authentication

| Credential                                    | How it is sent                              | Notes                                                                                                    |
| --------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Repository, project or workspace access token | `Authorization: Bearer <token>`             | Recommended bot identity. Belongs to the repository, project or workspace, not to a person.              |
| User API token (scoped)                       | HTTP basic: Atlassian account e-mail, token | For a dedicated bot user, or for the optional `operator` identity.                                       |
| git over HTTPS (either credential)            | user name `x-token-auth`, token as password | Supplied to the host's own `git` through its environment or an askpass helper, never written into a URL. |

Minimum access token scopes:

| Scope                | Needed for                                                                          |
| -------------------- | ----------------------------------------------------------------------------------- |
| `pullrequest` (read) | reading pull requests, comments, diffs, diffstat, mergeability checks               |
| `pullrequest:write`  | commenting, approving, requesting changes, updating, merging                        |
| `repository` (read)  | repository facts, branches, commit lookups, build statuses, cloning                 |
| `repository:write`   | pushing fixer commits, deleting a merged branch, publishing Hail's own build status |
| `webhook` (optional) | only if you create the webhook through the API yourself; Hail does not              |

Agents never receive any of these. Hail's host process performs every Bitbucket call and every push.

## Capability declaration

| Capability        | Value         | What Hail does about it                                                                                                                                                                                                                                                                                           |
| ----------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`          | `false`       | Pull requests have no labels (none in the pull request schema, no label endpoints). `label` consent is unavailable.                                                                                                                                                                                               |
| `reviewerRequest` | `true`        | Default consent is `reviewer`: add the bot account as a reviewer to opt a pull request in, remove it to stop.                                                                                                                                                                                                     |
| `hiddenMarkers`   | `false`       | Not documented either way, so not relied on. State lives in Hail's database; markers are only ever a mirror.                                                                                                                                                                                                      |
| `threadResolve`   | `true`        | Inline comment threads are resolved and reopened through the API.                                                                                                                                                                                                                                                 |
| `drafts`          | `native`      | The `draft` flag on the pull request.                                                                                                                                                                                                                                                                             |
| `mergeHeadGuard`  | `emulated`    | The merge call takes no expected commit. See [Merging](#merging).                                                                                                                                                                                                                                                 |
| `mergeQueue`      | `false`       | Bitbucket has merge queues, but entry is a side effect of the merge call and cannot be guarded. Hail refuses to drive one.                                                                                                                                                                                        |
| `checks`          | `true`        | Build statuses at a commit.                                                                                                                                                                                                                                                                                       |
| `requiredChecks`  | `false`       | A branch restriction (`require_passing_builds_to_merge`) holds a number of builds, no names, and reading it needs the `repository:admin` scope.                                                                                                                                                                   |
| `approvals`       | `unbound`     | An approval names no commit. Hail's own verdict, stored in its database, is what binds a review to a head.                                                                                                                                                                                                        |
| `webhookAuth`     | `hmac-sha256` | `X-Hub-Signature`.                                                                                                                                                                                                                                                                                                |
| `editHistory`     | `false`       | The API does not say who last edited a description. Body trust falls back to the stricter configured rule. Who changed a comment is not told either, so a reply in a review thread that somebody else changed cannot be recognised and still [answers the thread](../reviewers.md#a-reply-that-somebody-changed). |
| `branchSync`      | `false`       | No documented server-side "update branch". The host merges the base locally and pushes.                                                                                                                                                                                                                           |

## Endpoints used

All paths are relative to `https://api.bitbucket.org/2.0`; `{r}` stands for `/repositories/{workspace}/{repo_slug}` and `{pr}` for `{r}/pullrequests/{pull_request_id}`.

| Capability                             | Method and path                                                                | Scope                                       | Notes                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Read a pull request                    | `GET {pr}`                                                                     | `pullrequest`                               | Also the source of reviewers, participants and approvals.                                                                   |
| List pull requests                     | `GET {r}/pullrequests?state=…&q=…&pagelen=50&fields=…`                         | `pullrequest`                               | `state` repeated per native state; `q` filters on branch names and `updated_on`; `fields` adds `reviewers`, `participants`. |
| Full commit id                         | `GET {r}/commit/{commit}`                                                      | `repository`                                | Pull request objects abbreviate hashes; see below. _Unverified:_ that an abbreviated id is accepted in the path.            |
| Mergeability                           | `GET {pr}/mergeability/checks`                                                 | `pullrequest`                               | Conflicts from `git_mergeability_check`; any `blocking` check means blocked.                                                |
| Size and changed files                 | `GET {pr}/diffstat`                                                            | `pullrequest`                               | Answers with a redirect to the repository diffstat; paginated.                                                              |
| Diff                                   | `GET {pr}/diff`                                                                | `pullrequest`                               | Answers with a redirect to the repository diff; one unpaginated document. A `555` means it timed out.                       |
| Comments and inline threads            | `GET {pr}/comments?pagelen=50`                                                 | `pullrequest`                               | One collection; split by `inline` and `parent`.                                                                             |
| One comment                            | `GET {pr}/comments/{comment_id}`                                               | `pullrequest`                               |                                                                                                                             |
| Post a comment, reply, inline comment  | `POST {pr}/comments`                                                           | `pullrequest`                               | Body `content.raw`; a reply adds `parent.id`; an inline comment adds `inline.path` and `inline.to`.                         |
| Resolve / reopen a thread              | `POST` / `DELETE {pr}/comments/{comment_id}/resolve`                           | `pullrequest`                               | Top-level comments only. `409` when already resolved.                                                                       |
| Approve / withdraw                     | `POST` / `DELETE {pr}/approve`                                                 | `pullrequest:write`                         | No body, no commit.                                                                                                         |
| Request changes / withdraw             | `POST` / `DELETE {pr}/request-changes`                                         | `pullrequest:write`                         | No body, no commit.                                                                                                         |
| Create a pull request                  | `POST {r}/pullrequests`                                                        | `pullrequest:write`                         | `title`, `description`, `source.branch.name`, `destination.branch.name`, `draft`.                                           |
| Update title, description, base, draft | `PUT {pr}`                                                                     | `pullrequest:write`                         | Open pull requests only. _Unverified:_ that `draft` can be changed by this call (the reference documents it for creation).  |
| Add a reviewer                         | `PUT {pr}` with `reviewers: [{uuid}]`                                          | `pullrequest:write`                         | The whole list is sent, so the adapter reads it first and adds to it.                                                       |
| Merge                                  | `POST {pr}/merge`                                                              | `pullrequest:write`                         | `type`, `merge_strategy`, `close_source_branch`. See [Merging](#merging).                                                   |
| Build statuses at a commit             | `GET {r}/commit/{commit}/statuses?pagelen=50`                                  | `repository`                                |                                                                                                                             |
| Permission lookup                      | `GET /workspaces/{workspace}/permissions/repositories/{repo_slug}?pagelen=100` | `repository`, as a repository administrator | Effective permission of each user. Not a `CodeHost` member. See [Trust fields](#trust-fields).                              |
| Publish Hail's own status              | `POST {r}/commit/{commit}/statuses/build`                                      | `repository`                                | An existing `key` is overwritten, which makes the call idempotent. `refname` ties it to the pull request's source branch.   |
| Default branch                         | `GET {r}`                                                                      | `repository`                                | `mainbranch.name`.                                                                                                          |
| Immutable repository id                | `GET {r}`                                                                      | `repository`                                | `uuid`, in lower case without braces. The instance owns the repository under it.                                            |
| Branch head                            | `GET {r}/refs/branches/{name}`                                                 | `repository`                                | `target.hash` (full).                                                                                                       |
| Delete a branch                        | `DELETE {r}/refs/branches/{name}`                                              | `repository:write`                          | The tip is read right before; at another commit nothing is deleted. A `404` is treated as already done.                     |
| Who am I                               | `GET /user`                                                                    | `account`                                   | Only with a user API token. Access tokens have no `account` scope, hence `botUuid`.                                         |

**Pagination.** Collections are read by following the `next` link in the response body, as the documentation instructs, never by constructing page URLs. A `next` link that does not start with the configured API base is refused, so a response can never redirect the credential to another host. More than `maxPages` pages is a `truncated` error.

**Commit ids.** Pull request objects and webhook payloads carry abbreviated commit hashes (the schema allows seven or more hex digits). A review, an approval and a merge must each name an exact commit, so the adapter resolves the head to its full 40-digit id through the commit endpoint (in the source repository, which matters for forks) and caches the immutable mapping in memory. The abbreviated hash in a webhook payload is passed along only as a hint.

**Redirects.** The pull request `diff` and `diffstat` endpoints answer `302` to the repository-level endpoints on the same host. The transport must follow same-host redirects.

## What maps cleanly

- Pull requests, their state (`OPEN`; `MERGED`; `DECLINED` and `SUPERSEDED` both read as closed), the native draft flag, source and destination branches, forks.
- Conversation comments, and plain-text command tags in them.
- Inline comment threads with resolve and reopen.
- Build statuses as checks: `INPROGRESS` is in progress, `SUCCESSFUL` success, `FAILED` failure, `STOPPED` cancelled; any other state is `unknown`, which is never treated as success. The check name is the status `key`, the identifier Bitbucket documents as distinguishing one status from another on the same commit.
- Merge strategies: Hail's `merge`, `squash` and `rebase` map to `merge_commit`, `squash` and `rebase_fast_forward`. When the destination branch lists its allowed strategies and the wanted one is not among them, the merge is refused before it is attempted.

## What is emulated

### Merging

Bitbucket's merge call has no parameter for the expected head commit, so Hail's "merge only this exact commit" rule is enforced around it:

1. Re-read the pull request immediately before merging. If it is already merged at the expected head, return that result (a repeated job is harmless). If it is closed, queued, a draft, or its head is not the expected commit, refuse.
2. Call `POST {pr}/merge` with an explicit `close_source_branch`, so Bitbucket does not fall back to whatever was chosen when the pull request was opened.
3. Verify the result: the pull request must read as merged and its source commit must still be the expected one. If Bitbucket merged a different head in the window between step 1 and step 2, the adapter raises `head_moved` loudly rather than report success. An error of that read never counts as the answer to the merge: the outcome stays unknown, and the merge step reads the pull request again.

Status handling for the merge call, per the reference:

| Answer | Meaning                                    | Adapter                                                                                                   |
| ------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `200`  | Merged; the body is the pull request.      | Verify and return the merge commit.                                                                       |
| `202`  | Still running, or placed in a merge queue. | Re-read the pull request: merged → verify; queued → refuse; otherwise a retryable error (no blind retry). |
| `400`  | Cannot be merged.                          | `not_mergeable`.                                                                                          |
| `409`  | A ref changed while merging.               | Re-read the head: moved → `head_moved`; unchanged → retryable.                                            |
| `555`  | Timed out.                                 | Retryable. The retry starts again at step 1, so an already-completed merge is detected, not repeated.     |

The window between the re-read and the merge call cannot be closed from outside Bitbucket. Step 3 detects a head that moved inside it but cannot undo the merge. Deployments that need a hard guarantee should also restrict who can push to branches under review.

### Reviews and approvals

Bitbucket has no review objects, only each participant's current position (`approved`, `changes_requested` or none). Hail reads those positions as its reviews and approvals. Because a position names no commit, Hail's approval checks the head itself immediately before calling `approve`, and an approval body, which Bitbucket has no place for, is posted as a comment.

### Reviewer consent

`reviewer` consent reads the pull request's `reviewers` list for the bot's UUID. _Unverified:_ whether the identity behind an access token can be chosen as a reviewer in Bitbucket's interface. If it cannot in your workspace, give Hail a dedicated bot user with an API token, or use `command` or `branch` consent.

## Trust fields

Hail's trust decisions fail closed on these fields, so this section states where each comes from. Checked against the Bitbucket Cloud REST API reference (its published OpenAPI document) on **2026-12-24**; nothing was run against a live workspace.

| Field               | Source                                                                                 | Verified in the reference                                                                                                                                                                                            | Assumed or unavailable                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Actor.id`          | The account `uuid`, lower case and without braces                                      | `uuid` is a property of every `account` object                                                                                                                                                                       | None. An account object without a UUID gets a login and no id, and holds no role                                                                                          |
| Comment edit state  | `created_on` and `updated_on` of a comment                                             | Both properties. There is no edit flag and no editor                                                                                                                                                                 | That `updated_on` equals `created_on` on a comment nobody edited. If it does not, the comment stops counting as a command, which is the safe direction                    |
| `CheckRun.headSha`  | The last path segment of the status's `links.commit.href`, when it is a full commit id | `commitstatus.links.commit` is a link property; commits are addressed as `/commit/{commit}`                                                                                                                          | That the link is always present and ends in the full id. Without it the check has no `headSha` and is never current; the commit that was asked about is never substituted |
| `CheckRun.sourceId` | **Not set**                                                                            | The `commitstatus` object has `key`, `name`, `state`, `url`, `refname`, `description`, the two dates and links: nothing names the account or integration that posted it                                              | Unavailable. A producer identity is not invented from `key`, which the poster chooses. A required check can be bound by name only on this forge                           |
| Who applied a label | **Not available**                                                                      | Bitbucket Cloud pull requests have no labels                                                                                                                                                                         | `label` consent cannot be used; startup refuses it because the adapter has no `labels` and no `labelAppliedBy`                                                            |
| Permission level    | `permission` of the account's entry in the repository's effective permissions          | The route, that it returns "the highest level of permission the user has" without distinguishing direct from group access, the values `admin`, `write`, `read`, and that only a repository administrator may call it | That an account with no access is simply not listed (read as `none`)                                                                                                      |
| Group membership    | **Not available**                                                                      | The 2.0 reference has routes that list a repository's group permissions, none that says whether an account is in a group                                                                                             | The lookup has no `isTeamMember`; the team source is unreadable here and grants nothing                                                                                   |

Mapping to Hail's permission levels: `admin` is `admin`, `write` is `write`, `read` is `read`, not listed is `none`. Any other value is an error.

The permission list is read whole (or the read fails with `truncated`) and the account is matched on its UUID only. No `q` filter is sent: the reference says the list can be filtered "by user" but gives no field path for it, and an unverified filter that matched nothing would read as "no access" for everyone. The cost is one or more list pages per lookup.

The lookup is exported as `createPermissionLookup` and is on the host object as `permissionLookup`. It needs a credential with administrator permission on the repository; without it the read fails with `forbidden` and no role is granted from the forge permission.

### Text that the fixer may read

Hail passes a review comment to the fixer only when nobody but trusted accounts changed it ([rules](../authorization.md#whose-review-comments-the-fixer-reads)). On Bitbucket Cloud:

- **Who changed a comment:** cannot be told. A comment with a newer `updated_on` is withheld, even when its author changed it.
- **Whether the text was changed:** only `updated_on` hints at it. The API description does not say whether resolving or reopening a thread moves that time. If it does, a comment that nobody changed is withheld from then on. The remedy is a new comment.
- **Hidden comments:** the API has no such state.

### Webhook events: author id and edit version

- **`authorId`** is `actor.uuid` without braces, in lower case.
- **`editVersion`** of a comment event is `comment.updated_on`, or `created_on` when there is no update time: the fields of the API's pull request comment, which is what polling uses.
- **Verified (2026-12-24):** `created_on` and `updated_on` on the comment object and `uuid` on the account object, in the published API description. **Not verified:** the event payloads page itself could not be read on that date, so that the webhook's `comment` and `actor` are those same objects is assumed.
- Approval events are given no version: the event has a date, but it is not established that polling reads the same instant from the participant list.
- **Bot accounts.** `isBotAccount` compares account ids: an account that carries an id is the bot exactly when the id is the bot's UUID.
  An event that lacks the field carries no version and is ingested without the once-only check, as before; a version that differs between the two paths costs one repeated job, never a lost one.

## What is not supported

- **Labels**, and therefore `label` consent and label-based filters.
- **Merge queues.** The adapter refuses to merge a pull request that is queued and reports one that Bitbucket queued on its own.
- **Server-side branch update** and **edit history**.
- **The issue tracker.** Comment and label targets of kind `issue` are refused.
- **Bitbucket Pipelines control** (re-running a pipeline, reading step logs). Statuses are read; pipelines are not driven.
- **A remaining-requests budget.** Bitbucket reports a limit and a near-limit flag, not a remaining count.

## Webhooks

Create a repository (or workspace) webhook pointing at Hail's ingest URL, set a **secret**, and select these triggers:

| Bitbucket event key                                                          | Hail event       | Dedupe key suffix                        |
| ---------------------------------------------------------------------------- | ---------------- | ---------------------------------------- |
| `pullrequest:created`                                                        | `pr.opened`      | none (newest wins)                       |
| `pullrequest:updated`                                                        | `pr.synchronize` | none (newest wins)                       |
| `pullrequest:fulfilled`, `pullrequest:rejected`                              | `pr.closed`      | none                                     |
| `pullrequest:approved`, `pullrequest:unapproved`                             | `review`         | `<account uuid>.<position>`              |
| `pullrequest:changes_request_created`, `pullrequest:changes_request_removed` | `review`         | `<account uuid>.<position>`              |
| `pullrequest:comment_created`, `pullrequest:comment_updated`                 | `comment`        | the comment id                           |
| `pullrequest:comment_resolved`, `pullrequest:comment_reopened`               | `review`         | `thread-<comment id>`                    |
| `repo:commit_status_created`, `repo:commit_status_updated`                   | `check_suite`    | the commit id (repository-level)         |
| `repo:push`                                                                  | `push`           | `refs/heads/<branch>` (repository-level) |

Everything else is acknowledged and ignored.

- **Signature.** Bitbucket sends `X-Hub-Signature: sha256=<hex>`, the HMAC-SHA256 of the request body under the webhook secret. Hail computes the HMAC over the raw bytes exactly as received, before any parsing, compares in constant time, and rejects a missing header, any other method prefix and any malformed value. The documentation notes the method may change in future; Hail will then reject deliveries rather than guess, and the adapter must be updated.
- **Delivery id.** `X-Request-UUID`, prefixed with the forge id when Bitbucket is not the installation's default forge. _Unverified:_ whether a redelivery (Bitbucket retries a failed delivery twice, counted in `X-Attempt-Number`) keeps the same request UUID. If it does not, the job dedupe keys above still collapse the duplicate.
- **`pullrequest:updated` is coarse.** Bitbucket sends the same event for a new head commit, an edited title or description, and a changed reviewer list. Hail routes it as `pr.synchronize` and re-reads the pull request, which is what it does for every event anyway.
- **Approvals have no id.** One account holds one position at a time, so account plus position identifies the event, and polling can rebuild the same key from the participant list.
- **A push payload can list several refs** but becomes one event, for the first branch in it that still exists. Pull request heads are also announced through `pullrequest:updated`, so nothing in the loop depends on the others.
- **Payloads are hints.** Hail keeps a handful of fields and re-reads every fact from the API before acting.

## Rate limits

Bitbucket measures authenticated calls per identity in a rolling one-hour window (1,000 requests an hour by default, more for access tokens on larger paid workspaces) and answers `429` beyond it. It documents `X-RateLimit-Limit`, `X-RateLimit-Resource` and `X-RateLimit-NearLimit` on some responses, but no reset time and no remaining count. Hail treats a `429` as "not now": it waits for `Retry-After` when Bitbucket sends one (_unverified:_ the documentation does not promise it) and otherwise for five minutes, without spending a retry attempt.

## Bitbucket Data Center

Not implemented. Data Center (the self-hosted product) is a different server with a different API, so it needs its own adapter rather than a base-URL change. Per Atlassian's Data Center documentation, which was **not** reviewed in detail for this page, the differences an adapter would have to handle include:

- **Addressing:** repositories live under a project key (`/rest/api/latest/projects/{projectKey}/repos/{slug}`), not a workspace.
- **Pagination:** `start` / `limit` / `isLastPage` / `nextPageStart` rather than a `next` link.
- **Authentication:** HTTP access tokens (personal, project or repository) sent as bearer tokens.
- **Identity:** users have a unique `name` / `slug`, so logins would not be UUIDs.
- **Merging:** the merge call takes the pull request `version` as an optimistic lock, which would allow a stronger head guard than the emulation above.
- **Comments and tasks:** threaded comments with a different shape; blocking comments are "tasks".
- **Build statuses:** a different build-status API and state set.
- **Webhooks:** different event keys (`pr:opened`, `pr:from_ref_updated`, `pr:comment:added`, …) and payloads; the signature header is also `X-Hub-Signature` with HMAC-SHA256 when a secret is set.

Treat that list as a starting point for whoever writes the adapter, not as verified fact.
