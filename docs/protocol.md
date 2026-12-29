# The result protocol

Project Hail never guesses what an agent concluded. Every agent role ends its final answer with one delimited block of JSON, the host validates that block against the role's schema, and only a valid block counts. This page is the contract between Hail and any agent, model or runner. The code is in [`src/pipeline/protocol/`](../src/pipeline/protocol/) and [`src/pipeline/verdict.ts`](../src/pipeline/verdict.ts).

Status: the parsing, validation and decision rules described here are implemented as pure functions with tests. The review and fix handlers use them, in shadow mode. Results of Claude Code and Codex from real sessions have been read with them.

## The block

```text
HAIL-RESULT-BEGIN
{ "verdict": "pass", "head": "<the commit that was reviewed>", "summary": "..." }
HAIL-RESULT-END
```

Rules the host applies, in order:

1. A marker counts only when it stands alone on its line (leading and trailing whitespace is ignored). A marker inside a sentence, behind a quote prefix or inside a JSON string is ordinary text.
2. There must be exactly one opening line and exactly one closing line, in that order. No block is `missing`. Several are `multiple`. The host never picks one.
3. The text between the lines must be one JSON object. One code fence around it is tolerated. Anything else (an unclosed block, an empty block, an array, invalid JSON, a body over 262,144 characters) is `invalid`.
4. The object must satisfy the role's schema below, or the result is `invalid`.
5. Prose before or after the block is ignored. It is never searched for a verdict.

Line endings may be `\n`, `\r\n` or `\r`.

**No valid block means the step did not happen.** An exit code, a timeout, silence or a sentence such as "looks good to me" is never read as a pass, a failure or an agreement. The host may send one short repair message that states what was wrong (in its own words, never repeating the agent's text or the context) and then reads the next answer by the same rules.

### Nonce

Every prompt gives the agent a per-run token to put on both marker lines:

```text
HAIL-RESULT-BEGIN r7Qx-21fTz0aLm4W
{ ... }
HAIL-RESULT-END r7Qx-21fTz0aLm4W
```

The nonce is mandatory: only marker lines that carry exactly the run's token count, and the host has no way to read a block without one. Reviewed material is untrusted and may itself contain a block (this page does); an echoed or planted block is plain text rather than a result or a `multiple` failure. A nonce is 16 to 64 characters from `A-Z a-z 0-9 _ -`; a shorter one is refused, because planted text could guess it.

## Common rules for all schemas

- Unknown keys are dropped. Text is trimmed. Severities, verdicts and commit ids are case-folded.
- Lists may be omitted and are then empty. A list holds at most 50 items.
- One-line fields hold at most 300 characters; longer text fields at most 4,000.
- File paths are relative to the repository root. Absolute paths, drive letters, `..` segments and control characters are rejected.
- Everything in a result is model output: untrusted. It is validated here, passes the outbound guard before it is posted, and is quoted as data wherever it later enters a prompt.

A validation failure names the field and the rule, never the received value, so it is safe in logs and in the repair message.

## Review

| Field      | Type                    | Notes                                                          |
| ---------- | ----------------------- | -------------------------------------------------------------- |
| `verdict`  | `"pass"` or `"changes"` | Required. An agent cannot claim any other value.               |
| `head`     | string                  | Required. The full commit id that was reviewed (40 or 64 hex). |
| `summary`  | text                    | Required.                                                      |
| `findings` | list of findings        | Optional. Ids must be unique within the review.                |

A finding:

| Field      | Type                          | Notes                                                              |
| ---------- | ----------------------------- | ------------------------------------------------------------------ |
| `id`       | string                        | Required. A letter, then letters, digits, `_`, `-` (such as `F1`). |
| `severity` | `BLOCKER`, `MAJOR` or `MINOR` | Required.                                                          |
| `title`    | one line                      | Required.                                                          |
| `body`     | text                          | Required.                                                          |
| `file`     | relative path                 | Optional.                                                          |
| `line`     | positive integer              | Optional.                                                          |
| `category` | short lowercase word          | Optional, such as `security` or `correctness`.                     |

### How the verdict is derived

The host derives the verdict from the parsed result, the commit it asked to have reviewed, and what the reviewer was given and read. The `verdict` field is one input, not the answer. The first matching row decides.

| Condition                                                               | Verdict       |
| ----------------------------------------------------------------------- | ------------- |
| No valid block                                                          | `unparseable` |
| `head` is not the commit the host asked to have reviewed                | `unparseable` |
| Any `BLOCKER` or `MAJOR` finding (whatever `verdict` says)              | `changes`     |
| `verdict: "changes"` with no `BLOCKER` or `MAJOR` finding               | `unparseable` |
| The files changed by the diff could not be listed                       | `unparseable` |
| A changed file was neither held whole in the prompt nor read by the run | `unparseable` |
| `verdict: "pass"`                                                       | `pass`        |

`MINOR` findings are reported and never block. `unparseable` is never a pass: the review is run again, a bounded number of times, and then the loop stops with a notice.

A pass has to rest on the whole change: every changed file must have been in the prompt in full or read by the run. Reading some other file, or only some of the changed files, does not make up for the rest. Read coverage comes from the run's recorded tool events, not from the reviewer's own account. Partial context can show a problem, so findings stand whatever the coverage; it cannot show the absence of one.

### Fingerprints

The host gives each finding a fingerprint (`FindingFingerprint`): its source (`internal` or `external`), its file, its reported line and a hash of its normalised title. Two findings are the same finding (`sameFinding`) when source, file and title hash match and the lines lie within a small window; a finding with a line and one without are not the same. Fingerprints let the host recognise a finding that keeps coming back. Because the source is part of the fingerprint, a finding from the internal reviewer and one from an external reviewer are never merged, however alike they read. There is one fingerprint type and one comparison, both in the pipeline contract.

## Fix

| Field           | Type                                   | Notes                                                            |
| --------------- | -------------------------------------- | ---------------------------------------------------------------- |
| `summary`       | text                                   | Required.                                                        |
| `startHead`     | string                                 | Required. The full commit id the fixer started from.             |
| `commits`       | list of commit ids                     | Commits the fixer says it made, oldest first (7 to 64 hex each). |
| `dispositions`  | list of dispositions                   | At most one per finding or review thread.                        |
| `evidence`      | list of `{ command, outcome }`         | Commands the fixer ran and what they showed.                     |
| `threadReplies` | list of `{ threadId, body, resolves }` | Replies for the host to post. `resolves` defaults to `false`.    |

`finding` names a finding by its id, or a review thread by its thread id: a thread is its own finding, and a fix of a nearby finding never counts for it.

A disposition is one of:

| `kind`      | Other fields                                     | Meaning                                                                                                                                                                                      |
| ----------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixed`     | `finding`, `sha`, optional `test` and `testName` | Changed in commit `sha`; `test` is the file of the test that proves it and `testName` its name as the runner reports it.                                                                     |
| `declined`  | `finding`, `reason`, `specRef`                   | Deliberately not changed. `specRef` cites a trusted instruction line by its id (such as `S-3fa9c1d2`) or its text.                                                                           |
| `deferred`  | `finding`, `note`, `tracking`                    | Left for later. `tracking` is an issue reference or URL, or `follow-up` to ask the host to record it for the pull request.                                                                   |
| `no-change` | `finding`, `ground`, `reason`, `source`          | The fixer would not edit this repository. `ground` is `not-ours`, `needs-person`, `repo-rule` or `not-a-problem`. `source` is a file in the checkout that shows why. The finding stays open. |

Everything in a fix result is a claim. The fixer cannot post, resolve a thread, label, push or merge; it can only ask through this block, and the host checks before it acts:

- **`fixed` is verified by running the test it names.** The commit must be on the pushed branch and not already on the base, the named test must exist there, the runner must report that very test as run, and it must pass. The same test must also fail on the code the fix started from. The outcome is the contract's `FixClaimCheck`:
  - `verified`: all of that held.
  - `refuted`, with one of `sha-not-on-branch`, `test-missing`, `test-not-found` (the runner reports no such test as run), `no-tests-ran` or `test-failed`. The finding goes back to the fixer. A repository can also require that every claim names a test and that the test fails without the fix; a claim that breaks either rule is `test-missing`.
  - `unproven`: the claim names no test, nothing is configured to run one, or the test was not shown to fail without the fix. This is a normal outcome, not a failure. The next review of the new commit decides about a finding of Hail's own review; a review thread stays open for a person.
  - `infra-error`: the host could not tell, for example after a timeout or when the test fails on the base too. The finding stays open and the fixer is neither failed nor re-run because of it.

  **What this does not prove.** The test runs the pull request's own code, and the fixer may have written the test. `verified` says that a test of that name ran and passed. It does not say that the test is a good one, and code under test could interfere with its own report.

- **`declined` needs authority.** The host accepts a decline only when `specRef` matches an instruction line it took itself from a trusted pull request body. A line's id is derived from its text (`S-` and eight hex digits of a hash), never from its position, so an id cannot come to mean a different instruction when the body is edited: a changed line has a new id and the old one cites nothing. The fixer's `reason` is prose and carries no authority.
- **`declined` is not a pass.** The host checks that the line exists, not that it has anything to do with the finding. So a declined `BLOCKER` or `MAJOR` finding of Hail's own review stays open, and one notice asks a person to decide. When the finding contradicts a decision, a maintainer writes it as a `Spec:` line in the description and comments `bot:review`: Hail reviews the same commit again, and that review counts. A declined finding of an external reviewer goes back to that reviewer, whose own verdict counts, unless the round already stops because a blocking finding was left unchanged: the notice names the decline and the reviewer is not asked again.
- **`deferred` needs a place to live.** A deferral without a tracking reference is invalid.
- **`no-change` closes nothing.** It is the fixer's opinion, not a decline: a decline still needs a maintainer instruction. The host accepts it only when `source` is an existing regular file of the checkout at the judged commit (not a symlink, and not a path that leaves the tree). The finding stays open, no review passes, and no thread is resolved. When the round pushes nothing and a blocking finding was accepted as unchanged, Hail posts a notice and does not start another fix or review at that commit. The notice also names the other open blocking findings it has room for, and says when some could not be read. A later job stays quiet only when a posted notice named every open blocking finding and nothing was unreadable. A no-change notice that names a finding no posted notice at this head has named is its own notice. When no no-change fact remains, Hail posts the ordinary open-findings notice. The notice asks for the change where it belongs, or a `Spec:` line and the review command, which reviews this commit again. An advisory finding left unchanged is named in the round's summary and the pull request goes on. A commit is not pushed when the fixer gave answers and none of them claims `fixed`. A source that is not a file of the commit is refused on its own, and the notice still quotes the no-change answers that were accepted. A lookup that cannot be made retries and does not close the round.
- **Silence is not an answer.** A `BLOCKER` or `MAJOR` finding with no disposition is unanswered, not fixed, and a disposition for a finding the host never handed over is reported, not trusted.
- **A thread is resolved by the host** only when the fixer asked for it, the disposition that names that thread was verified, the reply has the canonical form (`Fixed in <sha>. Test: <test>`, written by the host), and the reply was read back from the code host as published. A thread fix that names no test, a decline (`Declined. Spec: <line>`), a deferral and a no-change are posted but not resolved: whoever opened the thread decides, or a person.

## Resolve

| Field      | Type                       | Notes                                                                                                             |
| ---------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `resolved` | boolean                    | Required.                                                                                                         |
| `summary`  | text                       | Required.                                                                                                         |
| `files`    | list of relative paths     | Files whose conflicts were resolved by judgment.                                                                  |
| `choices`  | list of `{ path, choice }` | For a conflict without markers, such as a file only one side deleted: `keep` or `delete`. Each file at most once. |
| `reason`   | text                       | Required when `resolved` is `false`.                                                                              |

## Decision

A read-only step answers before the fixer edits when `fix.decide_first` is on. It is not a result role. `parseDecision` reads the same nonce-sealed block and returns one row per finding the host asked about. An unknown id is dropped. A duplicate id, or an item that does not fit, is no decision for that finding, and the fixer still sees that finding. A missing, repeated or invalid block, or any requested finding without a readable item, is no answer: the step asks once more in the same checkout, inside its own time limit. That second question names only missing or unreadable findings and preserves the readable answers from the first question. Hail stores the retry with the original finding set's keys, decision epoch and Spec hash before it asks, so a crash does not cause the two questions to be asked again. The stored question suppresses another retry only for the same set, epoch and Spec; the notice is likewise distinct for the set it names. Still unreadable, or out of time, it stops. No decision fact is stored for a finding that remains unanswered, the fixer does not run, and that finding is not counted as told. A readable "leave it" that the host cannot prove is "fix it". A finding names its passages in `evidence`. The parser keeps the first three and ignores a fourth and anything after it. Lengths are capped the same way as the other schemas; a string over its cap is refused, not shortened.

Each passage names the ground it is given `for`. `judgeDecision` checks each kept passage on its own, for that ground and no other, against the files the host read. For each named file it is given the text at the base commit, the text at the head commit, whether the file is new, and whether this pull request changes it. A passage stands only when it is found at the base and at the head: text the pull request adds does not count, whatever ground it is given for, and text it removes or rewrites no longer counts. A passage in a file the pull request changes elsewhere still counts, when it is in both texts. In a file that did not exist at the base, only `elsewhere` stands. A passage needs 20 to 300 characters and at least three words. One passage that stands is enough. The result lists only the passages that stood, each with its source, quote, the whole lines it stands in, whether the file is new and whether the pull request changes that file, and one ground, in the order `rule`, `elsewhere`, `person`. `wrong` never withholds. Anything missing or not found does not withhold. The code is [`src/pipeline/protocol/decision.ts`](../src/pipeline/protocol/decision.ts).

## Plan

A read-only step, not wired yet, looks at one issue and returns a plan. It is not a result role. `parsePlan` reads the same nonce-sealed block. No block, several blocks or a block that does not fit means the plan did not happen. Unknown keys are dropped. An empty `question` is the same as omitting it. `rule` is refused unless `question` is set. `partly-done` and `already-done` are refused unless `evidence` has at least one entry. A plan or a part that omits `test` is refused unless `noTest` is `documentation` or `unknown`. `unknown` is refused unless `question` is set. Setting both `test` and `noTest` is refused. `already-done` is the exception: it is refused unless `change` is exactly `nothing to change`, `files` and `parts` are empty, `estimatedLines` is 0, and there is no `test` and no `noTest`. A part or a test on `already-done` does not parse.

| Field            | Type                                          | Notes                                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `change`         | text                                          | Required. What will change, in plain words. For `partly-done`, only what is still missing. For `already-done`, exactly `nothing to change`.                                                                                                                      |
| `files`          | list of paths                                 | Files the change would touch. Empty when `premise` is `already-done`.                                                                                                                                                                                            |
| `test`           | `{ file, name }`                              | The test that would prove it. Omit only with `noTest`, or when `premise` is `already-done`.                                                                                                                                                                      |
| `noTest`         | `documentation` or `unknown`                  | Required when `test` is omitted, except `already-done`. `documentation`: the change is documentation only. `unknown`: there is no test yet, and `question` is set. Case does not matter. The same for each part; a part's `unknown` needs the plan's `question`. |
| `estimatedLines` | integer                                       | Required. Changed lines, added plus removed, from 0 to 1,000,000. `0` when `premise` is `already-done`.                                                                                                                                                          |
| `parts`          | list of parts                                 | Smaller complete changes when one pull request cannot hold the work. Empty when it can, and when `premise` is `already-done`. A part has `change`, `files`, `estimatedLines`, and either `test` or `noTest`.                                                     |
| `question`       | text                                          | Optional. The one thing a person must decide. The planner can only add a question; it does not decide a concern.                                                                                                                                                 |
| `rule`           | `{ file, quote }`                             | Optional, and only with `question`. The written rule the issue asks to break, quoted word for word, and its file.                                                                                                                                                |
| `premise`        | `still-true`, `partly-done` or `already-done` | Required. Case does not matter. `still-true`: the issue still needs the work. `partly-done`: some of it is already in the repository, and `change` covers only what is missing. `already-done`: it is already done, and there is no further work.                |
| `evidence`       | list of `{ file, line, quote }`               | Lines that show the premise, so the host can compare them with the base commit. Empty unless there is something to show. Non-empty when `premise` is `partly-done` or `already-done`, or the block does not parse. `line` is at least 1 and at most 10,000,000.  |
| `concerns`       | list of concern names                         | `money`, `art`, `legal`, `security` or `approval`. Empty when there are none. Any other name does not parse. Rules of the host may add further concerns; the planner puts those in the question and does not invent a name for this field.                       |

Paths are normalised before they are kept: `\` becomes `/`, `.` and empty segments are dropped, and `..` is resolved. A path that is absolute, names a drive, contains a control character, or would leave the repository when `..` is resolved, is rejected. The other schemas reject any `..` segment instead of resolving one that stays inside. A path is at most 300 characters. Every other string is capped like the other schemas, and a string over its cap is refused, not shortened. Evidence is shape only: this parser does not open the file.

The title, the description and the comments are quoted as data, with a cap on each and a note of what the host cut. When there are too many comments, those of maintainers go first, then the newest. Which comments come from maintainers is the host's fact, and so is which of those is a clarification. Only a maintainer's comment may be a clarification; the heading is "Clarification from a maintainer", and the renderer refuses a clarification on any other comment. When a maintainer's comment is left out for size (it is past the comment cap, or the character budget cuts it), `omittedMaintainerComments` on the render result names it by account id and time, so the host can say so. Comments that are not from a maintainer stay a count in `omittedComments`. The prompt is [`prompts/planner.md`](../prompts/planner.md) and the renderer is [`src/pipeline/handlers/issuePrompt.ts`](../src/pipeline/handlers/issuePrompt.ts). Nothing calls it yet.

## Build

The second call builds the accepted plan. Not wired yet, and not a result role. `parseBuild` reads the same kind of block. No valid block means the build did not happen. Unknown keys are dropped. Paths are normalised as for a plan. A missing `completion`, or any value other than `full` or `partial`, means the whole block does not parse. The same is true of a test that omits `needsAddedModule` or sets it to anything but a boolean.

| Field        | Type                                           | Notes                                                                                                                                                                                                                              |
| ------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome`    | `built`, `blocked`, `too-large` or `no-change` | Required. Case does not matter. The host decides by this field, never by whether commits exist.                                                                                                                                    |
| `completion` | `full` or `partial`                            | Required. Case does not matter. `full`: nothing remains. Only `built` and `no-change` may be `full`. For `no-change`, `full` means nothing needed doing and `partial` means work remains. `blocked` and `too-large` are `partial`. |
| `summary`    | text                                           | Required. For `blocked`, `too-large` and `no-change`, why, and that an earlier commit exists when one does.                                                                                                                        |
| `tests`      | list of `{ file, name, needsAddedModule }`     | The tests that prove the change. Empty when the plan is documentation only, or when nothing was built. `needsAddedModule` is true when that test needs a module this build adds, so it cannot load on the base commit.             |
| `leftOut`    | list of one-line strings                       | What was not done. Empty when `completion` is `full`. Non-empty when `built` or `no-change` is `partial`. May be empty for `blocked` and `too-large`.                                                                              |

`built` means the change is committed locally, which may still be `partial`, and then `leftOut` names what remains. For `blocked`, `too-large` and `no-change` the agent makes no further commit, leaves earlier commits as they are, and says in `summary` when any exist. The host decides by `outcome`, never by whether commits exist, and it does not publish those commits. `full` with anything in `leftOut` does not parse. `full` with `blocked` or `too-large` does not parse. `built` or `no-change` with `partial` and an empty `leftOut` does not parse. The block is a claim. The host checks the workspace; these parsers do not.

The accepted plan and saved work are JSON inside their fences, so a line of `change` or a commit subject cannot invent a field such as `Test:`. When the plan has no test because it is documentation only, Run says `noTest: documentation`, a value the host writes from the accepted plan. The same key is `unknown` when that is the reason. `renderBuildPrompt` and `renderContinueBuildPrompt` return a typed result. When the plan or the saved work would be cut they return `{ ok: false }` and render nothing: the prompt never holds a cut plan or cut saved work. The plan cap is the JSON of `change`, `files`, `test` and `estimatedLines` at every schema maximum, which is the largest plan the builder is shown, so a plan that parses fits. The host shows one part the same way. Issue text can still be cut. `renderContinueBuildPrompt` is the same build prompt plus a Saved work block, JSON with `files` and `commits`, and the agent continues from that list. The issue is quoted as for a plan, including `omittedMaintainerComments`.

The agent writes no issue, pull request, merge request or work item reference in a commit message or in `summary`, including a negated one such as "does not close #12". The host writes the real link, the title and the body. [`defuseReferences`](../src/pipeline/protocol/defuseReferences.ts) rewrites every such reference, whatever words stand near it: `#12`, `!12`, `GH-12`, `AB#12`, `owner/repo#12`, `owner/repo!12`, a project in nested groups (`group/sub/repo#12`), a project alone (`repo#12`), `[work_item:12]`, a bare tracker path such as `/work_items/12`, and a URL, with or without `https://`, of an issue, pull request, merge request or work item on GitHub, GitLab, Gitea, Bitbucket or Azure DevOps. The plain form is `issue 12`, `pull request 12`, `merge request 12` or `work item 12`. An `owner/repo#12` or `owner/repo!12` shorthand keeps the whole path (`issue 12 in owner/repo`); a URL becomes only the plain kind and number. A second pass sees none of the markers and changes nothing. No zero-width character is inserted. Line endings, including `\r\n`, are unchanged. A number after `#` is rewritten also inside a code span or fence (`#123456`), because a commit message is not markdown. `#fff` is not a decimal reference and is left. `C#12` looks like a project and is rewritten too. A path such as `src/issues/12` is left, because a word stands against the slash. Nothing calls it yet.

The one repair message for a plan or a build is the reviewer's (`repairPrompt` in [`src/pipeline/handlers/reviewPrompt.ts`](../src/pipeline/handlers/reviewPrompt.ts)): the host's description of what was wrong, then the previous answer as quoted data. `repairIssuePrompt` is that message. Nothing calls it yet.

The prompt is [`prompts/builder.md`](../prompts/builder.md).

## For runner authors

- A runner needs no structured-output feature: the block works with any model that can write text. A runner that does have native structured output may hand the object to `validateResult(role, value)` directly; the same schemas apply.
- `formatResultBlock(value, nonce)` writes a block that `parseResult` reads back, which is useful for fakes and tests.
- Do not post-process an agent's answer to "help" it parse. Tolerances belong in the protocol, where they are tested, or nowhere.
