# GitLab

Project Hail (HAIL: Human AI Loop) can drive merge requests on gitlab.com and on self-managed GitLab instances. This page states what the GitLab adapter does, which API calls it makes, and how far it has been checked.

> **Status: experimental.** Every endpoint, field, header and status code below was checked against GitLab's published documentation on **2026-12-24**. The adapter is tested with invented fixtures through a stub transport. It has **not been verified against a live GitLab instance.** Treat it as unproven until someone runs it against one.

## Vocabulary

| Hail                 | GitLab                                                               |
| -------------------- | -------------------------------------------------------------------- |
| forge instance       | gitlab.com, or a self-managed instance set with `base_url`           |
| repository slug      | the project path with its namespace, for example `group/sub/project` |
| pull request         | merge request; the number is the merge request's `iid`               |
| review thread        | resolvable discussion                                                |
| conversation comment | note in a discussion that is not resolvable                          |
| check                | commit status: a CI job or an external status                        |
| merge queue          | merge train                                                          |

A slug may have any number of segments. It is validated (letters, digits, `_`, `-`, `.`; no `.` or `..` segment) and URL-encoded before it is placed in a request path, as the REST documentation requires for namespaced paths.

## Configuration

The configuration file format is not final. The adapter takes these settings:

| Setting               | Meaning                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `base_url`            | Instance URL, including a relative URL root if the instance has one. Default `https://gitlab.com`. |
| webhook secret token  | Compared with the `X-Gitlab-Token` header.                                                         |
| webhook signing token | Used to check the `webhook-signature` header.                                                      |
| signature tolerance   | Allowed distance between a signed request's timestamp and now. Default 300 seconds.                |
| bot username          | Optional. Otherwise learned from `GET /user`.                                                      |
| merge trains          | Off by default. Turn on to use merge trains as the merge queue.                                    |
| page limit            | Pages of 100 read for one list before it counts as truncated. Default 50.                          |

`base_url` must use `https`. Plain `http` is accepted only for a loopback host. A URL with embedded credentials, a query or a fragment is refused.

## Authentication

The adapter sends the token as `Authorization: Bearer <token>`, which GitLab accepts for personal, project and group access tokens and for OAuth access tokens.

| Token                                      | Notes                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Project access token                       | Recommended. Creates a bot user named `project_{id}_bot_{random}`. On gitlab.com it needs a paid tier; self-managed has it in any tier. |
| Group access token                         | Same idea for every project in a group.                                                                                                 |
| Personal access token of a service account | Works everywhere, including the gitlab.com free tier.                                                                                   |
| OAuth access token                         | Accepted, but Hail does not refresh it. Not recommended.                                                                                |

**Scopes.** `api` is needed: Hail writes notes, labels, approvals and merges. `read_api` is enough only for a read-only trial. `write_repository` is needed for `git push` over HTTPS when the fixer's commits are pushed. The scope list was not re-read from the token scopes page on the verification date; confirm it when you create the token.

**Role.** The account needs at least the Developer role, and whatever role the target branch's protection requires for merging and pushing.

**Git over HTTPS.** The host hands `git` the user name `oauth2` and the token as the password, through the child's environment and never in a URL. GitLab documents "any non-blank value" as the user name for project access tokens.

Tokens are read at the moment of use, are never logged or placed in error messages, and are never given to an agent process.

## Webhooks

In the project (or group) go to **Settings > Webhooks** and add a webhook pointing at Hail's ingest URL with these triggers: **Merge request events**, **Comments**, **Pipeline events**, **Push events**.

Two authentication mechanisms are supported, and every one you configure in Hail must pass:

| Mechanism     | How GitLab sends it                                                                         | How Hail checks it                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secret token  | Plain text in `X-Gitlab-Token`                                                              | Constant-time comparison with the configured secret                                                                                                           |
| Signing token | `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>` (GitLab 19.0 and later) | HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<raw body>`, keyed with the base64-decoded token after its `whsec_` prefix; timestamp within the tolerance |

Prefer the signing token where the instance supports it: it covers the body and limits replay. The secret token only proves that the sender knows a shared string, so use it only over HTTPS. With neither configured, Hail accepts no GitLab webhook. Verification runs over the raw bytes before the body is parsed.

To move from the secret token to the signing token without losing deliveries: add the signing token to the webhook in GitLab first (Hail ignores the extra headers), then add it to Hail's configuration, then remove the secret token from both.

**Delivery id.** `webhook-id` or `Idempotency-Key` when the instance sends one (both stay the same when GitLab resends a request), otherwise a SHA-256 digest of the body. On a forge that is not the installation's default, the id is prefixed with the forge id.

GitLab disables a webhook temporarily after four consecutive failures and permanently after forty. Hail's ingest answers quickly and does its work from the queue.

### Event mapping

| GitLab event (`X-Gitlab-Event`) | Condition                              | Hail job kind        | Dedupe key                                          |
| ------------------------------- | -------------------------------------- | -------------------- | --------------------------------------------------- |
| Merge Request Hook              | `action: open`                         | `pr.opened`          | `<thread>:pr.opened`                                |
|                                 | `action: reopen`                       | `pr.reopened`        | `<thread>:pr.reopened`                              |
|                                 | `action: close`                        | `pr.closed`          | `<thread>:pr.closed`                                |
|                                 | `action: merge`                        | `pr.closed` (merged) | `<thread>:pr.closed`                                |
|                                 | `action: update` with `oldrev`         | `pr.synchronize`     | `<thread>:pr.synchronize`                           |
|                                 | `action: update`, a label was added    | `pr.labeled`         | `<thread>:pr.labeled`                               |
|                                 | `action: update`, a label was removed  | `pr.unlabeled`       | `<thread>:pr.unlabeled`                             |
|                                 | any other `update`                     | `pr.edited`          | `<thread>:pr.edited`                                |
|                                 | `action: approval` / `unapproval`      | `review`             | `<thread>:review:<action>.<user>.<head commit>`     |
|                                 | `action: approved` / `unapproved`      | ignored              |                                                     |
| Note Hook                       | on a merge request, not a system note  | `comment`            | `<thread>:comment:<note id>`                        |
| Pipeline Hook                   |                                        | `workflow_run`       | `<thread or repository>:workflow_run:<pipeline id>` |
| Push Hook                       |                                        | `push`               | `<repository>:push:<ref>`                           |
| anything else                   | Job Hook, Tag Push Hook, Issue Hook, … | ignored              |                                                     |

`<thread>` is `<slug>#<iid>` on the default forge and `<slug>#<iid>@<forgeId>` on any other. The payload Hail keeps is a hint only; handlers re-read every fact from the API before acting.

Notes on the mapping:

- One `update` event can add and remove several labels. Hail records one of them as the hint and re-reads the labels.
- A draft being marked ready arrives as an `update` and becomes `pr.edited`.
- Notes on issues, commits and snippets are ignored. Issue numbers and merge request numbers are separate sequences on GitLab, so an issue note cannot share a merge request's thread key.
- Job Hooks are ignored because the Pipeline Hook already reports each pipeline status change.

## What each capability uses

All paths are under `<base_url>/api/v4`. `:id` is the URL-encoded project path and `:iid` the merge request number.

### Reads

| Capability               | Request                                                                         | Notes                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Get a merge request      | `GET /projects/:id/merge_requests/:iid`                                         | `sha` is the head. A merge request with no head commit is an error. `locked` reads as open. Fork: `source_project_id` differs from `target_project_id`. |
| List merge requests      | `GET /projects/:id/merge_requests`                                              | `state`, `source_branch`, `target_branch`, `labels`, `updated_after`, `order_by=updated_at`, `sort=desc`                                                |
| Mergeability             | the same, with `include_diverged_commits_count=true`                            | From `has_conflicts`, `detailed_merge_status`, `diverged_commits_count`. While GitLab is still checking, conflicts are `unknown`.                       |
| Size                     | `changes_count` of the merge request                                            | Additions and deletions are not reported. A capped count such as `1000+` is a `truncated` error.                                                        |
| Changed files            | `GET …/merge_requests/:iid/diffs`                                               | Compared with `changes_count`; fewer diffs than files is `truncated`. A diff marked `too_large` or `collapsed` has no patch text.                       |
| Diff                     | `GET …/merge_requests/:iid/raw_diffs`                                           | Subject to GitLab's diff limits.                                                                                                                        |
| Comments (merge request) | `GET …/merge_requests/:iid/discussions`                                         | Notes of non-resolvable discussions, without system notes. There is no server-side "since" filter; it is applied after the read.                        |
| Comments (issue)         | `GET /projects/:id/issues/:iid/notes?sort=asc&order_by=created_at`              |                                                                                                                                                         |
| One comment              | `GET …/merge_requests/:iid/notes/:note_id`                                      | GitLab addresses a note through its merge request or issue, so the target is required.                                                                  |
| Review threads           | `GET …/merge_requests/:iid/discussions`                                         | Discussions whose first note is `resolvable`. Resolved only when every resolvable note is resolved. Path and line come from `position`.                 |
| Approvals                | `GET …/merge_requests/:iid/approvals` and `GET …/merge_requests/:iid/reviewers` | See [Approvals](#approvals).                                                                                                                            |
| Checks at a commit       | `GET /projects/:id/repository/commits/:sha/statuses`                            | Latest status per name. See [Checks](#checks).                                                                                                          |
| Default branch           | `GET /projects/:id`                                                             | `default_branch`                                                                                                                                        |
| Immutable repository id  | `GET /projects/:id`                                                             | `id`, which a rename or a transfer keeps. The instance owns the repository under it.                                                                    |
| Branch head              | `GET /projects/:id/repository/branches/:branch`                                 | `commit.id`; a 404 reads as "no such branch".                                                                                                           |
| Who am I                 | `GET /user`                                                                     | `username`, `bot`                                                                                                                                       |
| Request budget           | `RateLimit-*` response headers                                                  | See [Rate limits](#rate-limits).                                                                                                                        |

A merge request's head can be fetched with the refspec `refs/merge-requests/<iid>/head`. GitLab removes that ref 14 days after the merge request is closed or merged.

### Writes

Every write is made by the host. Agents never receive a GitLab credential.

| Capability            | Request                                                                               | Notes                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merge                 | `PUT …/merge_requests/:iid/merge` with `sha`, `squash`, `should_remove_source_branch` | `sha` is always sent. See [Merging](#merging).                                                                                                                        |
| Create merge request  | `POST /projects/:id/merge_requests`                                                   | `source_branch`, `target_branch`, `title`, `description`. A draft is created with a `Draft:` title prefix.                                                            |
| Update merge request  | `PUT …/merge_requests/:iid`                                                           | `title`, `description`, `target_branch`                                                                                                                               |
| Draft / ready         | `GET` then `PUT …/merge_requests/:iid` with `title`                                   | Draft state is carried by the title prefix (`Draft:`, `[Draft]`, `(Draft)`). Written only when the state differs.                                                     |
| Post a comment        | `POST …/merge_requests/:iid/notes` (or `…/issues/:iid/notes`)                         | `body`                                                                                                                                                                |
| Add / remove labels   | `PUT …/merge_requests/:iid` with `add_labels` / `remove_labels`                       | Other labels are left alone. Both are idempotent.                                                                                                                     |
| Ensure a label exists | `GET /projects/:id/labels/:name`, then `POST /projects/:id/labels`                    | `color` is sent with a leading `#`. A 409 on create reads as "exists" (the status for a duplicate is not in the documentation).                                       |
| Approve               | `GET …/approvals`, then `POST …/merge_requests/:iid/approve` with `sha`               | Skipped when `user_has_approved` is already true. A 409 means the head moved. A non-empty body is posted as a note afterwards.                                        |
| Request a review      | `GET /users?username=…`, then `PUT …/merge_requests/:iid` with `reviewer_ids`         | New reviewers are added to the current ones. More than one reviewer needs a paid tier.                                                                                |
| Reply in a thread     | `POST …/merge_requests/:iid/discussions/:discussion_id/notes`                         | `body`                                                                                                                                                                |
| Resolve a thread      | `PUT …/merge_requests/:iid/discussions/:discussion_id` with `resolved`                | Needs the Developer role or authorship of the change.                                                                                                                 |
| Delete a branch       | `DELETE /projects/:id/repository/branches/:branch`                                    | The tip is read right before; at another commit nothing is deleted. A branch that is already gone is success. GitLab refuses to delete a protected or default branch. |

### Optional services

| Service                   | Requests                                                                                                                                                                                 | Notes                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Merge trains              | `GET /projects/:id` (`merge_trains_enabled`), `GET` and `POST /projects/:id/merge_trains/merge_requests/:iid`, `POST …/merge_requests/:iid/cancel_auto_merge`                            | See [Merge trains](#merge-trains).                                    |
| CI pipelines              | `GET /projects/:id/pipelines`, `GET /projects/:id/pipelines/:pipeline_id/jobs?scope[]=failed`, `GET /projects/:id/jobs/:job_id/trace`, `POST /projects/:id/pipelines/:pipeline_id/retry` | Failed-job logs are cut to a size limit, keeping the end.             |
| Server-side branch update | none                                                                                                                                                                                     | GitLab only offers a rebase. Hail merges the base locally and pushes. |
| Label provenance          | `GET /projects/:id/merge_requests/:iid/resource_label_events`, then `GET /projects/:id/merge_requests/:iid`                                                                              | Who applied a label. See [Trust fields](#trust-fields).               |
| Permission lookup         | `GET /projects/:id/members/all/:user_id`, `GET /groups/:id/members/all/:user_id`                                                                                                         | Not a `CodeHost` member; see [Trust fields](#trust-fields).           |

## Capabilities

| Capability        | Value                              | What it means here                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`          | yes                                | Merge request labels; `label` consent works.                                                                                                                                                                                                                                                                                                                                  |
| `hiddenMarkers`   | yes                                | HTML comments in notes. **Not confirmed from the documentation**; Hail's state lives in its database either way.                                                                                                                                                                                                                                                              |
| `threadResolve`   | yes                                | Resolvable discussions.                                                                                                                                                                                                                                                                                                                                                       |
| `drafts`          | title prefix                       | Read from the `draft` field, changed through the title.                                                                                                                                                                                                                                                                                                                       |
| `mergeHeadGuard`  | native                             | The `sha` parameter of the merge call.                                                                                                                                                                                                                                                                                                                                        |
| `mergeQueue`      | only when merge trains are enabled | Paid tiers.                                                                                                                                                                                                                                                                                                                                                                   |
| `checks`          | yes                                | Commit statuses.                                                                                                                                                                                                                                                                                                                                                              |
| `requiredChecks`  | no                                 | GitLab can require a successful pipeline or its external status checks (Ultimate), as a project setting. Neither is a list of commit status names.                                                                                                                                                                                                                            |
| `approvals`       | unbound                            | The approvals answer does not say which commit an approval was given on.                                                                                                                                                                                                                                                                                                      |
| `webhookAuth`     | token header, or HMAC-SHA256       | HMAC when a signing token is configured.                                                                                                                                                                                                                                                                                                                                      |
| `editHistory`     | no                                 | The REST API does not say who last edited a description. The `editHistory` member is still present, for label provenance only; its `lastEditors` throws `unsupported`. Who changed a comment is not told either, so a reply in a review thread that somebody else changed cannot be recognised and still [answers the thread](../reviewers.md#a-reply-that-somebody-changed). |
| `reviewerRequest` | yes                                | Reviewers; `reviewer` consent works.                                                                                                                                                                                                                                                                                                                                          |
| `branchSync`      | no                                 | See above.                                                                                                                                                                                                                                                                                                                                                                    |

## Merging

- The expected head commit is sent as `sha` on every merge. GitLab answers `409` when it does not match the head of the source branch, and the adapter reports `head_moved`.
- `405` (cannot be merged) and `422` (the merge failed) are reported as `not_mergeable`; `401` as `forbidden`.
- `squash` and `merge` are supported. Whether a merge commit is created, or the merge is a fast-forward, is the **project's** merge method setting and cannot be chosen per call.
- `rebase` is refused. On GitLab a rebase rewrites the source branch, and Hail never rewrites history.
- After the call Hail re-reads the merge request to confirm that it merged at the expected commit. An answer that accepts the merge and cannot be understood leaves the outcome unknown until that read. `merge_commit_sha` is empty for a fast-forward merge.
- If the project uses merge trains, a direct merge call bypasses the train. Configure Hail to use the merge queue for such projects.

## Merge trains

Merge trains need a paid GitLab tier, merge request pipelines and merged results pipelines.

- Enqueue: `POST /projects/:id/merge_trains/merge_requests/:iid` with `sha` set to the expected head.
- Entry: the train statuses `idle` and `stale` read as queued, `fresh` as awaiting checks, `merging` as locked. `merged` and `skip_merged`, and a 404, mean "not queued".
- Dequeue: `POST …/cancel_auto_merge`, which is the documented way to leave a train. A `409` there means the merge request was not set to merge.
- GitLab drops a merge request from a train when its pipeline fails, it gets a conflict, its source branch changes, or it becomes a draft. GitLab records the reason only as a system note; Hail sees the eviction when the entry disappears.

Not confirmed from the documentation: the status codes of a refused enqueue. The adapter treats `409` as a moved head and `405`/`422` as "cannot be merged", by analogy with the merge call.

## Approvals

- The verdict comes from `GET …/approvals`. On editions with approval rules, `approved: true` can mean "no rule applies" with nobody having approved; Hail reports that as `none`, not as approved. `approved` needs at least one approver.
- `approvals_left` greater than zero reads as `review_required`.
- A reviewer in state `requested_changes` (from `GET …/reviewers`) makes the verdict `changes_requested`, whatever the approvals say.
- Approvals carry no commit. GitLab can reset approvals when commits are pushed (a project setting, on by default); Hail does not rely on it and binds its own review verdicts to a commit in its database.
- GitLab has no review objects in this API. The review list is derived from approvals and reviewer states, with synthetic ids.
- The approval rules endpoints (`approval_state`) are paid-tier and are not used.

## Checks

`GET /projects/:id/repository/commits/:sha/statuses` returns the latest status per name for CI jobs and for statuses set by external systems. The adapter keeps one result per producer and name; if one producer reports a name more than once (the same job in a branch pipeline and a merge request pipeline), the newest wins. Each result carries the commit GitLab names in `sha` and the producer `user:<author id>`; see [Trust fields](#trust-fields).

| GitLab status                                                          | Hail                       |
| ---------------------------------------------------------------------- | -------------------------- |
| `created`, `pending`, `waiting_for_resource`, `preparing`, `scheduled` | queued                     |
| `running`, `canceling`, `waiting_for_callback`                         | in progress                |
| `success`                                                              | completed, success         |
| `failed`                                                               | completed, failure         |
| `failed` with `allow_failure`                                          | completed, neutral         |
| `canceled`                                                             | completed, cancelled       |
| `skipped`                                                              | completed, skipped         |
| `manual`                                                               | completed, action required |
| anything else                                                          | completed, unknown         |

`unknown` is never treated as success.

## Trust fields

Hail's trust decisions fail closed on these fields, so this section states exactly where each comes from. Checked against the documentation on **2026-12-24**; nothing here was run against a live instance.

| Field               | Source                                                                                                                 | Verified in the documentation                                                                          | Assumed                                                                                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Actor.id`          | The numeric `id` of every user object (authors, note authors, reviewers, approvers, status authors, label event users) | User objects in the merge request, notes, approvals, commit status and label event examples carry `id` | The same `id` is on webhook `user` objects and as `user_id` on push events: taken from the documented example payloads, not from a field reference                                                                                |
| Comment edit state  | `created_at` and `updated_at` of a note                                                                                | Both fields are in the notes examples. There is no edit flag and no editor field in the REST API       | That `updated_at` equals `created_at` on a note nobody edited. The documentation does not say when `updated_at` changes. If GitLab moves it for another reason, the note stops counting as a command, which is the safe direction |
| `CheckRun.headSha`  | `sha` of the commit status                                                                                             | The field is in the statuses example                                                                   | None. A status without `sha` gets no `headSha` and is never current; the commit that was asked about is never substituted                                                                                                         |
| `CheckRun.sourceId` | `user:<id>` from the status `author`                                                                                   | `author` is "the user who created the status"                                                          | See the limitation below                                                                                                                                                                                                          |
| Who applied a label | Newest `add` event for the label in `resource_label_events`, only while the label is on the merge request              | Endpoint, `user`, `created_at`, `label` and `action` (`add`, `remove`)                                 | That every way of adding a label writes an event, and that a deleted label reads as a null `label`. A label with no event on record grants nothing                                                                                |
| Permission level    | `access_level` from `members/all/:user_id` (inherited and invited membership included)                                 | Endpoints, addressing by user id, and the levels 5, 10, 15, 20, 25, 30, 40, 50                         | That a non-member answers `404` (the page does not state it) and that a blocked member is reported with a `state` other than `active`. Both read as no access                                                                     |
| Group membership    | `GET /groups/:id/members/all/:user_id` with the group's URL-encoded full path                                          | Endpoint and addressing                                                                                | As above                                                                                                                                                                                                                          |

Access levels map to Hail's permission levels as: Owner (50) `admin`, Maintainer (40) `maintain`, Developer (30) `write`, Reporter (20) and Security Manager (25) `triage`, Planner (15) and Guest (10) `read`, Minimal Access (5) and no membership `none`. An undocumented level is an error.

**Limitation of `sourceId`.** GitLab's status list does not distinguish a CI job from a status posted through the API, and names no application. The only producer identity it gives is the account in `author`: for a CI job that is the user whose push or action started the pipeline, for an external status the account whose token posted it. A required check bound to a `sourceId` therefore works well for an external system that posts with its own account, and poorly for GitLab CI jobs, whose `sourceId` changes with whoever pushed. Bind CI jobs by name and protect them with GitLab's own rules (protected branches, "pipelines must succeed").

**Label consent.** The events are read first and the merge request's labels second, so a label removed in between reads as absent. If the newest event for the label is a removal while the label is present, the two reads contradict each other and the read fails as `transient`; it is repeated, not interpreted. The read needs no more than the Reporter role the token already has for merge requests.

The permission lookup is exported as `gitlabPermissionLookup` and is on the host object as `permissionLookup`. It answers for the account id only and never reads a username.

### Text that the fixer may read

Hail passes a review comment to the fixer only when nobody but trusted accounts changed it ([rules](../authorization.md#whose-review-comments-the-fixer-reads)). On GitLab:

- **Who changed a comment:** cannot be told. The REST API names no editor, so a changed comment is withheld, even when its author changed it.
- **Whether the text was changed:** only `updated_at` hints at it, and in GitLab's source code (read on 2026-12-25) resolving or reopening a thread moves that time too. So a comment that nobody changed is withheld once its thread was resolved and reopened. The remedy is a new comment. GitLab's GraphQL API has `lastEditedAt` and `lastEditedBy`; Hail does not use that API yet.
- **Hidden comments:** the API has no such state for a comment.

### Webhook events: author id and edit version

Checked against the webhook events page of the GitLab documentation on **2026-12-24**.

- **`authorId`** is the top-level `user.id` of a merge request or note event (`user_id` of a push). Verified: the comment-on-merge-request example carries a numeric `user.id`.
- **`editVersion`** of a comment event is `object_attributes.updated_at`, or `created_at` when there is no update time: the same field the notes API reports as `updated_at`, which is what polling uses. Verified: both fields are in the example. **Version caveat:** the page states that payload timestamps changed in GitLab 19.0 from `2016-08-12 15:23:28 UTC` (seconds) to ISO 8601 with milliseconds. Before 19.0 a webhook copy and a polled copy of one note can therefore differ in precision and be taken in twice.
- Approval events carry no review id and no time, so they have no version.
- **Bot accounts.** `isBotAccount` does not compare logins with the bot's: it uses the forge's own `bot` flag and the reserved token-user name patterns. `isSelf(login)` remains a login comparison because the contract defines it on a login; nothing in this adapter decides trust with it.
  An event that lacks the field carries no version and is ingested without the once-only check, as before; a version that differs between the two paths costs one repeated job, never a lost one.

## Rate limits

GitLab reports `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (a Unix time) and `RateLimit-Name` on responses; the adapter keeps the latest values as the request budget. A throttled request gets `429`, with `Retry-After` in seconds. The adapter's helper turns that into "not now" with a reset time: `Retry-After` first, then `RateLimit-Reset`, then one minute. The headers describe only the most restrictive request-level limit, so a `429` can arrive while the headers still show budget left (for example a limit on creating notes); that case is reported as a secondary limit.

## Pagination

Lists are read 100 items at a time. The adapter follows the `Link` header's `rel="next"` URL, as GitLab recommends, but only when it points under this instance's `/api/v4`; otherwise it uses `x-next-page`. A list longer than the page limit is a `truncated` error. A partial list is never returned, because a missing review thread or check would be read as "nothing there".

## Not supported, and known gaps

- **Not run against a live instance.** See the status at the top.
- Issues (needed only by the planned issue-to-merge-request builder) are not implemented, apart from reading and posting issue notes.
- Who last edited a description or a note is not reported by the REST API and is not read.
- Commit-graph questions (behind-by, ancestry) are answered by the host with local `git`, not by the API.
- Forks: Hail reads a merge request from a fork but never pushes to one.
- Approval rules, code owners and security policies are visible only through `detailed_merge_status`, which Hail treats as advisory.
- Older self-managed versions may lack `detailed_merge_status`, `…/reviewers`, `raw_diffs` or `approved_at`. A missing field or endpoint is an error, not a guess. The minimum supported GitLab version has not been established.
- The username pattern for group access token bot users (`group_{id}_bot_{random}`) is assumed by analogy with the documented project pattern.

## How it is tested

- Unit tests with invented fixtures, shaped after the documented responses, through a stub transport.
- Webhook signature tests with a vector computed independently of the adapter.
- The shared `CodeHost` conformance suite (`test/forge/conformance.ts`) over a stub that serves GitLab-shaped answers and enforces the head guards. The stub replays canned answers, so the tests that read back after a write are skipped for this adapter.

None of this replaces a run against a real instance.

## Sources

Read on 2026-12-24, all under `https://docs.gitlab.com`:

- `/api/rest/` and `/api/rest/authentication/`
- `/api/merge_requests/`, `/api/merge_request_approvals/`, `/api/discussions/`, `/api/notes/`
- `/api/resource_label_events/`, `/api/project_members/`, `/api/group_members/`
- `/api/commits/`, `/api/pipelines/`, `/api/jobs/`, `/api/branches/`, `/api/labels/`, `/api/projects/`, `/api/users/`
- `/api/merge_trains/` and `/ci/pipelines/merge_trains/`
- `/user/project/integrations/webhooks/` and `/user/project/integrations/webhook_events/`
- `/administration/settings/user_and_ip_rate_limits/`
- `/user/project/settings/project_access_tokens/`
- `/user/project/merge_requests/drafts/`
