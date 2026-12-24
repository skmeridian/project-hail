# External reviewers

Project Hail (HAIL: Human AI Loop) can ask one or more external reviewers for a second opinion after its own review has passed. An external reviewer is anything that reviews a pull request outside Hail's own agent run and answers on the pull request: a hosted review service, a person or team, a required check.

Status: pre-alpha. The reviewer logic described here is implemented and unit-tested as pure functions. The pipeline step that calls it (`run.external-review`) and the configuration loader do not exist yet, so nothing on this page can be switched on today.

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

| Verdict    | Meaning                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------- |
| `approved` | An all-clear for the head commit. Records whether it was bound by `commit` or by `time`. |
| `changes`  | Findings at the head, as pointers (`FindingRef`) for the fixer to answer.                |
| `declined` | The reviewer answered, but no review happened. Carries a reason and whether to retry.    |
| `pending`  | The reviewer acknowledged the request and is still working.                              |
| `none`     | Nothing since the request.                                                               |

Only `approved` lets a pull request move on. Nothing else is ever read as a pass: not silence, not a timeout, not an answer Hail does not recognise.

## Commit binding

A review binds to a commit. An approval counts only for the head it names.

- **Commit binding (default).** The reviewer's answer names the commit it read, and that commit is the current head. Reviewers often abbreviate, so a prefix of at least seven hexadecimal digits is accepted. An approval that names a different commit is not an approval of this one.
- **Time binding (opt-in).** Some reviewers do not say which commit they read. With `allowTimeBoundApproval` set, an approval that names no commit is accepted when it was posted strictly after the head was pushed and the push time is known. This is weaker (the reviewer may have read an earlier commit), so it is never the default, and it never overrides an answer that names a different commit.

A reviewer definition under which no approval could ever bind is refused when it is loaded.

## The comment-summoned reviewer

Most hosted reviewers can be described by data: which accounts they post as, how they are asked, and which phrases mean what. `createCommentSummonedReviewer` builds a reviewer from such a definition.

| Field                             | Meaning                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| `actors`                          | Accounts whose activity is the reviewer's. Compared without case and without a `[bot]` suffix. |
| `summon.comment`                  | Comment posted to ask for a review, exactly as written, with nothing added.                    |
| `summon.requestReview`            | Accounts to request a review from, where the forge supports it.                                |
| `approved.in`                     | Where an approval may appear: `comment`, `review` or both.                                     |
| `approved.match`                  | Pattern that means all-clear.                                                                  |
| `approved.commit`                 | Pattern whose first capture group is the commit the reviewer read.                             |
| `approved.commitFromReview`       | Accept the commit the forge recorded on a review when the text names none.                     |
| `changes.unresolvedThreads`       | Open, current review threads by the reviewer are findings.                                     |
| `changes.changesRequestedReviews` | A "changes requested" review by the reviewer is a finding.                                     |
| `changes.match`                   | Optional pattern that means findings were raised.                                              |
| `declined[]`                      | Patterns that mean no review happened, each with a host-written reason and `retryable`.        |
| `pending.match`                   | Pattern that means "still working".                                                            |
| `unrecognised`                    | What an answer matching nothing means: `declined` (default, retryable) or `pending`.           |
| `policy`                          | Summon budget, silence window, summon identity, and the two opt-ins described on this page.    |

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
