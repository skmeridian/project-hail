# External reviewers

Project Hail (HAIL: Human AI Loop) can ask one or more external reviewers for a second opinion after its own review has passed. An external reviewer is anything that reviews a pull request outside Hail's own agent run and answers on the pull request: a hosted review service, a person or team, a required check.

Status: pre-alpha. The reviewer logic described here is implemented and unit-tested as pure functions, except where a section says otherwise. The pipeline step that calls it (the `run.external-review` handler in `src/pipeline/handlers`) exists and is tested against in-memory fakes; nothing registers it with a worker and the configuration loader does not build a chain yet, so nothing on this page can be switched on today. That handler does not launch `agent` reviewers: it reads the results the host recorded for them.

Hail ships no preset for any product. A reviewer is recognised only by what you configure. The files in [`examples/reviewers/`](../examples/reviewers/README.md) are illustrations with invented names and phrases; verify every phrase against the product's current behaviour before relying on it.

## The contract

Every reviewer implements `ExternalReviewer` (`src/reviewers/types.ts`):

| Member      | What it does                                                                                |
| ----------- | ------------------------------------------------------------------------------------------- |
| `isMine`    | Says whether an account's activity belongs to this reviewer.                                |
| `summon`    | Asks for a review of one head, through the narrow actions the host hands it.                |
| `verdictAt` | Pure. Reads a snapshot of the pull request's activity and returns the verdict for one head. |
| `isSilent`  | Pure. Says whether the reviewer has failed to answer within its silence window.             |

The host reads the pull request (comments, reviews, review threads, checks at head) into a `PrActivity` snapshot and hands it over. A reviewer never calls the code host to form a verdict, and it never holds a code-host credential.

A verdict is one of:

| Verdict       | Meaning                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `approved`    | An all-clear for the head commit. Records whether it was bound by `commit` or by `time`.                              |
| `changes`     | Findings at the head, as pointers (`FindingRef`) for the fixer to answer.                                             |
| `declined`    | The reviewer answered, but no review happened. Carries a reason and whether to retry.                                 |
| `unavailable` | The review cannot be had as configured (an agent reviewer with no independent runner). Never a pass; not asked again. |
| `pending`     | The reviewer acknowledged the request and is still working.                                                           |
| `none`        | Nothing since the request.                                                                                            |

Only `approved` lets a pull request move on. Nothing else is ever read as a pass: not silence, not a timeout, not an answer Hail does not recognise.

## Commit binding

A review binds to a commit. An approval counts only for the head it names.

- **Commit binding (default).** The reviewer's answer names the commit it read, and that commit is the current head. Reviewers often abbreviate, so a prefix of at least seven hexadecimal digits is accepted. An approval that names a different commit is not an approval of this one.
- **Time binding (opt-in).** Some reviewers do not say which commit they read. With `allowTimeBoundApproval` set, an approval that names no commit is accepted when it was posted strictly after the head was pushed and the push time is known. This is weaker (the reviewer may have read an earlier commit), so it is never the default, and it never overrides an answer that names a different commit.

A reviewer definition under which no approval could ever bind is refused when it is loaded.

## The comment-summoned reviewer

Most hosted reviewers can be described by data: which accounts they post as, how they are asked, and which phrases mean what. `createCommentSummonedReviewer` builds a reviewer from such a definition.

| Field                             | Meaning                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `actors`                          | Accounts whose activity is the reviewer's: `{ id, login?, bot? }`. See [Reviewer accounts](#reviewer-accounts). |
| `summon.comment`                  | Comment posted to ask for a review, as written, followed on its own line by one hidden summon marker.           |
| `summon.requestReview`            | Accounts to request a review from, where the forge supports it.                                                 |
| `approved.in`                     | Where an approval may appear: `comment`, `review` or both.                                                      |
| `approved.match`                  | Pattern that means all-clear.                                                                                   |
| `approved.commit`                 | Pattern whose first capture group is the commit the reviewer read.                                              |
| `approved.commitFromReview`       | Accept the commit the forge recorded on a review when the text names none.                                      |
| `changes.unresolvedThreads`       | Open, current review threads by the reviewer are findings.                                                      |
| `changes.changesRequestedReviews` | A "changes requested" review by the reviewer is a finding.                                                      |
| `changes.match`                   | Optional pattern that means findings were raised.                                                               |
| `declined[]`                      | Patterns that mean no review happened, each with a host-written reason and `retryable`.                         |
| `pending.match`                   | Pattern that means "still working".                                                                             |
| `unrecognised`                    | What an answer matching nothing means: `declined` (default, retryable) or `pending`.                            |
| `policy`                          | Summon budget, silence window, summon identity, and the two opt-ins described on this page.                     |

Patterns are regular expressions matched case-insensitively and line by line (`^` and `$` match at line ends; CRLF text is normalised first). A pattern longer than 500 characters or the first 65,536 characters of a body bound the matching work. Patterns come from the operator's configuration and are trusted; the text they run against is not.

The verdict rules, in order:

1. An open review thread by the reviewer that is not outdated is `changes`, whatever else was said.
2. Findings stated after the latest approval (a "changes requested" review, or a `changes.match` answer) are `changes`. Findings that name another commit are ignored.
3. An approval bound to the head is `approved`. It stands even if the reviewer later declines a repeat request.
4. Otherwise the newest answer decides: a decline pattern gives `declined`; an approval for another commit, or one that names no commit, gives a retryable `declined`; a pending pattern gives `pending`; anything else follows `unrecognised`.
5. No answer gives `none`.

When the host passes the receipt of a summon, only answers strictly after that request are considered, so an answer to an earlier request cannot be mistaken for an answer to this one. Open threads are standing state, not events, and always count. When the host passes no receipt, all activity is considered: that is how it asks "does an approval already stand at this head?" before summoning.

### Silence

A reviewer is silent when its silence window (`silenceMinutes`) has passed since the request with no answer. A verdict or a decline is an answer. "Still working" is an answer only while fresh: the window restarts at the reviewer's last sign of life. A window of `0` switches silence handling off. Silence is treated like a decline and is never an approval.

### Reviewer accounts

A reviewer's accounts are identified by the code host's **stable account id**, written as a quoted string (digits or a UUID), plus whether the account is a bot: `{ id: "900002", login: "review-helper[bot]", bot: true }`. The `login` is a note for people and is never compared. `bot` defaults to `false`.

- An actor is the reviewer's only when the code host reports the same id and the same kind of account. An actor without an id matches nobody.
- A bot entry matches only an account the code host marks as a bot, so a person can never answer as a bot reviewer, whatever their login is. A person entry never matches a bot.
- A login in place of an account is refused when configuration is read. Logins can be renamed and registered again by someone else, and several code hosts write an app's login as a person's login plus a suffix.

### The summon marker

A summon comment ends with one hidden marker, `<!-- hail: summon reviewer=<id> head=<sha> attempt=<n> -->` (the namespace is the installation's marker namespace). Before posting, the reviewer reads back the comments Hail's own accounts wrote on the pull request and posts nothing when the marker for this reviewer, head and attempt is already there. A post whose outcome was never learned, such as a timeout after the code host accepted it, is therefore not repeated. If the read-back fails, nothing is posted and the error goes to the job's retry policy. Only comments by Hail's own accounts (recognised by account id) are read, so a marker copied by someone else changes nothing.

Some hosted reviewers read any text after their summon phrase as an instruction. For those, set `summon.marker: none`: the comment is then exactly the configured text. The summon is identified by the id of the posted comment, which the host stores on its effect ledger for that reviewer, head and attempt (`SummonContext.summonRecord`); summons have no table of their own. The start of the post is stored before it is sent and the comment id straight after. When a retry finds a started post without an id, it reads Hail's own comments back and adopts the one whose text is exactly the summon text, that was created no earlier than the recorded start (less 60 seconds for clock difference) and that is not already recorded as another summon; only when there is none does it post. This is weaker than the marker in one case, a forge clock more than 60 seconds behind the host's, where a retry can post a second summon; use it only for reviewers that need it.

## The native-review reviewer

Approval by people (or any accounts) through the code host's own review feature. `createNativeReviewReviewer` takes the accounts (`users`, by stable account id as above), optionally `teams` whose membership the host resolves when it builds the reviewer, and `minApprovals` (default 1).

- Each account's newest position decides for that account. A plain comment review changes nobody's position; a dismissed review withdraws it.
- An approval counts only when the code host recorded it against the head commit. Where the host records no commit, the approval binds to nothing unless `allowTimeBoundApproval` is set and it came after the head was pushed. An approval recorded for an older commit never counts.
- "Changes requested" stands until that account reviews again or the review is dismissed, and blocks approval. Open, current review threads by the listed accounts block too (switch off with `unresolvedThreads: false` to leave threads to the merge gate).
- The same person approving twice is one approval, also across a rename: accounts are told apart by id.
- These positions are state the code host ties to a commit, so an approval of the head given before Hail asked still stands.
- A team that was not resolved to its members is refused when the reviewer is built: an unknown team approves nothing.

By default people are not asked (`requestReview` is empty) and are never treated as silent (`silence_minutes: 0`).

## The status-check reviewer

A named check at the head commit acting as a reviewer. `createStatusCheckReviewer` takes the exact check name, the `source` that must have produced it (required), and the conclusions that pass (`accept`, default only `success`).

| Check at the head                                                          | Verdict                         |
| -------------------------------------------------------------------------- | ------------------------------- |
| never reported                                                             | `none` (never a pass)           |
| queued or running                                                          | `pending`                       |
| a conclusion listed in `accept`                                            | `approved`, bound to the commit |
| `failure`, `action_required`                                               | `changes`                       |
| `cancelled`, `timed_out`                                                   | `declined`, retryable           |
| anything else, including `skipped`, `neutral` and an unreadable conclusion | `declined`, not retryable       |

`skipped` and `neutral` pass only if you list them. Failing conclusions cannot be listed. `source` is required and is compared with the stable producer identity the code-host adapter reports for a check (`CheckRun.sourceId`, an app or integration id), never with a display name. A check name is free text: a workflow added in the pull request itself, or anyone able to post a status, can report under the same name, so a check with the right name from another producer, or from no stated producer, is ignored. Only results that state they are for the head commit count. When the producer reported the name several times at the head, the newest run alone decides (highest attempt, then latest creation): a passing re-run replaces an earlier failure, and a failing or still-running re-run replaces an earlier pass. A check is never summoned; one that never appears or never finishes becomes silence after `silence_minutes`.

## The agent reviewer (placeholder)

A second local agent could act as a reviewer: the host would run it read-only and record its validated result as an `AgentReviewRecord`, which reaches the reviewer through `PrActivity.agentReviews`. The interface (`createAgentReviewer`, `AgentReviewLauncher`) exists so a chain can name such a reviewer, and its verdict rule is implemented and tested: the newest record for this reviewer and head decides, and no record is no verdict. **Nothing launches the agent or writes the record yet**, and `buildReviewer` refuses an `agent` reviewer unless the host supplies a launcher.

**Independence.** `independence` is `different-runner` (the default) or `allow`. Under `different-runner` the review must be run by a runner other than the one that wrote the head commit; otherwise an agent could approve its own fix. Every record names the reviewing runner and states who wrote the head commit: a named runner (Hail pushed the head and that runner's fixer wrote it), `human` (the host established that Hail did not push the head), or `unknown`. The verdict carries the rule, the reviewing runner and that author. The verdict is `unavailable` (never a pass, not asked again, and in a chain that member is out of the running) when the same runner reviewed, when the record does not name its runner, when the author is `unknown` or missing, or when the host reports that it had no other runner. Nothing is inferred from an absent value: only an explicit `human`, or a different named runner, is independence. `allow` lets the same runner review its own change and has to be written explicitly.

## Writing a definition

In configuration a reviewer is written with snake_case keys (`request_review`, `commit_from_review`, `unresolved_threads`, `changes_requested_reviews`, `min_approvals`, and under `policy`: `max_summons_per_head`, `silence_minutes`, `summon_identity`, `auto_reviews_on_push`, `allow_time_bound_approval`). `parseReviewerSpec` validates one definition and refuses unknown keys, so a misspelt option cannot silently weaken a reviewer. `buildReviewer` then runs the definition checks (patterns compile, an approval can bind, a quorum can be met). `chainProblems` lists what is wrong with a chain before any pull request waits on it.

Policy defaults when a key is left out:

| Kind               | `max_summons_per_head` | `silence_minutes` | `auto_reviews_on_push` |
| ------------------ | ---------------------- | ----------------- | ---------------------- |
| `comment-summoned` | 3                      | 20                | false                  |
| `native-review`    | 1                      | 0 (never silent)  | false                  |
| `status-check`     | 0                      | 60                | always true            |
| `agent`            | 2                      | 120               | false                  |

`summon_identity` defaults to `bot` and `allow_time_bound_approval` to `false` for every kind.

## Asking, and asking again

`decideSummon` is the pure rule for whether to ask a reviewer about a head:

| Situation                                                    | Decision                              |
| ------------------------------------------------------------ | ------------------------------------- |
| A verdict (`approved` or `changes`) stands at the head       | `settled`: do not ask                 |
| Never asked about this head                                  | `summon`, attempt 1                   |
| Asked, and an answer may still come                          | `wait`                                |
| Asked, then a retryable decline or silence, budget remaining | `summon`, next attempt                |
| The same, budget spent                                       | `exhausted`: stop, one notice         |
| A decline that is not retryable                              | `exhausted`: stop, one notice         |
| The reviewer reviews every push by itself                    | never `summon`: `wait` or `exhausted` |

The budget (`maxSummonsPerHead`) is counted per head commit, not per job: a new head starts again at attempt 1, and retries of a job do not reset the count. The host stores one receipt per `(head, attempt)` and makes the post itself idempotent, so a job that runs twice asks once.

## Chains

Several reviewers combine through a `ReviewerChain`, evaluated by the pure `evaluateChain`:

| Mode     | Approved when                  |
| -------- | ------------------------------ |
| `all`    | every member approves the head |
| `any`    | one member approves the head   |
| `quorum` | at least `quorum` members do   |

- A `changes` verdict at the head from any member blocks approval in every mode.
- An approval that names another commit counts as no answer.
- A member is out of the running when it declined for good, or declined or fell silent with no summons left. When too few members remain to meet the rule, the chain is `stalled` and the host stops with one notice rather than wait for ever.
- A chain that is empty, lists a member twice, names a reviewer that is not configured or has an impossible quorum is `stalled`. A misconfigured chain never approves.

## What the declarative form cannot do

A reviewer whose verdict is not visible in the pull request's activity (it must be fetched from the reviewer's own API), or whose request is not a comment or a review request, needs a code implementation of `ExternalReviewer`.
