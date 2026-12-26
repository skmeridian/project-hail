# Azure DevOps (Azure Repos)

Project Hail talks to Azure Repos pull requests through the adapter in `src/forge/azure-devops/`. Hail uses the Azure DevOps REST API over the shared HTTP transport and takes no vendor SDK.

**Status: experimental.** Verified against the vendor documentation on 2026-12-24. **Not verified against a live organization or server.** No request in this adapter has been sent to a real Azure DevOps instance; every test runs against invented fixtures through a stub transport. Treat the "unverified" notes below as open questions until someone runs the adapter against a live instance.

## Versions

| What                        | Pinned value    | Where                                  |
| --------------------------- | --------------- | -------------------------------------- |
| Git REST API                | `7.1`           | `src/forge/azure-devops/apiVersion.ts` |
| Policy evaluations REST API | `7.1-preview.1` | same file                              |

Every request carries an explicit `api-version`. The policy evaluations endpoint is documented only as a preview in the 7.1 line; the vendor's versioning page says a preview version can be deactivated after the released version ships, so a rejection of that version surfaces as an error (checks become unreadable, which fails closed) rather than a silent fallback.

Azure DevOps Server uses the same routes under `https://{server}/{collection}/{project}/_apis`. Set the forge `base_url` to the server root and use the collection as the first slug segment. This is unverified.

## Repository slugs

A slug is `organization/project/repository`. Project and repository names may contain characters a slug may not (spaces, `#`, `:`, `@`), so each segment is percent-encoded exactly as `encodeURIComponent` writes it: a project named `My Project` is written `octo-org/My%20Project/widgets`. Webhook events are normalised to the same spelling, so the slug in configuration must use it too. A segment that decodes to a path separator or a dot segment is refused.

Thread keys follow the shared rule: `octo-org/widgets-project/widgets#7` on the default forge and `octo-org/widgets-project/widgets#7@<forgeId>` elsewhere.

## Accounts and logins

Azure DevOps identities have an immutable id, a display name and a sign-in name (`uniqueName`, which the reference marks as deprecated but still returns). Hail never uses the display name as a login, because it is not unique and its owner can change it.

- `loginSource: unique-name` (default): the login is the sign-in name, falling back to the id when the service omits it.
- `loginSource: id`: the login is the identity id.

Whichever is chosen, every account also carries the identity id in lower case as its stable account id (`Actor.id`). Hail's role lists are written with that id, never with a sign-in name.

Write the trusted-author allowlist in the same form. An identity with neither field gets an empty login, which matches nothing. The service does not mark accounts as automation, so `Actor.isBot` is unset for everyone except the configured bot account.

The bot's own account (identity id, and optionally its sign-in name) is configuration. The documented REST reference has no "who am I" call that also works for a service principal, so the adapter does not look it up.

## Authentication

| Option                            | How it is presented                        | Notes                                                                                                                                                        |
| --------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Personal access token             | `Authorization: Basic base64(":" + token)` | Empty user name, as documented. On Azure DevOps Server, IIS basic authentication must stay disabled for tokens to work.                                      |
| Microsoft Entra service principal | `Authorization: Bearer <access token>`     | OAuth 2.0 client-credentials grant with a client secret: `POST {authority}/{tenant}/oauth2/v2.0/token`, scope `https://app.vssps.visualstudio.com/.default`. |

The service principal provider sends the token request through the injected transport, caches the token until five minutes before it expires, shares one request between concurrent callers, and never puts the secret, the token or the response body in an error. The authority and scope are configurable for sovereign clouds. The vendor recommends workload identity federation or a certificate over a client secret, and a managed identity on Azure-hosted workloads; none of those is implemented yet. The service principal must be added to the organization and given access to the project like any user.

### Minimum scopes (personal access token)

| Capability                                  | Scope                                  |
| ------------------------------------------- | -------------------------------------- |
| Read pull requests, threads, refs, statuses | `vso.code`                             |
| Read policy evaluations                     | `vso.code`                             |
| Comment, reply, change thread status        | `vso.code_write` or `vso.threads_full` |
| Vote, labels, update or complete            | `vso.code_write`                       |
| Post a pull request status                  | `vso.code_status`                      |

A service principal has no scopes; its permissions are its group memberships and repository permissions (Contribute to pull requests, and Contribute for pushes).

### Git over HTTPS

`Identity.gitCredentials` returns the token as the password with the user name `hail`. A personal access token used this way is documented. Using an Entra access token as a git password is unverified.

## Webhooks (service hooks)

Azure DevOps does **not** sign service hook deliveries. The current documentation for the Web Hooks consumer offers exactly these ways to protect an endpoint:

1. **Basic authentication credentials** on the subscription. HTTPS is required for them.
2. **HTTP headers** on the subscription, as `name:value` lines. A header can carry a shared secret. The documentation warns that these values are visible to anyone who can view the subscription.
3. An HTTPS endpoint (plain HTTP "has the potential to send private data, including authentication headers, unencrypted").

Hail supports 1 and 2, separately or together (when both are configured, both must match). There is no HMAC over the body, so authenticity rests on the credential and on TLS; anyone who can read the subscription can forge an event. That is acceptable only because a Hail event is a hint: handlers re-read every fact from the API before acting, and consent is re-checked before every side effect.

Verification (`verifyAdoWebhook`) hashes the presented and expected values with SHA-256 and compares the digests with `crypto.timingSafeEqual`, so neither the position of a mismatch nor the length of the secret leaks. It evaluates every configured mechanism even after one fails, never throws, and never parses the body. Hail refuses to start with no mechanism configured or with a secret shorter than 16 characters.

### Setting up subscriptions

In **Project settings > Service hooks**, create one Web Hooks subscription per event, with **Resource details to send** set to **All**:

| Service hook event           | Event id                                    | Hail job kind                                     |
| ---------------------------- | ------------------------------------------- | ------------------------------------------------- |
| Pull request created         | `git.pullrequest.created`                   | `pr.opened`                                       |
| Pull request updated         | `git.pullrequest.updated`                   | `pr.synchronize`, `pr.closed`, or by hint (below) |
| Pull request merge attempted | `git.pullrequest.merged`                    | `pr.closed` when completed; otherwise ignored     |
| Pull request commented on    | `ms.vss-code.git-pullrequest-comment-event` | `comment`                                         |
| Code pushed                  | `git.push`                                  | `push` (first branch ref in the push)             |
| Build completed              | `build.complete`                            | `workflow_run`                                    |

The "pull request updated" payload does not say what changed. Its subscription filter does (`PushNotification`, `ReviewersUpdateNotification`, `StatusUpdateNotification`, `ReviewerVoteNotification`), and a subscription can add a fixed header. Optionally create one subscription per filter value and add the header `x-hail-notification-type` with `push`, `reviewers`, `status` or `vote`; Hail then emits `pr.synchronize`, `pr.edited`, `pr.edited` or `review`. Without the header every update of an open pull request is `pr.synchronize`, which is safe because the handler re-reads the pull request. A payload whose status is `completed` or `abandoned` is always `pr.closed`, whatever the header says.

Dedupe keys follow the shared rule: state-shaped events carry no discriminator (`<threadKey>:pr.synchronize`), discrete ones carry an id (`<threadKey>:comment:<threadId>-<commentId>`, `<threadKey>:review:<eventId>`, `<repoKey>:push:<ref>`, `<key>:workflow_run:<buildId>`). The delivery id is the event's `id`, prefixed with the forge id on a non-default forge.

The organization is read from the event's `resourceContainers` base URL, or pinned in configuration.

Not available as service hooks: label changes and thread status changes. The polling ingest covers them.

Unverified: that the event `id` is stable across redeliveries; that a pull request validation build reports `sourceBranch` as `refs/pull/{n}/merge` (used to tie a build to its pull request; any other build is a repository-level event).

## Reads: endpoint per capability

Paths are relative to `https://dev.azure.com/{organization}/{project}/_apis` (or the server equivalent).

| Capability                    | Method and path                                                                                  | Notes                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Pull request                  | `GET git/repositories/{repo}/pullrequests/{id}`                                                  |                                                                                                                            |
| Pull request list             | `GET git/repositories/{repo}/pullrequests?searchCriteria.*&$top&$skip`                           | Paged; `truncated` after the page limit. The list cuts descriptions at 400 characters, so such an entry is re-read singly. |
| Labels                        | `GET .../pullRequests/{id}/labels`                                                               | Read whenever the pull request response carries no labels. Inactive label definitions are left out.                        |
| Changed files                 | `GET .../pullRequests/{id}/iterations`, then `.../iterations/{n}/changes?$top&$skip`             | Newest iteration against the merge base; pages by `nextSkip`. No patch text, no line counts.                               |
| Threads, comments, vote times | `GET .../pullRequests/{id}/threads`                                                              | No paging parameters are documented. A response that carries a continuation token header is `truncated`.                   |
| One comment                   | `GET .../pullRequests/{id}/threads/{threadId}/comments/{commentId}`                              |                                                                                                                            |
| Commit statuses               | `GET git/repositories/{repo}/commits/{sha}/statuses?top&skip`                                    |                                                                                                                            |
| Pull request statuses         | `GET .../pullRequests/{id}/statuses`                                                             | A status pinned to an older iteration is dropped.                                                                          |
| Policy evaluations            | `GET policy/evaluations?artifactId=vstfs:///CodeReview/CodeReviewId/{projectId}/{id}&$top&$skip` | Preview API version. Build validation, required reviewers, comment resolution and status policies all appear here.         |
| Repository, default branch    | `GET git/repositories/{repo}`                                                                    |                                                                                                                            |
| Immutable repository id       | `GET git/repositories/{repo}`                                                                    | `id`, a GUID, in lower case. The instance owns the repository under it.                                                    |
| Branch head                   | `GET git/repositories/{repo}/refs?filter=heads/{branch}&$top=1000`                               | The filter is a prefix match; the exact name is picked from the answer. A full page without the name is `truncated`.       |

### What maps cleanly

- **State:** `active` is open, `completed` is merged, `abandoned` (and anything unknown) is closed.
- **Drafts:** the native `isDraft` flag.
- **Labels:** pull request labels (tags).
- **Head commit:** `lastMergeSourceCommit`, the source commit of the service's last merge attempt, which is also the commit the completion guard compares. When it is absent the source branch is read.
- **Mergeability:** `mergeStatus` `succeeded` is no conflicts, `conflicts` is conflicting, `rejectedByPolicy` is no conflicts but blocked; `queued`, `notSet` and `failure` are `unknown`.
- **Review threads:** every live thread that is attached to a file, has a status and holds a comment written by an account. `fixed`, `wontFix`, `closed` and `byDesign` are resolved; `active`, `pending` and anything else are unresolved. A thread without a file is a conversation comment, not a review thread; an organization that wants those resolved too enables the comment-resolution branch policy, which Hail then sees as a policy check.
- **Checks:** commit status and pull request status states (`succeeded`, `failed`, `error`, `pending`, `notSet`, `notApplicable`) and policy evaluation statuses (`approved`, `rejected`, `running`, `queued`, `notApplicable`, `broken`). Only `succeeded` and `approved` are success; `broken` and anything undocumented are `unknown`. Blocking policies have source `policy`, optional ones `policy-optional`.

### What is emulated

- **Conversation comments.** There is no separate conversation list. Comments of threads without a file are the conversation; a comment id is `<threadId>-<commentId>`.
- **Approvals.** Reviewer votes: `10` and `5` approve, `-5` and `-10` request changes, `0` is no position. Groups and declined reviewers are left out. **A vote does not name a commit**, so the capability is `approvals: unbound` and no approval record carries one. Vote times are read from the system threads the service writes for votes (the property names appear only in a documented sample); when one is missing, the pull request's creation time is used.
- **Reviews.** One synthetic review per vote, with no body.
- **Checks at a commit.** Policy evaluations and pull request statuses belong to a pull request, not a commit. `atCommit` adds them for every open pull request whose head is that commit. `AdoCheckReads.forPullRequest` (an addition to the contract) reads them for one pull request directly.
- **`updatedAt` and `updatedSince`.** The service records no "last updated" time. `updatedAt` is the close time, else the creation time. With `updatedSince`, open pull requests are all returned (a superset) and closed ones are filtered by close time. Polling compares the head, labels and text of every open pull request itself, and reads the comments and reviews of an opted-in one again every hour, so without webhooks a new comment is noticed within about an hour.
- **Pull request URL.** Built as `{instance}/{organization}/{project}/_git/{repository}/pullrequest/{id}`.

### What is unsupported

- **Unified diff.** No documented endpoint serves a pull request as diff text. `diff` throws `unsupported`; the host computes diffs with local git.
- **Line counts.** `additions` and `deletions` are null.
- **Edit history.** Who last edited a description or a comment is not exposed.
- **Label provenance.** The service does not say who applied a label, so `label` consent cannot be used here; see "Trust fields".
- **Permission lookup.** Not implemented; see "Trust fields".
- **Issues.** Azure Repos has none; work items are not addressed.
- **Merge queue and server-side branch update.** Not offered by the service's documented API.

## Writes: endpoint per capability

Every write reads the current state first and writes only the difference, so a repeated job is harmless.

| Capability                 | Method and path                                          | Body                                                                                                           |
| -------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Complete (merge)           | `PATCH git/repositories/{repo}/pullrequests/{id}`        | `status: completed`, `lastMergeSourceCommit.commitId`, `completionOptions.mergeStrategy`, `deleteSourceBranch` |
| Arm auto-complete          | `PATCH .../pullrequests/{id}`                            | `autoCompleteSetBy.id` (the bot), `completionOptions`                                                          |
| Disarm auto-complete       | `PATCH .../pullrequests/{id}`                            | `autoCompleteSetBy.id` set to the all-zero id                                                                  |
| Update title, body, target | `PATCH .../pullrequests/{id}`                            | `title`, `description`, `targetRefName`                                                                        |
| Draft flag                 | `PATCH .../pullrequests/{id}`                            | `isDraft`                                                                                                      |
| Create                     | `POST git/repositories/{repo}/pullrequests`              | `sourceRefName`, `targetRefName`, `title`, `description`, `isDraft`                                            |
| Comment                    | `POST .../pullRequests/{id}/threads`                     | one comment, thread `status: closed`                                                                           |
| Reply                      | `POST .../pullRequests/{id}/threads/{threadId}/comments` | `content`, `parentCommentId`                                                                                   |
| Resolve or reopen a thread | `PATCH .../pullRequests/{id}/threads/{threadId}`         | `status: fixed` or `status: active`                                                                            |
| Approve (vote)             | `PUT .../pullRequests/{id}/reviewers/{botId}`            | `vote: 10`, `id`                                                                                               |
| Request a reviewer         | `PUT .../pullRequests/{id}/reviewers/{reviewerId}`       | `vote: 0`, `id`                                                                                                |
| Add a label                | `POST .../pullRequests/{id}/labels`                      | `name`                                                                                                         |
| Remove a label             | `DELETE .../pullRequests/{id}/labels/{name}`             |                                                                                                                |
| Delete a branch            | `POST git/repositories/{repo}/refs`                      | `[{ name, oldObjectId: <the expected commit>, newObjectId: 000…0 }]`                                           |
| Publish a status           | `POST .../pullRequests/{id}/statuses`                    | `state`, `description`, `context { name, genre }`, `iterationId`                                               |

### Completing a pull request

Completion is the most guarded write, and the service performs it asynchronously, so the adapter never trusts the answer to the request alone:

1. Read the pull request. If it is already completed at the expected head, return (idempotent). If it is not open, refuse with `not_mergeable`. If its `lastMergeSourceCommit` is not the expected head, or is not reported, refuse with `head_moved`. Nothing is written.
2. Send the completion, naming `lastMergeSourceCommit` so the service can compare it as well.
3. If the service refuses (400 or 409), read the pull request again: a moved head is `head_moved`, a completion that happened anyway is success, anything else is `not_mergeable`.
4. Otherwise read back, a bounded number of times, until the pull request is completed (success, with `lastMergeCommit` as the merge commit), reports `conflicts` (`conflict`), `rejectedByPolicy` or `failure` (`not_mergeable`), or is still queued (`transient`; the retried job starts again at step 1 and never re-sends blindly). An error of that read never counts as the answer to the merge: the outcome stays unknown, and the merge step reads the pull request again.

The capability is declared `mergeHeadGuard: emulated`. The 7.1 reference defines `lastMergeSourceCommit` and the completion status but shows no completion example and does not state what the service answers to a stale commit, so Hail does not rely on the service refusing; the pre-read and the read-back are what enforce the guard. This is the first thing to verify against a live instance.

Merge methods map to `mergeStrategy`: `squash` to `squash`, `merge` to `noFastForward`, `rebase` to `rebase`. The service's fourth strategy, `rebaseMerge`, has no counterpart. Note that `rebase` rewrites the source branch on the service side.

### Auto-complete as the auto-merge mode

`extras.armAutoComplete` sets `autoCompleteSetBy` to the bot's identity with the chosen completion options; the service then completes the pull request itself once every blocking policy passes. The request shape matches the documented example. The service does not guard this call with a commit, so the adapter checks the head immediately before; a push after arming is the service's and the branch policies' business (for example "reset votes on new changes"). `extras.disarmAutoComplete` clears it; clearing with the all-zero identity id is unverified.

### Notes on the other writes

- **Comments are posted as closed threads.** A general comment is a resolvable thread, so a notice left `active` would hold up an organization's comment-resolution policy on the very pull request it reports on.
- **Thread status.** Resolving writes `fixed`, reopening writes `active`. A thread already resolved (including a human's `wontFix` or `byDesign`) is left alone. The answer is checked for the new status.
- **Approving** casts the bot's vote and, when a body is given, posts it as a comment afterwards (a vote carries no text). With an expected head the adapter re-reads the head first and refuses with `head_moved`; the service does not bind the vote. An existing positive vote by the bot makes the call a no-op.
- **Requesting reviewers** takes identity ids; the adapter cannot turn a sign-in name into an id. A reviewer already on the pull request is skipped, because adding one again would reset their vote.
- **Labels** are created by the service on first use, so `ensure` has nothing to do and answers `exists`.
- **Branch deletion** updates the ref from the expected commit to the zero id, so a branch that moved is not deleted. A branch that is already gone is not an error.
- **Publishing a status** (`extras.publishStatus`) ties the status to the newest iteration, and only if that iteration's source commit is the expected head. A later push leaves the status behind as stale instead of letting it vouch for a commit it never saw. A branch policy of type "status" could then require it. Nothing calls this yet: `checks.publish` works on GitHub only.
- **Draft flag and retargeting.** The reference lists the updatable properties and says others may be silently ignored; `isDraft` is not on the list. The adapter checks the answer and reports `unsupported` when the flag or the target did not change.
- **Enum values in requests.** The adapter sends enum names (`closed`, `text`, `fixed`) as the reference defines them. The reference's own request samples send numbers. Unverified that names are accepted in requests.

## Trust fields

Hail's trust decisions fail closed on these fields, so this section states where each comes from. Checked against the REST reference (7.1) on **2026-12-24**; nothing was run against a live organization.

| Field                                   | Source                                                                                                                                              | Verified in the reference                                                                                                                   | Assumed or unavailable                                                                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Actor.id`                              | `IdentityRef.id` in lower case, whichever field `loginSource` uses for the login                                                                    | `id` is a string field of `IdentityRef`; the examples show a GUID                                                                           | The reference gives `id` no description. That it is immutable and never reused is the service's general identity model, not a sentence on these pages                                                                                                  |
| Comment edit state                      | `edited` is set from `lastContentUpdatedDate` ("the date the comment's content was last updated") compared with `publishedDate` ("first published") | Both fields and their descriptions; `lastUpdatedDate` is a separate field. No field names an editor                                         | That the two are equal on a comment whose content was never changed. When either is missing, `edited` is left out and the state falls to the timestamp rule, then to unknown. An edited comment is never a command, because the editor cannot be named |
| `CheckRun.headSha`, commit status       | The commit id the status list was requested for                                                                                                     | The route parameter is "ID of the Git commit", and a `GitStatus` has no field naming its commit                                             | None; the adapter refuses anything but a full 40-digit commit id before asking                                                                                                                                                                         |
| `CheckRun.headSha`, pull request status | `sourceRefCommit` of the iteration the status names ("the source Git commit of this iteration")                                                     | `GitPullRequestStatus.iterationId` and `GitPullRequestIteration.sourceRefCommit`                                                            | None. A status that names **no** iteration is about the pull request as a whole and gets no `headSha`, so it is never a current result for a head                                                                                                      |
| `CheckRun.headSha`, policy evaluation   | **Not set**                                                                                                                                         | A `PolicyEvaluationRecord` has `artifactId` (the pull request), `status`, two dates, `configuration` and an "internal" `context`: no commit | Unavailable. A build policy can be configured to stay satisfied after a push, so stamping the current head would be a guess. See the limitation below                                                                                                  |
| `CheckRun.sourceId`                     | Statuses: `user:<createdBy.id>`. Policies: `policy:<configuration.id>`                                                                              | `createdBy` is "identity that created the status"; `PolicyConfiguration.id` is "the policy configuration ID"                                | That a build service posts under one stable identity. A status without `createdBy` has no `sourceId`                                                                                                                                                   |
| Who applied a label                     | **Not available**                                                                                                                                   | The label list returns `id`, `name`, `active`, `url` and nothing else                                                                       | Unavailable. The adapter has no `labelAppliedBy`, so startup refuses `label` consent on this forge; use `reviewer` or `command`                                                                                                                        |
| Permission level, group membership      | **Not implemented**                                                                                                                                 | —                                                                                                                                           | See below                                                                                                                                                                                                                                              |

**Limitation: branch policies are never a current check.** Build validation and the other branch policies are reported as checks with a producer but without a commit, so Hail does not count them as results for a head, whatever their state. The service still enforces its own policies when the pull request is completed, and its verdict reaches Hail through mergeability (`rejectedByPolicy`). An installation that wants Hail's gate itself to require a build must have the build post a pull request status **with an iteration id**, or a commit status. Whether to treat a policy evaluation as bound to the head under stated conditions is an open design decision, deliberately not taken here.

**Commit statuses are read whole**, without `latestOnly`: the service picks "latest" per name and genre alone, so with it a status posted under a known name by another account would replace the real one before Hail saw either. The adapter keeps the newest per producer and name.

**No permission lookup.** Azure DevOps has no "permission level of account X on repository Y" read. Access is a set of permission bits in access control lists per security namespace, keyed by identity descriptors, with inheritance through groups; answering for another account means translating its id to a descriptor through the identity service (a different host) and evaluating the lists. That is not implemented and nothing stands in for it: the adapter exports no lookup, so the forge-permission and team sources are unreadable on this forge and grant nothing. Roles come from the explicit account id lists only.

### Text that the fixer may read

Hail passes a review comment to the fixer only when nobody but trusted accounts changed it ([rules](../authorization.md#whose-review-comments-the-fixer-reads)). On Azure DevOps:

- **Who changed a comment:** cannot be told. A changed comment is withheld, even when its author changed it.
- **Whether the text was changed:** `lastContentUpdatedDate` is about the text alone, so a change of the thread's status does not matter.
- **Hidden comments:** the API has no such state.
- **Who resolved a thread:** is not told. A trusted person's comment after Hail's answer is therefore the decision itself, and Hail does not open the thread again ([rules](../reviewers.md#a-comment-after-hails-answer)).

### Service-hook events: author id and edit version

Checked against the service hook events page on **2026-12-24**.

- **`authorId`** is the `id` of the identity the login is taken from (`comment.author`, `createdBy`, `pushedBy`), in lower case. Verified: `resource.comment.author.id` is in the "pull request commented on" sample.
- **`editVersion`** of a comment event is `resource.comment.lastUpdatedDate`, or `publishedDate` when there is none: the fields the thread API reports, which is what polling uses. Verified: both are in the sample, next to `lastContentUpdatedDate`.
- Vote and reviewer changes arrive as pull request updates, not as review events, so they have no version.
- **Bot accounts.** `isBotAccount` compares account ids: an account that carries an id is the bot exactly when the id is the configured bot's. Only an account without an id is compared by login.
  An event that lacks the field carries no version and is ingested without the once-only check, as before; a version that differs between the two paths costs one repeated job, never a lost one.

## Capability declaration

| Capability        | Value                          | Why                                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`          | `true`                         | Pull request labels                                                                                                                                                                                                                                                                                 |
| `hiddenMarkers`   | `false`                        | Not documented that HTML comments survive in comment text; state lives in the database                                                                                                                                                                                                              |
| `threadResolve`   | `true`                         | Thread status                                                                                                                                                                                                                                                                                       |
| `drafts`          | `native`                       | `isDraft`                                                                                                                                                                                                                                                                                           |
| `mergeHeadGuard`  | `emulated`                     | See "Completing a pull request"                                                                                                                                                                                                                                                                     |
| `mergeQueue`      | `false`                        |                                                                                                                                                                                                                                                                                                     |
| `checks`          | `true`                         | Statuses and policy evaluations                                                                                                                                                                                                                                                                     |
| `requiredChecks`  | `false`                        | Policies are read as evaluations of a pull request. The reference gives no fixed shape for the settings of a status policy, so no list of names is derived from it.                                                                                                                                 |
| `approvals`       | `unbound`                      | Votes do not name a commit                                                                                                                                                                                                                                                                          |
| `webhookAuth`     | `basic-auth` or `token-header` | As configured                                                                                                                                                                                                                                                                                       |
| `editHistory`     | `false`                        | Neither who last edited a description nor who applied a label is exposed; see "Trust fields" Who changed a comment is not told either, so a reply in a review thread that somebody else changed cannot be recognised and still [answers the thread](../reviewers.md#a-reply-that-somebody-changed). |
| `reviewerRequest` | `true`                         | By identity id                                                                                                                                                                                                                                                                                      |
| `branchSync`      | `false`                        | The host merges the base locally and pushes                                                                                                                                                                                                                                                         |

## Conformance

The shared `CodeHost` conformance suite runs against the adapter over a stub transport (`test/forge/azure-devops/conformance.test.ts`), including its trust-field assertions: an account id on every account, a known edit state on every comment, and the commit and producer of every check result. The suite is told what differs on this forge: the repository slug has three segments, there is no server-side diff (the suite then requires `unsupported`), and nothing says who applied a label (the suite then requires `labelAppliedBy` to be absent).

## Errors and rate limits

`hostErrorFromResponse` maps 401 and 403 to `forbidden`, 404 to `not_found`, 409 and 412 to `conflict`, other 4xx to `validation`, 5xx to `transient`, and 429 to `RateLimited`. The reset time is the later of `Retry-After` (seconds) and `X-RateLimit-Reset` (Unix epoch seconds); with neither, one minute. A success response without the expected JSON (the service can answer an unauthenticated call with a sign-in page) is `validation`, not an empty result.

Azure DevOps usually delays rather than blocks: a throttled request still succeeds and carries `Retry-After` and `X-RateLimit-*` headers. The adapter records the most recent budget from those headers and reports it through `Identity.rateBudget`. The unit is the service's abstract throughput unit, not a request count.

## Sources

Read on 2026-12-24, all under `learn.microsoft.com`:

- `azure/devops/service-hooks/services/webhooks`, `service-hooks/consumers`, `service-hooks/events`
- `azure/devops/integrate/concepts/rate-limits`, `integrate/concepts/rest-api-versioning`
- `azure/devops/integrate/get-started/authentication/service-principal-managed-identity`
- `azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate`
- `entra/identity-platform/v2-oauth2-client-creds-grant-flow`
- `rest/api/azure/devops/git` (7.1): pull requests, pull request threads, thread comments, reviewers, labels, statuses, iterations, iteration changes, commit statuses, refs, repositories
- `rest/api/azure/devops/policy/evaluations/list` (7.1-preview.1)
