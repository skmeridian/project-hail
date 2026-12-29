# forge/github

**Responsibility:** the GitHub implementation of the forge interface: REST and GraphQL calls through one typed client, webhook signature verification, and mapping GitHub payloads to host-neutral events.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`.

**Rules:**

- Talks to the GitHub API over HTTP; it never shells out to a command-line client.
- Tokens are held here and are never passed to agent processes.
- Every field read from a webhook body or an API response goes through the narrowing helpers in `json.ts`; a surprising shape is a `HostError`, never an `undefined` that flows on.
- Error messages name a field path, never an untrusted value.

## What is here

| File                 | What it does                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `signature.ts`       | HMAC-SHA256 verification of `X-Hub-Signature-256` over the raw bytes, constant-time, with secret rotation                               |
| `events.ts`          | Pure mapping from a verified delivery to a `NormalisedEvent` (job kind, thread key, dedupe key, payload)                                |
| `webhook.ts`         | `createGitHubWebhookSource`: the `WebhookSource` built from the two files above                                                         |
| `types.ts`           | Additive, optional extensions to the shared forge contracts (to be moved into `src/forge/types`)                                        |
| `api.ts`             | `GitHubApi`: REST and GraphQL over `HttpTransport`, headers, complete pagination, GraphQL error mapping                                 |
| `map.ts`             | Pure mappers from GitHub JSON to domain types                                                                                           |
| `pulls.ts`           | Pull request reads: get, list, mergeability, size, files, diff, and the merged one that brought in a commit                             |
| `lastPusher.ts`      | Who pushed the current head of a pull request, from the repository activity                                                             |
| `branchChanges.ts`   | Who changed one branch, newest first, from the repository activity                                                                      |
| `behindBase.ts`      | Whether the base branch has commits a head lacks, from the comparison of the two                                                        |
| `unsignedCommits.ts` | The commits of a pull request GitHub does not call verified                                                                             |
| `bodyHistory.ts`     | Who last edited a pull request body, and every version of it; absent when not certain or not complete                                   |
| `comments.ts`        | Comment reads with edit state, last editor and minimized flag; posting a comment                                                        |
| `labels.ts`          | Label reads; add, remove and ensure                                                                                                     |
| `reviews.ts`         | Review list and the approval summary; approve at a named commit; request reviewers                                                      |
| `checks.ts`          | Check runs and commit statuses at a commit, and the required-check view at a pull request head                                          |
| `ownChecks.ts`       | Hail's own check: a check run of the GitHub App, and the App's id as its source                                                         |
| `requiredChecks.ts`  | The checks a base branch requires and the other rules about a merge, from classic branch protection and rulesets                        |
| `repo.ts`            | Default branch, branch head, clone and web URLs; idempotent branch deletion                                                             |
| `identity.ts`        | Who the bot is, self and bot detection, git credentials, rate budget                                                                    |
| `json.ts`            | Narrowing helpers for untrusted JSON                                                                                                    |
| `pullWrites.ts`      | Create, update, draft flag and the head-guarded merge with refusal classification                                                       |
| `threads.ts`         | Review threads: complete list, reply that is confirmed published, resolve                                                               |
| `ci.ts`              | GitHub Actions, read-only: workflow runs, and the end of the logs of failed jobs                                                        |
| `ciReruns.ts`        | GitHub Actions, the one write: starting a workflow run again, with a credential of its own; off by default                              |
| `mergeQueue.ts`      | Merge queue: enabled, entry, head-guarded enqueue, dequeue, last removal                                                                |
| `branchSync.ts`      | Update a pull request branch from its base, with the expected head                                                                      |
| `editHistory.ts`     | Last editors of body and title; when and by whom a label was last applied; who last requested a reviewer                                |
| `pacing.ts`          | Serial, spaced writes per identity and back-off after a secondary rate limit                                                            |
| `host.ts`            | `createGitHubCodeHost`: the assembled `CodeHost` and its capabilities                                                                   |
| `issueSource.ts`     | Issue reads: body edit history, every title rename, and the GraphQL editors. Read by the build look handler                             |
| `issueParts.ts`      | Create, find, link and close parts of an issue, without editing a person's text. Split handler calls create and link; not run on GitHub |
| `ghCli.ts`           | Optional operator-token source that runs `gh auth token`; a credential source, never the transport                                      |
| `verify.ts`          | Live read-only verification of every read path (`scripts/verify-github.mjs`)                                                            |

## Webhook events

Subscribe the webhook (content type `application/json`) to exactly the events in `GITHUB_WEBHOOK_EVENTS`:

| Event                 | Actions kept                                                                    | Job kind         | Dedupe key                                |
| --------------------- | ------------------------------------------------------------------------------- | ---------------- | ----------------------------------------- |
| `issue_comment`       | `created`, `edited` (pull requests only)                                        | `comment`        | `<thread>:comment:<comment id>`           |
| `issues`              | `labeled`, `unlabeled`, `edited`, `closed`, `reopened` (plain issues only)      | `run.build-look` | `<thread>:run.build-look`                 |
| `pull_request`        | `opened`, `synchronize`, `closed`, `reopened`, `edited`, `labeled`, `unlabeled` | `pr.<action>`    | `<thread>:pr.<action>`                    |
| `pull_request`        | `ready_for_review`                                                              | `pr.opened`      | `<thread>:pr.opened`                      |
| `pull_request`        | `enqueued`, `dequeued`                                                          | `pr.edited`      | `<thread>:pr.edited:merge-queue`          |
| `pull_request_review` | `submitted`, `dismissed`                                                        | `review`         | `<thread>:review:<review id>`             |
| `push`                | (none)                                                                          | `push`           | `<repository>:push:<ref>`                 |
| `check_suite`         | `completed`                                                                     | `check_suite`    | `<repository>:check_suite:<head commit>`  |
| `workflow_run`        | `completed`                                                                     | `workflow_run`   | `<repository>:workflow_run:<head commit>` |

While `BUILD_LOOK_INTAKE` is off, an `issues` event parses to `null` and is not enqueued. Existing build look jobs can read issues and resume stored split rows. Everything else, including `ping`, parses to `null`. The native action is always kept in the event, so a handler can tell `ready_for_review` from `opened` and `enqueued` from `dequeued`.

An event whose sender is one of the configured `selfAccountIds` or `selfLogins` is still returned, flagged `selfAuthored`, so the bot's own writes are recorded but never start work by themselves. Prefer account ids: a login can be renamed. A signature, event or delivery header sent more than once is refused.

## Reads

- A list is complete or the call throws `truncated`. A missing object is `not_found` or an explicit `null`, never a default.
- Logins have one spelling: GraphQL reports an App account without the `[bot]` suffix that REST and webhooks use, so the mappers restore it.
- Actors carry the stable account id as well as the login.
- A comment's edit state is explicit: `edited` says whether it changed, `lastEditor` names who. An edit by an account that no longer exists is `edited: true` with no editor, and is never a command.
- Checks are read at a full commit id, never at a branch name. Every result carries that commit and a stable `sourceId`, never a display name: `app:<id>:workflow:<path>` for a GitHub Actions check, `app:<id>` for another App's check run, `user:<id>` for a commit status. A workflow check keeps its source id only when its workflow file is identical on the default branch, or on the branch the caller names (a base listed in `merge.base_branches`); one whose workflow was added or edited since has none.
- Mergeability keeps "still computing" as its own `unknown` state.

## Writes

- Every write that depends on a commit carries the expected head; GitHub's refusal is `head_moved`.
- A merge is never sent twice. An unknown outcome is settled by reading the pull request.
- A thread reply is read back and must be published before the call returns.
- With a `readTransport`, every GET and GraphQL query uses a credential that cannot write. One question about the writing credential itself is asked with that one: whether it may push to a branch with classic protection.

Every call, its documentation, the permission it needs and what was verified live are listed in [`docs/forges/github.md`](../../../docs/forges/github.md).

Status: the webhook source, reads, writes, review threads, merge queue, branch update, edit history and the assembled `CodeHost` are implemented and tested against a stub transport. Reads were verified live; no write has been run against a real repository. Nothing composes the adapter into the `hail` command yet.
