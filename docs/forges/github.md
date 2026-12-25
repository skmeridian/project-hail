# GitHub

Project Hail talks to GitHub through the adapter in `src/forge/github`, built with `createGitHubCodeHost`. The adapter sends every call through the shared `HttpTransport`; it never shells out to a command-line client for API calls. This page records each call Hail makes, where GitHub documents it, the permission it needs, and what was verified.

> **Status.** Every endpoint, GraphQL field, header and webhook field below was checked against GitHub's published documentation on **2026-12-24**. The **read** paths were also run live, read-only, against a public repository on the same day (see [Verification](#verification)). **No write was ever sent to any repository**: write request shapes were checked against the documentation only.

## Sources

| What                                    | Where                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| REST reference (OpenAPI description)    | `descriptions-next/api.github.com` in the `github/rest-api-description` repository; rendered at the URLs in the tables |
| GraphQL schema                          | <https://docs.github.com/public/fpt/schema.docs.graphql>, rendered at <https://docs.github.com/en/graphql/reference>   |
| Permissions required for GitHub Apps    | <https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps>                                  |
| API versions                            | <https://docs.github.com/en/rest/about-the-rest-api/api-versions>                                                      |
| Pagination                              | <https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api>                                  |
| Rate limits and best practices          | <https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api>                             |
| Webhook delivery headers and validation | <https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries>                                     |
| Webhook events and payloads             | <https://docs.github.com/en/webhooks/webhook-events-and-payloads>                                                      |

## Conventions

- **Headers.** Every request carries `Accept: application/vnd.github+json` (or `application/vnd.github.diff` for a diff) and `X-GitHub-Api-Version: 2026-03-10`. The version is an adapter option (`apiVersion`).
- **Pagination.** REST lists ask for `per_page=100` and follow the `Link` header's `rel="next"` until it is absent. GraphQL connections ask for `first: 100` and follow `pageInfo.endCursor` while `hasNextPage` is true. A list is read to its end or the call throws `truncated`; there is a page cap (`maxPages`, 50 by default) and a list that reaches it also throws.
- **Known caps.** The changed-files list stops at 3000 files; a pull request that reports more files than the list returned is `truncated`. A diff that GitHub refuses as too large (HTTP 406) is `truncated`.
- **Rate limits.** A primary limit (`x-ratelimit-remaining: 0`, or a GraphQL `RATE_LIMITED` error) and a secondary limit (`retry-after`) both surface as `RateLimited` with the reset time. Writes of one identity are sent one at a time, at least one second apart, and a secondary limit stops that identity's writes for at least a minute.
- **Commit ids.** Both 40-character and 64-character ids are accepted and compared in lower case.
- **Identity.** Actors carry GitHub's numeric account id as well as the login. GraphQL reports an App account as `name` where REST and webhooks say `name[bot]`; the adapter restores the suffix so one account has one spelling.

## Authentication

The adapter takes two transports. `transport` carries a credential that may write. `readTransport`, when given, carries a credential that can only read, and every GET and every GraphQL query goes through it. With a GitHub App, build them from the `write` and `read` uses of the App token provider so a read never carries a token that could change anything. The App token provider itself hands out a read-only token unless a caller asks for `forUse("write")`.

Credential sources:

- **GitHub App installation token** (recommended): short-lived, scoped to one repository and to the permissions of its use.
- **Operator token**: a personal access token for the few actions an App cannot take.
- **`gh` command-line client, optional**: `auth: { operator_token: gh-cli }` reads the operator token by running `gh auth token` (with `--hostname` and `--user` when configured). The token is read from the command's output, cached for five minutes, and never logged. `gh` is a credential source only; it is never the API transport.

### App permissions by operation

Repository permissions, from GitHub's permissions reference. "Read" tokens need only the first column.

| Permission      | Read operations                                                                  | Write operations                                                                                               |
| --------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Metadata        | repository, default branch (read is mandatory for every App)                     | none                                                                                                           |
| Pull requests   | get, list, files, diff, reviews, review threads, mergeability, merge queue entry | create, update, draft flag, update branch, approve, request reviewers, thread reply, resolve, enqueue, dequeue |
| Contents        | branch head, compare, get pull request (alternative to Pull requests)            | merge a pull request, delete a branch                                                                          |
| Issues          | comments, labels, label timeline (alternative: Pull requests)                    | post a comment, add or remove a label, create a label (alternative: Pull requests)                             |
| Checks          | check runs at a commit                                                           | none                                                                                                           |
| Commit statuses | statuses at a commit                                                             | none                                                                                                           |
| Actions         | workflow runs at a commit (which workflow file produced a check)                 | none                                                                                                           |

`GET /rate_limit` needs no permission. Classic personal access tokens need the `repo` scope for private repositories (`public_repo` for public ones). Fine-grained tokens use the same permission names as Apps.

Webhook events to subscribe to: `issue_comment`, `pull_request`, `pull_request_review`, `push`, `check_suite`, `workflow_run`.

## Read operations

All verified against the documentation on 2026-12-24. The "Live" column says whether the path was also run against a real repository.

| Capability                                    | Call                                                                                                                                | Documentation                                                                                         | Permission (read)                      | Live    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------- | ------- |
| `prs.get`, `prs.size`                         | `GET /repos/{owner}/{repo}/pulls/{pull_number}`                                                                                     | <https://docs.github.com/rest/pulls/pulls#get-a-pull-request>                                         | Pull requests or Contents              | yes     |
| `prs.diff`                                    | same, with `Accept: application/vnd.github.diff`                                                                                    | same                                                                                                  | Pull requests or Contents              | yes     |
| `prs.list`                                    | `GET /repos/{owner}/{repo}/pulls` (`state`, `head`, `base`, `sort=updated`, `direction=desc`)                                       | <https://docs.github.com/rest/pulls/pulls#list-pull-requests>                                         | Pull requests                          | yes     |
| `prs.files`                                   | `GET /repos/{owner}/{repo}/pulls/{pull_number}/files`                                                                               | <https://docs.github.com/rest/pulls/pulls#list-pull-requests-files>                                   | Pull requests                          | yes     |
| `prs.mergeability`                            | GraphQL `pullRequest { mergeable mergeStateStatus isDraft isInMergeQueue autoMergeRequest reviewDecision headRefOid }`              | GraphQL reference, object `PullRequest`                                                               | Pull requests                          | yes     |
| `comments.list`                               | GraphQL `issueOrPullRequest { comments { … editor lastEditedAt isMinimized } }`                                                     | GraphQL reference, object `IssueComment`                                                              | Issues or Pull requests                | yes     |
| `comments.get`                                | `GET /repos/{owner}/{repo}/issues/comments/{comment_id}`, then GraphQL `node(id:)`                                                  | <https://docs.github.com/rest/issues/comments#get-an-issue-comment>                                   | Issues or Pull requests                | yes     |
| `labels.list`                                 | `GET /repos/{owner}/{repo}/issues/{issue_number}/labels`                                                                            | <https://docs.github.com/rest/issues/labels#list-labels-for-an-issue>                                 | Issues or Pull requests                | yes     |
| `reviews.list`                                | `GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews`                                                                             | <https://docs.github.com/rest/pulls/reviews#list-reviews-for-a-pull-request>                          | Pull requests                          | yes     |
| `reviews.approvals`                           | GraphQL `pullRequest { reviewDecision latestOpinionatedReviews }`                                                                   | GraphQL reference, object `PullRequest`                                                               | Pull requests                          | yes     |
| `threads.list`                                | GraphQL `pullRequest { reviewThreads { isResolved isOutdated comments { state } } }`                                                | GraphQL reference, object `PullRequestReviewThread`                                                   | Pull requests                          | yes (a) |
| `checks.atCommit`                             | `GET /repos/{owner}/{repo}/commits/{ref}/check-runs?filter=latest`                                                                  | <https://docs.github.com/rest/checks/runs#list-check-runs-for-a-git-reference>                        | Checks                                 | yes     |
| `checks.atCommit`                             | `GET /repos/{owner}/{repo}/commits/{ref}/statuses`                                                                                  | <https://docs.github.com/rest/commits/statuses#list-commit-statuses-for-a-reference>                  | Commit statuses                        | yes     |
| `checks.atCommit` (workflow identity)         | `GET /repos/{owner}/{repo}/actions/runs?head_sha={sha}` (reads `check_suite_id`, `path`, `run_attempt`)                             | <https://docs.github.com/rest/actions/workflow-runs#list-workflow-runs-for-a-repository>              | Actions                                | yes     |
| `checks.atPullRequestHead`                    | GraphQL `pullRequest { commits(last: 1) { commit { statusCheckRollup { contexts { isRequired } } } } }`                             | GraphQL reference, objects `CheckRun`, `StatusContext`                                                | Pull requests, Checks, Commit statuses | yes     |
| `checks.atPullRequestHead` (workflow on base) | GraphQL `checkSuite { workflowRun { runAttempt file { path } } }`, then `repository { object(expression: "<base commit>:<path>") }` | GraphQL reference, objects `WorkflowRun`, `WorkflowRunFile`, `Repository`                             | Actions, Contents                      | yes     |
| `repo.defaultBranch`                          | `GET /repos/{owner}/{repo}`                                                                                                         | <https://docs.github.com/rest/repos/repos#get-a-repository>                                           | Metadata                               | yes     |
| `repo.branchHead`                             | `GET /repos/{owner}/{repo}/git/ref/heads/{branch}`                                                                                  | <https://docs.github.com/rest/git/refs#get-a-reference>                                               | Contents                               | yes     |
| `identity.whoami`                             | GraphQL `viewer { login databaseId }`                                                                                               | GraphQL reference, query `viewer`                                                                     | none                                   | yes (b) |
| `identity.rateBudget`                         | `GET /rate_limit` (reads `resources.*`)                                                                                             | <https://docs.github.com/rest/rate-limit/rate-limit#get-rate-limit-status-for-the-authenticated-user> | none                                   | yes     |
| `mergeQueue.enabledFor`                       | GraphQL `repository { mergeQueue(branch:) { id } }`                                                                                 | GraphQL reference, object `MergeQueue`                                                                | Pull requests                          | yes     |
| `mergeQueue.entry`                            | GraphQL `pullRequest { mergeQueueEntry { state enqueuedAt headCommit } }`                                                           | GraphQL reference, object `MergeQueueEntry`                                                           | Pull requests                          | yes (a) |
| `editHistory.lastEditors`                     | GraphQL `issueOrPullRequest { author editor lastEditedAt timelineItems(RENAMED_TITLE_EVENT) }`                                      | GraphQL reference, objects `PullRequest`, `RenamedTitleEvent`                                         | Issues or Pull requests                | yes     |
| `editHistory.labelAddedAt`                    | GraphQL `issueOrPullRequest { labels timelineItems(itemTypes: [LABELED_EVENT]) }`                                                   | GraphQL reference, object `LabeledEvent`                                                              | Issues or Pull requests                | yes     |
| `editHistory.labelAppliedBy`                  | same query, reading `LabeledEvent { createdAt actor { login databaseId } label { name } }`                                          | GraphQL reference, object `LabeledEvent`                                                              | Issues or Pull requests                | yes     |
| `branchSync` (classifying a refusal)          | `GET /repos/{owner}/{repo}/compare/{basehead}` (reads `behind_by`)                                                                  | <https://docs.github.com/rest/commits/commits#compare-two-commits>                                    | Contents                               | no      |

(a) Run live, but the repository had no review thread and no queued pull request, so only the empty answer was exercised. (b) Run with a user token; the App-account spelling (`name` in GraphQL, `name[bot]` in REST) follows the documentation and was not observed live.

### Check identity

Every GitHub Actions workflow reports through the same App, so the App id alone does not say which workflow produced a check, and a job name can be reused by any workflow, including one a pull request adds. A check from a workflow therefore has the source id `app:<app id>:workflow:<workflow file path>`; a check run from any other App has `app:<app id>` and a commit status has `user:<account id>`.

- If the workflow behind an Actions check cannot be read (for example the token lacks the Actions permission), the check is still listed but has no source id, so it can never satisfy a requirement bound to a source.
- `checks.atPullRequestHead` also reports `workflowOnBase`: whether the workflow file exists at the pull request's base commit. `false` means the workflow came with the pull request and must not satisfy a required check. A workflow that lives in another repository is reported as not on the base.
- The current run of a check is the one with the highest check-run id. Start times are not used, because a re-run that is still queued has none and must not lose to the completed run it replaces.

### Label consent record

`editHistory.labelAppliedBy` answers "who opted this pull request in, and when". It reads the labels now on the pull request and the whole `LABELED_EVENT` timeline in one query and returns the account (with its stable id) and time of the most recent application of the label, only if the label is still present. It returns nothing when the label is absent, when no event records it, or when the account that added it no longer exists. It throws when the history cannot be read to its end, when the pull request has more labels than one page holds, or when two different accounts added the label at the same instant. It never guesses.

## Write operations

Request shapes verified against the documentation on 2026-12-24. **None was run.** The last column is the equivalent `gh api` invocation, for cross-checking by hand against a repository you own.

| Capability                  | Call and body                                                                                       | Documentation                                                                             | Permission (write)      | Equivalent `gh api`                                                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prs.create`                | `POST /repos/{owner}/{repo}/pulls` `{head, base, title, body, draft}`                               | <https://docs.github.com/rest/pulls/pulls#create-a-pull-request>                          | Pull requests           | `gh api -X POST repos/OWNER/REPO/pulls -f head=BRANCH -f base=main -f title=T -f body=B -F draft=true`                                                                         |
| `prs.update`                | `PATCH /repos/{owner}/{repo}/pulls/{pull_number}` `{title?, body?, base?}`                          | <https://docs.github.com/rest/pulls/pulls#update-a-pull-request>                          | Pull requests           | `gh api -X PATCH repos/OWNER/REPO/pulls/N -f body=B`                                                                                                                           |
| `prs.setDraft`              | GraphQL `markPullRequestReadyForReview` / `convertPullRequestToDraft` `{pullRequestId}`             | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{isDraft}}}' -f id=ID`                                             |
| `prs.merge`                 | `PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge` `{sha, merge_method}`                         | <https://docs.github.com/rest/pulls/pulls#merge-a-pull-request>                           | Contents                | `gh api -X PUT repos/OWNER/REPO/pulls/N/merge -f sha=HEAD_SHA -f merge_method=squash`                                                                                          |
| `prs.merge` (delete branch) | `DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}`                                              | <https://docs.github.com/rest/git/refs#delete-a-reference>                                | Contents                | `gh api -X DELETE repos/OWNER/REPO/git/refs/heads/BRANCH`                                                                                                                      |
| `branchSync.updateFromBase` | `PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch` `{expected_head_sha}`                 | <https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch>                   | Pull requests           | `gh api -X PUT repos/OWNER/REPO/pulls/N/update-branch -f expected_head_sha=HEAD_SHA`                                                                                           |
| `comments.post`             | `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` `{body}`                                | <https://docs.github.com/rest/issues/comments#create-an-issue-comment>                    | Issues or Pull requests | `gh api -X POST repos/OWNER/REPO/issues/N/comments -f body=B`                                                                                                                  |
| `labels.add`                | `POST /repos/{owner}/{repo}/issues/{issue_number}/labels` `{labels: [...]}`                         | <https://docs.github.com/rest/issues/labels#add-labels-to-an-issue>                       | Issues or Pull requests | `gh api -X POST repos/OWNER/REPO/issues/N/labels -f 'labels[]=NAME'`                                                                                                           |
| `labels.remove`             | `DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}`                                  | <https://docs.github.com/rest/issues/labels#remove-a-label-from-an-issue>                 | Issues or Pull requests | `gh api -X DELETE repos/OWNER/REPO/issues/N/labels/NAME`                                                                                                                       |
| `labels.ensure`             | `GET /repos/{owner}/{repo}/labels/{name}`, then `POST /repos/{owner}/{repo}/labels` `{name, color}` | <https://docs.github.com/rest/issues/labels#create-a-label>                               | Issues or Pull requests | `gh api -X POST repos/OWNER/REPO/labels -f name=NAME -f color=0e8a16`                                                                                                          |
| `reviews.approve`           | `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews` `{event: "APPROVE", body, commit_id}`      | <https://docs.github.com/rest/pulls/reviews#create-a-review-for-a-pull-request>           | Pull requests           | `gh api -X POST repos/OWNER/REPO/pulls/N/reviews -f event=APPROVE -f body=B -f commit_id=HEAD_SHA`                                                                             |
| `reviews.requestReview`     | `POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers` `{reviewers: [...]}`           | <https://docs.github.com/rest/pulls/review-requests#request-reviewers-for-a-pull-request> | Pull requests           | `gh api -X POST repos/OWNER/REPO/pulls/N/requested_reviewers -f 'reviewers[]=LOGIN'`                                                                                           |
| `threads.reply`             | GraphQL `addPullRequestReviewThreadReply` `{pullRequestReviewThreadId, body}`                       | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}' -f t=ID -f b=B`             |
| `threads.reply` (publish)   | GraphQL `submitPullRequestReview` `{pullRequestReviewId, event: COMMENT}`                           | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($r:ID!){submitPullRequestReview(input:{pullRequestReviewId:$r,event:COMMENT}){pullRequestReview{state}}}' -f r=ID`                          |
| `threads.setResolved`       | GraphQL `resolveReviewThread` / `unresolveReviewThread` `{threadId}`                                | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' -f t=ID`                                                             |
| `mergeQueue.enqueue`        | GraphQL `enqueuePullRequest` `{pullRequestId, expectedHeadOid}`                                     | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($id:ID!,$h:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$h}){mergeQueueEntry{state}}}' -f id=ID -f h=HEAD_SHA` |
| `mergeQueue.dequeue`        | GraphQL `dequeuePullRequest` `{id}`                                                                 | GraphQL reference, mutations                                                              | Pull requests           | `gh api graphql -f query='mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{state}}}' -f id=ID`                                                             |

`reviews.requestReview` is offered only when the bot is a user account (`botAccount: "user"`); it is absent for an App.

### How refusals are classified

- **Merge.** The request always carries the expected head (`sha`). HTTP 409 is `head_moved`. HTTP 405 is "not mergeable": the adapter then reads the pull request once to say why, and reports `head_moved` (the head differs), `conflict`, a protected-branch refusal, or `not_mergeable`. A timeout, an aborted request or a 5xx leaves the outcome unknown: the adapter reads the pull request and reports success only if it is merged at the expected head. A merge is never sent twice.
- **Branch update.** HTTP 422 is read back the same way: a different head is `head_moved`, a conflict is `conflict`, and a branch that is not behind its base counts as done.
- **Thread reply.** GitHub attaches a reply to a pending review if the replying account has one open, and a pending reply is invisible to everyone else. After replying, the adapter reads the reply back; if it is not published it submits the pending review as a comment and reads again. A reply that still is not published is an error, so a thread is never resolved on an invisible reply.
- **Branch deletion.** Deleting a branch that is already gone succeeds. A refusal while the branch still exists is `protected_branch`.

## Webhooks

| Item             | Value                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Signature header | `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`                                 |
| Event header     | `X-GitHub-Event`                                                                                |
| Delivery header  | `X-GitHub-Delivery` (unique per delivery; used for deduplication)                               |
| Content type     | `application/json` only                                                                         |
| Verification     | over the raw bytes, before parsing, constant-time; several secrets are accepted during rotation |

A signature, event or delivery header that arrives more than once is refused. The signature test uses the vector published in GitHub's validation guide. The events handled and the job each becomes are listed in [`src/forge/github/README.md`](../../src/forge/github/README.md).

## Verification

`scripts/verify-github.mjs` runs every read path once and prints one row per path:

```
GITHUB_TOKEN="$(gh auth token)" corepack pnpm tsx scripts/verify-github.mjs <owner/name> [pull-request-number]
```

The token is read from the environment only and is never printed or written anywhere. The script's transport refuses every request that is not a GET or a GraphQL query, so it cannot change a repository. Rows report counts and shapes, never content. A path that needs data the repository does not have is reported as `skip`, never as a pass. The exit code is 0 when no path failed.

It was run on 2026-12-24 against a public repository: every read path passed. The label paths were run against a pull request that carries a label in a second public repository.

## Not verified

- No write was sent anywhere. The write table rests on the documentation alone.
- Review threads with content, a queued merge-queue entry and the compare call were not exercised live.
- App installation tokens were not used live; the live run used a user token.
- GitHub Enterprise Server is not covered. The API and web URLs are options, but nothing was checked against it.
