# Gitea and Forgejo

Project Hail talks to self-hosted Gitea and Forgejo instances through one adapter, `src/forge/gitea`. The adapter reports the forge kind `gitea` for both and tells the two products apart with a `flavor` option (`gitea` or `forgejo`), because their published API references differ in a few places.

The adapter is built with `createGiteaCodeHost`. Selecting it from the configuration file and routing webhook requests to it belong to composition code that is not in the tree yet; the option names below are the adapter's own.

> **Status: experimental.** Every endpoint, field, header and status below was checked against the vendors' current published documentation on **2026-12-24**. **Nothing was verified against a live instance.** Sections marked _unverified_ say where the documentation is silent and the adapter relies on a conservative assumption. Treat the adapter as experimental until someone has run it against a real instance of each product.

## Sources

| Product | Document                                            | Where                                                                                                                                |
| ------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Gitea   | API reference (Swagger document, `main` branch)     | `templates/swagger/v1-swagger.generated.json` in the `go-gitea/gitea` repository; rendered at <https://docs.gitea.com/api/>          |
| Gitea   | API usage: authentication, pagination, token scopes | <https://docs.gitea.com/development/api-usage>, <https://docs.gitea.com/development/oauth2-provider>                                 |
| Gitea   | Webhooks: headers, signature, event payloads        | <https://docs.gitea.com/usage/webhooks>                                                                                              |
| Gitea   | Pull requests: work-in-progress prefixes            | <https://docs.gitea.com/usage/pull-request>                                                                                          |
| Forgejo | API reference (Swagger document, `forgejo` branch)  | `templates/swagger/v1_json.tmpl` in the `forgejo/forgejo` repository on Codeberg; each instance serves its own at `/swagger.v1.json` |
| Forgejo | API usage: authentication, pagination               | <https://forgejo.org/docs/latest/user/api-usage/>                                                                                    |
| Forgejo | Access token scopes                                 | <https://forgejo.org/docs/latest/user/token-scope/>                                                                                  |
| Forgejo | Webhooks: headers, signature                        | <https://forgejo.org/docs/latest/user/webhooks/>                                                                                     |

Both APIs live under `<base_url>/api/v1`. An instance's own reference at `<base_url>/api/swagger` is the authority for the version it runs.

## Adapter options

- **`baseUrl`** (`base_url` in configuration) is required: the web root of the instance, including any sub-path (`https://forge.example/git`). It must be `http` or `https` and must not contain credentials, a query or a fragment.
- **`flavor`** is `gitea` or `forgejo`.
- **Repository slugs** are exactly `owner/name`.
- **`botLogin`** is the login of the account the token belongs to.

### Authentication

Both products document `Authorization: token <value>` for API tokens (and also accept `Authorization: Bearer <value>` and HTTP basic). The adapter's token provider presents the token with the `token` scheme. Tokens are long-lived personal access tokens of a dedicated bot account; neither product offers a short-lived installation token, so rotate the token on your own schedule.

Minimum token scopes, from the scope tables of both products:

| Scope              | Needed for                                                             |
| ------------------ | ---------------------------------------------------------------------- |
| `write:repository` | Pull requests, reviews, merges, commit statuses, branches (`/repos/*`) |
| `write:issue`      | Comments and labels (the issue routes)                                 |
| `read:user`        | `GET /user`, used to confirm who the token belongs to                  |

A read-only deployment (review without writes) can use `read:repository` and `read:issue`. Forgejo can additionally restrict a token to specific repositories; such a token may hold only the repository and issue scopes, so `GET /user` is then unavailable and the bot login must be configured correctly by hand. The bot account also needs write access to each repository as a collaborator or team member, and merge rights under any branch protection.

`git` over HTTPS uses the bot login and the same token as HTTP basic credentials. They are handed to host-side `git` through its environment and never placed in a URL or given to an agent.

### Webhook setup

Create a webhook of type **Gitea** (on Forgejo: **Forgejo** or **Gitea**) on the repository, organisation or instance:

- **Target URL:** the URL at which Hail's webhook ingest receives deliveries for this forge.
- **HTTP method:** `POST`. **Content type:** `application/json`. Form-encoded and `GET` deliveries are refused.
- **Secret:** a long random value, also given to Hail. Hail refuses every delivery when no secret is configured.
- **Events:** pull request events (including labels, assignment, synchronisation, review, review request and comments) and push. On Gitea also commit status and workflow run.

**Signature.** Both products sign the raw request body with HMAC-SHA256 under the secret and send the lower-case hex digest without a prefix: Gitea in `X-Gitea-Signature`, Forgejo in `X-Forgejo-Signature`. Gitea also documents `X-Hub-Signature-256` with a `sha256=` prefix. Hail computes the digest over the bytes exactly as received, before parsing, and compares in constant time. If more than one of these headers is present, every one must be valid. The legacy SHA-1 header is ignored. More than one secret may be configured while a secret is rotated.

**Delivery id and event name.** `X-Gitea-Delivery` or `X-Forgejo-Delivery` gives the delivery id; on a forge that is not the installation's default, Hail prefixes it with the forge id. Gitea sends two event headers that name some events differently (`X-Gitea-Event` and the more exact `X-Gitea-Event-Type`), so Hail tells comment and review deliveries apart by what the body contains, not by the header.

## Webhook events

| Delivery (body shape)                                                               | Job kind         | Thread | Dedupe discriminator                      |
| ----------------------------------------------------------------------------------- | ---------------- | ------ | ----------------------------------------- |
| Pull request `opened`                                                               | `pr.opened`      | PR     | none                                      |
| Pull request `closed` (also a merge)                                                | `pr.closed`      | PR     | none                                      |
| Pull request `reopened`                                                             | `pr.reopened`    | PR     | none                                      |
| Pull request `edited`                                                               | `pr.edited`      | PR     | none                                      |
| Pull request `synchronized`                                                         | `pr.synchronize` | PR     | none                                      |
| Pull request `label_updated`                                                        | `pr.labeled`     | PR     | none                                      |
| Pull request `label_cleared`                                                        | `pr.unlabeled`   | PR     | none                                      |
| Pull request `assigned`, `unassigned`, `review_requested`, `review_request_removed` | `pr.edited`      | PR     | none                                      |
| Comment `created` or `edited` on a pull request                                     | `comment`        | PR     | comment id                                |
| Review approved, rejected or commented                                              | `review`         | PR     | review id, else `<head>.<state>.<author>` |
| `push`                                                                              | `push`           | repo   | the ref                                   |
| `status` (Gitea)                                                                    | `check_suite`    | repo   | commit id                                 |
| `workflow_run` (Gitea)                                                              | `workflow_run`   | repo   | commit id                                 |

Everything else returns no event: comments on plain issues, deleted comments, milestones, releases, wiki, packages, repository and organisation events.

Points that follow from the payload documentation:

- **Label deliveries do not name the label.** `label_updated` is sent for an added or a removed label, so `pr.labeled` is only a hint that labels changed. Consent is always re-read from the forge, never taken from a payload.
- **There is no job kind for reviewer or assignee changes**, which matter to `reviewer` consent. They arrive as `pr.edited` with the original action kept in the event.
- **Review payloads are not documented to carry a review id.** When one is present it is the dedupe discriminator; otherwise the key is built from the head commit, the review state and the author.
- **`workflow_run`** is used only when the run object names a commit; the fields of that object are _unverified_.

## Capability table

| Capability        | Value          | Why                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `labels`          | yes            | Pull requests carry labels through the issue routes.                                                                                                                                                                                                                                                                                                                     |
| `hiddenMarkers`   | no             | Neither reference says how an HTML comment in a body is displayed. _Unverified_, so the conservative value is declared.                                                                                                                                                                                                                                                  |
| `threadResolve`   | yes            | Both document resolve and unresolve for a review comment.                                                                                                                                                                                                                                                                                                                |
| `drafts`          | `title-prefix` | Drafts are marked by a title prefix; the `draft` flag in a response is read-only.                                                                                                                                                                                                                                                                                        |
| `mergeHeadGuard`  | `emulated`     | See [Merge](#merge).                                                                                                                                                                                                                                                                                                                                                     |
| `mergeQueue`      | no             | Gitea's reference lists merge-queue routes; Forgejo's does not. Not implemented.                                                                                                                                                                                                                                                                                         |
| `checks`          | yes            | Commit statuses.                                                                                                                                                                                                                                                                                                                                                         |
| `requiredChecks`  | yes            | The branch states its status contexts and approvals, not the rest. See [Required checks](#required-checks).                                                                                                                                                                                                                                                              |
| `approvals`       | `commit-bound` | A review carries `commit_id`.                                                                                                                                                                                                                                                                                                                                            |
| `webhookAuth`     | `hmac-sha256`  | See above.                                                                                                                                                                                                                                                                                                                                                               |
| `editHistory`     | no             | No documented route reports who last edited a body. The `editHistory` member is still present, for label provenance only; its `lastEditors` throws `unsupported`. Who changed a comment is not told either, so a reply in a review thread that somebody else changed cannot be recognised and still [answers the thread](../reviewers.md#a-reply-that-somebody-changed). |
| `reviewerRequest` | yes            | `requested_reviewers`.                                                                                                                                                                                                                                                                                                                                                   |
| `branchSync`      | yes            | `POST …/pulls/{index}/update?style=merge`.                                                                                                                                                                                                                                                                                                                               |

### Required checks

The branch response documents the protection in effect, so reading the repository is enough; the `branch_protections` routes are not used. Each entry of `status_check_contexts` can be a pattern: at least one status must match it, and every status that matches must pass. When status checks are on and no context is named, the forge wants every status to pass, which Hail reads as the pattern `*`.

A pattern with `[ ]`, `{ }` or a backslash is more than Hail's patterns can say. The list then counts as not read, never as empty; see [Checks](../checks.md#which-checks-are-required). The reference does not describe how a pattern is matched. That was read from the forge's source and is _unverified_ against a running instance.

The response also states `required_approvals`. A protection can ask for more, such as signed commits, no rejected review, an up-to-date branch or a merge queue, and the response does not show it. **So Hail does not merge into a protected branch by itself today:** the gate names "branch protection, details not shown", and a person merges. The forge also does not say whether an account is bound by its protection. In the source of both products a merge gets past a protection only when the request sets `force_merge`, which Hail never sends. That is _unverified_ against a running instance, so Hail does not rely on it.

## Endpoints

All paths are relative to `<base_url>/api/v1/repos/{owner}/{repo}` unless they start with `/user`. Every path below exists in both references.

### Reads

| Capability              | Method and path                                                                                               | Notes                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request            | `GET /pulls/{index}`                                                                                          | Also the source of mergeability (`mergeable`, and `mergeable_state` on Gitea) and size (`changed_files`, `additions`, `deletions`).                                                                                     |
| Pull request list       | `GET /pulls?state=&sort=recentupdate&page=&limit=`                                                            | `state` is `open`, `closed` or `all`; merged is a closed pull request with `merged: true`. Branch, label and time filters are applied by the adapter; with a time filter it stops only after a page with no recent row. |
| Changed files           | `GET /pulls/{index}/files?page=&limit=`                                                                       | No patch text.                                                                                                                                                                                                          |
| Diff                    | `GET /pulls/{index}.diff`                                                                                     | Plain text.                                                                                                                                                                                                             |
| Comments                | `GET /issues/{index}/comments?since=`                                                                         | Documented without paging parameters.                                                                                                                                                                                   |
| One comment             | `GET /issues/comments/{id}`                                                                                   | `204` or `404` means the comment is gone.                                                                                                                                                                               |
| Labels                  | `GET /issues/{index}/labels`                                                                                  |                                                                                                                                                                                                                         |
| Reviews                 | `GET /pulls/{index}/reviews?page=&limit=`                                                                     | States `APPROVED`, `REQUEST_CHANGES`, `COMMENT`, `PENDING`; `REQUEST_REVIEW` entries are review requests and are left out.                                                                                              |
| Review comments         | `GET /pulls/{index}/reviews/{id}/comments`                                                                    | One request per review that has comments.                                                                                                                                                                               |
| Checks                  | `GET /commits/{sha}/statuses?page=&limit=`                                                                    | Newest status per context.                                                                                                                                                                                              |
| Commit of a check       | `GET /commits/{sha}/status?page=1&limit=1`                                                                    | Only its `sha`: the commit the forge resolved the reference to. See [Trust fields](#trust-fields).                                                                                                                      |
| Label provenance        | `GET /issues/{index}/timeline?page=&limit=`, then `GET /issues/{index}/labels`                                | Who applied a label. See [Trust fields](#trust-fields).                                                                                                                                                                 |
| Permission lookup       | `GET /collaborators/{collaborator}/permission`, `GET /orgs/{org}/teams`, `GET /teams/{id}/members/{username}` | Not a `CodeHost` member. See [Trust fields](#trust-fields).                                                                                                                                                             |
| Default branch          | `GET` on the repository                                                                                       | `default_branch`.                                                                                                                                                                                                       |
| Immutable repository id | `GET` on the repository                                                                                       | `id`. The instance owns the repository under it.                                                                                                                                                                        |
| Branch head             | `GET /branches/{branch}`                                                                                      | `commit.id`.                                                                                                                                                                                                            |
| Required checks         | `GET /branches/{branch}`                                                                                      | `protected`, `enable_status_check`, `status_check_contexts`. After a refusal also `GET /repos/{owner}/{repo}` (`permissions.admin`).                                                                                    |
| Identity                | `GET /user`                                                                                                   |                                                                                                                                                                                                                         |

### Writes

| Capability          | Method and path                                     | Body                                                                                     |
| ------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Create pull request | `POST /pulls`                                       | `head`, `base`, `title`, `body`                                                          |
| Update pull request | `PATCH /pulls/{index}`                              | `title`, `body`, `base`                                                                  |
| Set draft           | `PATCH /pulls/{index}`                              | `title` with or without the `WIP: ` prefix                                               |
| Merge               | `POST /pulls/{index}/merge`                         | Gitea: `do`; Forgejo: `Do`; both: `head_commit_id`, `delete_branch_after_merge`          |
| Comment             | `POST /issues/{index}/comments`                     | `body`                                                                                   |
| Add labels          | `POST /issues/{index}/labels`                       | `labels` (names)                                                                         |
| Remove label        | `DELETE /issues/{index}/labels/{id}`                | By numeric id, read first                                                                |
| Ensure label        | `GET /labels`, then `POST /labels`                  | `name`, `color` (`#rrggbb`), `description`                                               |
| Approve             | `POST /pulls/{index}/reviews`                       | `event: "APPROVED"`, `body`, `commit_id`                                                 |
| Request reviewers   | `POST /pulls/{index}/requested_reviewers`           | `reviewers`                                                                              |
| Reply in a thread   | `POST /pulls/{index}/comments/{id}/replies`         | `body`                                                                                   |
| Resolve a thread    | `POST /pulls/comments/{id}/resolve` or `/unresolve` |                                                                                          |
| Update branch       | `POST /pulls/{index}/update?style=merge`            |                                                                                          |
| Delete branch       | `DELETE /branches/{branch}`                         | The tip is read right before; at another commit nothing is deleted. `404` counts as done |
| Publish a status    | `POST /statuses/{sha}`                              | `context`, `state`, `description`, `target_url`                                          |

Every write reads what it depends on first and sends only the difference, so a repeated job is harmless: adding a present label, removing an absent one and drafting a draft send nothing, and a pull request that is already merged is refused as `not_mergeable` before any merge is sent.

### Merge

Merge styles map directly: `merge`, `squash`, `rebase`.

Both references list a `head_commit_id` field on the merge body, but neither describes it or says how a mismatch is answered. The head guard therefore does not rest on it alone:

1. The pull request is re-read immediately before the call; a head other than the expected commit is `head_moved` and nothing is sent. A pull request that is not open (closed, or already merged) is `not_mergeable` and nothing is sent.
2. The merge is sent with `head_commit_id` set to the expected commit.
3. The pull request is re-read after the call, whether it succeeded or failed. Merged at the expected commit is success; any other head is `head_moved`; a `405` or `409` with the head unchanged is `not_mergeable`. A successful call that leaves the pull request open is reported as a transient error, never as a merge. An error of that read never counts as the answer to the merge: the outcome stays unknown, and the merge step reads the pull request again.

A failed or cut-off merge call is settled by reading, never by sending the merge again. This is why the capability is declared `emulated`.

### Pagination, errors and rate limits

- **Pagination** uses `page` and `limit`. Both products document a `Link` header with `rel="next"` and an `x-total-count` header. The adapter follows `next`, otherwise compares the count with what it collected, and with neither header reads until an empty page. It does not infer the last page from a short page, because an instance caps `limit` at its own `max_response_items`. A list that cannot be read to its end throws `truncated`; a partial list is never returned.
- **Errors** carry a JSON body with a `message`. Statuses map to: `401`/`403` forbidden, `404` not found, `409` conflict, `413` (Forgejo: quota) and `423` (Forgejo: archived repository) forbidden, `429` rate limited, `408` and `5xx` transient, other `4xx` validation.
- **Rate limits.** Neither product documents a request quota or quota headers, so `rateBudget` is empty. A `429` (from a reverse proxy, for example) is treated as "not now": the job waits for `Retry-After`, or one minute when the header is absent.

## What is emulated

- **Review threads.** The API has no thread object; review comments are listed per review. A thread is every comment on the same file and line, oldest first, and its id is the id of its first comment (the id the reply and resolve routes take). A thread counts as resolved only when every comment in it has a `resolver`. Listing costs one request per review that has comments. How replies are attached to a conversation is _unverified_.
- **Drafts.** A draft is a title starting with `WIP:` or `[WIP]` (Gitea's documented defaults; an instance can configure others). The adapter reads the `draft` flag when present and writes the `WIP: ` prefix. A draft marked by a prefix the adapter does not know cannot be cleared and is reported as unsupported. Forgejo's prefix list is _unverified_.
- **Merge head guard.** See [Merge](#merge).
- **Branch update guard.** The update route takes no expected head; the head is re-read immediately before the call.
- **Approval verdict.** Computed from reviews: each reviewer's newest approving, rejecting or dismissed review counts. Whether an approval is required is branch-protection policy the summary does not report, so the verdict is never `review_required`.
- **Mergeability.** `conflicts: none` is reported only on a positive answer. Gitea's `mergeable_state` is used when present. On Forgejo only the boolean exists; `false` on a non-draft is reported as conflicting, which is _unverified_ for the moment the instance is still computing.

## Differences between Gitea and Forgejo found in the references

| Topic                      | Gitea                                                               | Forgejo                                                                     |
| -------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Signature header           | `X-Gitea-Signature`; also `X-Hub-Signature-256`                     | `X-Forgejo-Signature`                                                       |
| Delivery and event headers | `X-Gitea-Delivery`, `X-Gitea-Event`, `X-Gitea-Event-Type`           | `X-Forgejo-Delivery`, `X-Forgejo-Event`; the Gitea names are sent as well   |
| Merge body keys            | `do`, `merge_title_field`, `merge_message_field`, `merge_commit_id` | `Do`, `MergeTitleField`, `MergeMessageField`, `MergeCommitID`               |
| Merge responses            | `200`/`201`, otherwise a generic error                              | `200`, `404`, `405`, `409`, `413`, `423` listed                             |
| Mergeability detail        | `mergeable_state`: `clean`, `dirty`, `blocked`, `unknown`           | `mergeable` boolean only                                                    |
| Bot accounts               | `type: "Bot"` on a user                                             | `is_bot` on a user                                                          |
| Commit status states       | adds `running`                                                      | `pending`, `success`, `error`, `failure`, `warning`, `skipped`              |
| Pull request list          | every entry is an object                                            | an entry may be `null` when it failed to load (treated as a truncated list) |
| Remove a label             | `/labels/{id}`, numeric id                                          | `/labels/{identifier}`, name or id                                          |
| Resolve a thread           | answers `204`                                                       | answers `200` with the comment                                              |
| Merge queue                | routes listed                                                       | none                                                                        |
| Token restriction          | `public-only`                                                       | public only, or specific repositories                                       |
| Webhook payload reference  | field tables per event                                              | one push example                                                            |
| One-time password header   | `X-Gitea-OTP`                                                       | `X-Forgejo-OTP`                                                             |

The adapter sends the documented key for the configured flavor and otherwise uses only what both references share.

## Trust fields

Hail's trust decisions fail closed on these fields, so this section states where each comes from. Checked against both products' API references (the Swagger documents) on **2026-12-24**; nothing was run against a live instance.

| Field               | Source                                                                                                                | Verified in the references                                                                                                           | Assumed                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Actor.id`          | `id` of every `User` object (authors, reviewers, comment authors, status creators, timeline users, webhook `sender`)  | `User.id` ("the user's id") in both                                                                                                  | None. A user object without a positive id yields an actor without an id, which holds no role                                                                                                                                                                   |
| Comment edit state  | `created_at` and `updated_at` of a `Comment`                                                                          | Both fields. There is no edit flag and no editor field                                                                               | That `updated_at` equals `created_at` on a comment nobody edited. If it does not, the comment stops counting as a command, which is the safe direction                                                                                                         |
| `CheckRun.headSha`  | `sha` of the combined status for the same reference                                                                   | `CombinedStatus.sha`; a `CommitStatus` itself names no commit, and the route takes a "branch/tag/commit" reference                   | None. When the combined status carries no commit id the checks get no `headSha` and are never current; the commit that was asked about is never substituted                                                                                                    |
| `CheckRun.sourceId` | `user:<id>` from `CommitStatus.creator`                                                                               | The field, of type `User`                                                                                                            | That `creator` is the account that posted the status. For statuses written by the built-in CI it is expected to be the account that triggered the run, so it changes with the pusher: bind those checks by name                                                |
| Who applied a label | Newest timeline entry of type `label` for that label whose `body` is `1`, only while the label is on the pull request | The timeline route with `page`/`limit`, and the `TimelineComment` fields `id`, `type`, `body`, `label`, `user`, `created_at`         | **The values**: the references type `type` and `body` as plain strings and list no values. `label` and `1` (added; empty means removed) are how the products spell them. A different spelling yields no grant or an error, never a grant for the wrong account |
| Permission level    | `permission` of `RepoCollaboratorPermission`                                                                          | The route and the values `none`, `read`, `write`, `admin`, `owner` (enumerated in Gitea's reference; Forgejo's types it as a string) | Which callers may ask about another account (expected: a repository administrator). A refusal is an error and reads as unreadable                                                                                                                              |
| Team membership     | Team id from `GET /orgs/{org}/teams` by exact name, then `GET /teams/{id}/members/{username}`                         | Both routes                                                                                                                          | That the member route answers `404` for a non-member                                                                                                                                                                                                           |

Mapping to Hail's permission levels: `owner` and `admin` are `admin`, `write` is `write`, `read` is `read`, `none` is `none`. An unlisted value is an error.

**Addressed by login, confirmed by id.** The permission and team routes take a username. Each answer carries the user object, and the adapter refuses it unless its `id` equals the account id asked about, so a login that was renamed away or registered again by someone else never inherits a role. A team is resolved inside the organisation that owns the repository; a repository owned by a user has no teams and the read fails.

**Label consent.** The whole timeline is read (or the read fails with `truncated`), then the labels, so a label removed in between reads as absent. If the newest entry for the label is not an addition while the label is present, the read fails as `transient` and is repeated, not interpreted.

The permission lookup is exported as `createPermissionLookup` and is on the host object as `permissionLookup`.

### Text that the fixer may read

Hail passes a review comment to the fixer only when nobody but trusted accounts changed it ([rules](../authorization.md#whose-review-comments-the-fixer-reads)). On Gitea and Forgejo:

- **Who changed a comment:** cannot be told. A comment with a newer `updated_at` is withheld, even when its author changed it. In Gitea's source code (read on 2026-12-25), neither resolving a conversation nor a push moves that time. This was not checked for Forgejo.
- **The text of a review:** the API does not say whether it was changed. Hail never passes it to the fixer: when an external reviewer asks for changes there, Hail posts a notice and a person has to act.
- **Hidden comments:** the API has no such state.

### Webhook events: author id and edit version

Checked against the webhooks page of the Gitea documentation on **2026-12-24**.

- **`authorId`** is the `id` of the user object the login is taken from (`comment.user`, else `sender`).
- **`editVersion`** of a comment event is `comment.updated_at`, or `created_at` when there is no update time: the fields of the API's `Comment` object, which is what polling uses.
- **Verified:** the page lists the `issue_comment` and `pull_request_comment` events with a `comment` and a `sender` member. **Assumed:** that `comment` is the API's `Comment` object with `updated_at`, `created_at` and `user.id`. The page has field tables only, no example payload, so the inner field names are taken from the API reference, not from the webhook page.
- Review events carry `type` and `content` only: no time, so no version.
- **Bot accounts.** `isBotAccount` compares account ids once the bot's id is known (`whoami` for the bot teaches it); before that, and for an account without an id, it compares the login. `isSelf(login)` remains a login comparison because the contract defines it on a login.
  An event that lacks the field carries no version and is ingested without the once-only check, as before; a version that differs between the two paths costs one repeated job, never a lost one.

## Unsupported

- Merge queues, who last edited a body or a comment, CI log reading and re-runs, and commit-graph queries are not implemented; Hail uses its portable fallbacks.
- Issues beyond comments and labels (needed only by the planned issue-to-pull-request builder).
- The `rebase-merge` and `fast-forward-only` merge styles, and scheduled merges (`merge_when_checks_succeed`).
- Form-encoded and `GET` webhook deliveries.
- Team reviewers.

## Verification status

The adapter passes the shared `CodeHost` conformance suite (`test/forge/conformance.ts`) for both flavors, over an in-memory stand-in for an instance that speaks the documented wire format. That proves the adapter keeps the contract against the documentation as read; it proves nothing about a real instance.

| Area                                            | Checked against published docs (2026-12-24) | Checked against a live instance |
| ----------------------------------------------- | ------------------------------------------- | ------------------------------- |
| Endpoint paths, parameters and bodies           | yes, both products                          | no                              |
| Response field names                            | yes, both products                          | no                              |
| Webhook signature scheme and headers            | yes, both products                          | no                              |
| Webhook payload fields                          | Gitea yes; Forgejo only the push example    | no                              |
| Pagination headers                              | yes, both products                          | no                              |
| Trust fields: routes and field names            | yes, both products                          | no                              |
| Trust fields: timeline `type` and `body` values | not documented                              | no                              |
| `head_commit_id` behaviour on mismatch          | not documented                              | no                              |
| Review comment grouping into threads            | not documented                              | no                              |
| Display of HTML comments in bodies              | not documented                              | no                              |
| Branch names with `/` in a path                 | not documented                              | no                              |
| `refs/pull/{n}/head` as a fetchable ref         | not documented in the pages read            | no                              |
