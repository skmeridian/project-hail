# 0008. A builder: from an issue to a pull request

- Status: Accepted
- Date: 2026-12-25
- Accepted: 2026-12-28 by the owner

## Context

Project Hail acts only on pull requests that already exist. [ADR 0001](0001-name-and-scope.md) names a builder for v0.2: an agent that turns an issue into a pull request. This record decides the rules. The pure decisions are in the tree and nothing calls them. A website, and the roles `plan` and `build`, are planned and are not built.

A builder starts from text anyone may have written, it creates work instead of finishing it, and a wrong start is large. A repository chooses its own stages.

## Decision

### Who may start

Building is off until a repository sets `build.enabled`. The opt-in is the build label (default `bot:build`), set by a maintainer. An operator counts as a maintainer. The label is never the pull request's opt-in label, and the two must differ. There is no command in its place. Who applied it is read by account id. If that cannot be read, or anybody else set it, nothing starts.

Consent is read again before the agent starts, before the push and before the pull request is created. Removing the label stops the build at the next of these. The author's role does not matter. The opt-in binds to a digest of the title and the body. The host reads the complete title and body edit history. An edit at or after the label time by anyone other than a maintainer means `needs-label` if the current title and body no longer match the approved digest; equal timestamps count as after. Restoring the exact approved text restores consent because that approved digest is what gets built. An unreadable history is unreadable consent. A stored build is bound to its planned text digest: a maintainer edit after planning makes a fresh plan, or stops an already stored build with a notice asking for the label again. After a split a maintainer edit of the parent changes nothing: the parts have texts of their own and go on, and removing the label stops them.

The label opts in to the build and to splitting it. That opt-in covers the child issues, and the host records that maintainer for each part. That recorded maintainer is judged for each child. Removing the parent label stops children that have no pull request, with one notice on the parent; an open child pull request continues under its own label. Closing the parent issue has the same effect: children without a pull request stop with one notice on the parent, while children with an open pull request go on. Before a child push, the parent's label, recorded maintainer and complete edit-history ruling must still stand; otherwise that child is not published. Each part is created with its own marker first, so a crash cannot create it twice. Hail opens no issue for work it left unfinished.

### Issue text is data

Title, description and comments go into the prompt only inside quoted data blocks, with a length limit and a note of what was cut. A comment is an instruction only when a maintainer wrote it and a maintainer was its last editor; an unreadable last editor makes it data. Maintainer comments left out of the brief are named. Any other comment is data. Other instructions come only from the prompt template.

Agent text never holds a live reference to an issue. The host writes the only one. Raw output is never published. The builder has the write profile inside its own workspace, no code-host credentials and no ambient environment. A `prompt-only` runner is refused. Issue text never reaches a branch name, a commit message, a shell command or a path. The branch name comes from the issue number.

### The plan

The first model call is read-only. It returns what will change, which files, which test will prove it, an estimate, a premise (`still-true`, `partly-done` or `already-done`) and any question. The plan field is `test` (`file` and `name`); if omitted, `noTest` is `documentation` or `unknown`, and `unknown` also needs a question. The result field is `tests` (a list of `file`, `name` and `needsAddedModule`). Its `outcome` is `built`, `blocked`, `too-large` or `no-change`, and its `completion` is `full` or `partial`. These are the exact field names and values in the protocol. For `already-done` and `partly-done`, the premise's evidence is a file, a line and a quoted line, checked at the base commit. `still-true` needs no evidence.

| The plan says                                                                     | The host does                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Already done, and the evidence holds                                              | One comment, and no build. A person closes the issue. Evidence that does not hold is a question.                                                                                                              |
| It fits in `build.max_share` of `limits.pr` (default `0.5`, three decimal places) | The build starts, unless a person must approve the plan. The rest of the limit is room for fixes.                                                                                                             |
| It is larger                                                                      | `build.oversized` (default `split`) makes linked child issues and builds them in order, each after the previous one is merged. A part is never split again. `ask` asks first. `propose` only posts the parts. |
| Unclear, contradictory, or it has its own question                                | A clarification and a new plan. Approval never answers this.                                                                                                                                                  |
| Needs money, art or another approval                                              | A question unless this exact plan was approved.                                                                                                                                                               |
| A protected or risky path, or an unreadable answer about one                      | Stops with one notice.                                                                                                                                                                                        |

`build.plan_approval` (default `never`) can require approval of every plan that fits, or only when the issue has one of its labels. An unclear or contradictory issue, or an open question in the plan, always needs an answer, whatever this setting is. Approval does not replace a split.

`build.ask_first` names labels, paths and words. The default paths are sign-in, an `auth` file, secrets (a name containing `secret` included), payment, database migrations and CI. Paths are matched without regard to case. The agent may add a question and may not remove one. On the plan a concern is a question. A maintainer approves exactly this plan by digest. This answers `needsApproval`, `ask` for a split, and concerns recorded as kind and text; it does not answer an open question in the plan. Unreadable approval is no approval. An approved plan is stored and built as written, without planning again. After the build, only a concern that the approved plan did not already have holds the pull request. Approval records the full concern list separately from its shortened notice display. Long paths are stored by SHA-256 with shortened display text. An unread concern cannot be approved and voids only its own entry; it remains a question.

A split needs at least two parts and at most `build.max_parts` (default 5). Each part must fit in the same share. A part that is still too large is a question, never another split. A part whose plan says `already-done` with holding evidence, or whose build ended `no-change` and `full`, becomes `nothing left to do` and counts as done. A part waits for the earlier part's pull request, read from our own rows, and does not block the issues behind it; a part with nothing left to do ends that wait. When the base moves, a plan is kept when its evidence and named files are unchanged, whether or not approval was required. Otherwise it is planned again at most `build.max_replans` times per round (default 2, from 0 to 10). After the limit, the build runs against the base of the last plan and the check before push handles the move. An approval is recognized only when the recorded approval names the exact plan digest. An approved plan whose evidence or named files changed needs fresh approval, with a notice saying what changed. Unreadable evidence or files require planning again until the replan limit is reached. A part that fails, or is closed without a merge, stops the rest with one notice. A split posts a comment unless `build.split_notice` is `none`. Asking always asks, whatever that notice is.

The host measures the real diff before the push. Over the limit, nothing is pushed. The work is preserved, and one notice says so.

### Commits of a run that did not end as `built`

The outcome is `built`, `blocked`, `too-large` or `no-change`. The host goes by that word only, never by whether commits exist.

- `built`: the commits may be published, through the checks below.
- `blocked`, `too-large` or `no-change`: the commits are never published. Saved work is continued once when that reason is gone. For `blocked` and `too-large`, otherwise it is kept until a new issue round starts, the issue closes or `retention.preserved_work` expires, whichever comes first; unread lifecycle facts keep it. `no-change` saved work is released when it cannot be continued.

No valid result block means the build did not happen. An exit code is never success. Uncommitted work from an attempt that produced no result is a different thing: it is resumed at most `build.attempts` (default 2) times, and each resume counts as an attempt.

### Before the push

The host reads again: the label, full edit-history ruling, parent opt-in for a child, issue-open and repository-enabled state, cancellation, any hold, the open pull request count and the base. Unread facts wait and are read again; after `build.unread_wait` (default 1h, from 5m to 24h), one notice names the fact that could not be read. Nothing is published while any fact is unread. The count excludes this build; a stored build waiting for a place counts only when starting a new build. Host-listed and locally stored pull requests are deduplicated by number. A stored build is never built again.

- At `build.max_open_prs` (default 3) the stored build waits. After `build.place_notice_after` (default `2h`) from the start of the wait, one notice is posted; it keeps waiting and does not take the one-build slot. A hold at push also makes a stored build wait. A place is checked before a moved base, so waiting does not use a recheck.
- For this check, the base counts as moved only when a file the build changed, or the check configuration, changed on it. The stored build is checked again up to `build.max_rechecks` (default 2). At that limit it is published when it still merges cleanly; CI and the review judge the rest. The open-pull-request cap still applies. When it does not merge cleanly, it stops with one notice.
- A build that changes nothing is `no-change`: one notice, it is not published, and a person is asked to close the issue.

The host pushes a new branch only. It refuses the default branch, any protected branch, and a push when protected branches cannot be read. The pull request is ready for review where a review is required, and a draft otherwise. An unreadable answer stays a draft. The title, description and the only issue reference are the host's. The agent's summary is quoted, through the outbound guard. The host records the pull request against the issue before creating it, so a crash cannot create two.

### What `full` allows

The host writes a closing line only when the outcome is `built`, nothing was left out, and the completion is the word `full`. A partial completion, or one that is missing, timed out or crashed, refers to the issue and does not close it. For the parent of a split, every other part is done when its pull request has merged or it has nothing left to do. The last part's own pull request carries the line, so that part does not already have to have merged. A `no-change` result never writes a closing line. A `no-change` result with `full` completion marks that split part as nothing left to do; partial completion, `blocked` and `too-large` stop later parts with one notice. When the last part is `nothing left to do`, one comment says all parts are done and a person closes the parent. Every part must have `full` completion and leave nothing out for a parent closing line.

### Proof

An assertion that failed on the base and passes on the head is proof. A load failure, a missing import, a timeout or zero tests is not, except a missing module the build itself adds when the test then passes. `cannot-run` on one side does not hide a failed result on the other: a head that fails is not proven. What cannot run here, and did not fail, is left to CI and is not a pass.

Documentation, tests, CI, and a dependency update approved as exactly that patch do not need this. The class comes only from the paths. Markdown and image files are documentation anywhere. Plain text files below `docs/` are documentation; the folder does not make other file types documentation. README/CHANGELOG/LICENSE/NOTICE/AUTHORS-like `.txt` files are also documentation. `CMakeLists.txt`, `requirements*.txt`, `constraints.txt`, and `robots.txt` are not documentation. `build.never_documentation` (default `**/prompts/**`, agent instruction files and rule folders) names paths that are never documentation, whatever their file type; the default also excludes `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `SKILL.md`, `.cursorrules`, `.github/copilot-instructions.md`, everything under `.claude/` and `.cursor/rules/`, in any folder and letter case. A Markdown prompt is an instruction to an agent and needs proof like code. Documentation is neutral beside another exempt class, so tests and documentation count as tests, CI and documentation as CI, and a dependency and documentation as a dependency.

### One at a time, and which issue is next

One builder per issue. The issue's thread key must not collide with a pull request's. One build at a time per repository, under `build.max_open_prs`. An unreadable count starts nothing. A held or waiting issue does not take the slot, and it says why. Every failed attempt counts toward `build.attempts` in total, and the same failure twice in a row also stops; alternation cannot retry forever. A cancel stops the build and frees the slot. A second opt-in of an issue that already has an open pull request stops and says so, naming the pull request. An unread answer waits.

Each new opt-in, which is a new label time after a finished or stopped build, starts a new round. The round is stored, is part of the branch name and the marker from the second round on, and starts with fresh attempts and failures; the numbers of earlier pull requests stay in the row for notices. A pull request of an earlier round is not the pull request of this build. When a row was deleted by retention, the first round of its successor is one above the highest round found on the host, in branches or in markers of pull requests by Hail's own account; when that cannot be read, it waits.

A person's manual order is first (next, a position, or not now). A later website writes it and is not built. Then the top label, then `build.order.priorities` (default `P0`, `P1`, `P2`, `P3`), then the bug label (default `bug`), then the longest waiting, which is when the maintainer set the label, then the issue number. A label counts only when a maintainer applied it. An issue waiting on another issue, or on a part's pull request, is not startable, and the reason names that issue. A held issue is not startable and does not block the ones behind it. A circle is not startable.

### When a person is asked

A person is asked when the plan has a question, is unclear, contradicts itself, or needs money, art or another approval; when it is too big and `build.oversized` is `ask`; when `build.plan_approval` requires it; when a part is still too big to split; or when `build.ask_first` names a concern this plan's approval does not already cover. A protected path is not a question. It stops.

### When it stops

It stops when consent is gone or cannot be read, the digest no longer matches, the issue is held, a pull request already exists, a protected path is touched, the diff is over the limit, the same failure happens twice in a row, the total attempt limit is reached, a person cancels, a part fails or is closed without a merge, or `build.max_rechecks` is reached and the build does not merge cleanly. Anything unreadable stops or waits. It is never treated as a pass.

### What is never published

Raw output. A live reference to an issue written by the agent: the host writes the only one. The commits of a run that did not end as `built`. A build over the size limit. A build that does not merge cleanly once `build.max_rechecks` is reached. A push to the default branch or a protected branch.

### Budgets, and what is coded

A build has its own budget and time limit, reserved before the agent starts. Repository and installation budgets apply on top. An attempt that ends without a result counts toward `build.attempts`. The host's checks have their own time limit, and a check that runs out is not a pass. A failed attempt always increments the total, in addition to stopping on the same failure twice in a row. Cost is added to the pull request the build created. Each stop posts one notice: what stopped, why, and what a person can do.

Coded: consent, trust, quoting, the premise, size, concerns, order, the branch, the checks, the proof, the check before the push, what a run may publish, the closing line, the push, the pull request text, linking, notices and budgets. The plan and result schemas and the planner and builder prompts are also in the tree. A model writes the plan and the change. Nothing calls these rules yet.

The pull request then enters the repository's process. The host puts that pull request's own opt-in label on it and records which maintainer opted the issue in. Both must hold. A label Hail set is not consent. `review.distinct_from_fixer` applies as it does for the fixer. Where no review is required, a person merges, and the pull request stays a draft.

### Implementation clarifications (2026-12-28)

- Issue job keys use the immutable repository id in an `issue:` namespace, so issue and pull request numbers cannot collide and a repository rename keeps the same issue key. The job carries the key the queue knows the repository by, so limits per repository, left-out repositories and turns count issues and pull requests together.
- A repository has at most one `planning` row, enforced by a partial unique index. Row changes remain revision compare-and-set operations; `ready` and `split` rows are retained while their work is active.
- A plan digest covers the normalized answer, base commit, issue-text digest and round. The stored digest is not recomputed when a base moves. Plans are numbered over all rounds of an issue, so an approval never names a plan that was made after it.
- Parts of earlier rounds stay in the list of a split issue and are never created again; new parts continue the numbering.

### Other code hosts

| Code host      | Issues                                       | Opt-in                             | Open point                                                                                            |
| -------------- | -------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| GitHub         | Yes. One number sequence with pull requests. | Label, with who applied it.        | Issue reads, issue events and pull request creation.                                                  |
| GitLab         | Yes, with their own numbers.                 | Label, with who applied it.        | The thread key must say "issue". Who applied a label has to be checked in the vendor's documentation. |
| Gitea, Forgejo | Yes. Pull requests share the issue routes.   | Label, from the timeline.          | The same work as GitHub.                                                                              |
| Azure DevOps   | Work items, not issues in the repository.    | A tag or a state.                  | The repository must be named, because work items belong to a project.                                 |
| Bitbucket      | Not in the adapter.                          | A command, where a tracker exists. | A separate issue product would be a later source.                                                     |

Where issues come from is its own interface, one capability per code host. Switching the builder on without that capability fails to load.

### The smallest first version

GitHub, off until a repository switches it on: the label, the plan, the split with its child issues, the order, one build at a time per repository, at most `build.max_open_prs` open pull requests, creating the pull request with its opt-in label, `build.attempts`, and one notice per stop. Choosing work across repositories and any other code host are not in this version.

### Planned, and not built

One read-only status source. A website to look at it, to change the settings this record checks, and to change the manual order. The roles `plan` and `build`. None of these exist.

## Consequences

- The builder ends where the pull request loop begins, so every mix of stages works after it.
- Still needed, and not built: an issue thread key, issue events, an issue source per code host, pull request creation, and handlers that call the pure rules. The bot needs permission to read and comment on issues.
- The plan is one extra model call, to avoid building the wrong thing.
- A repository with only a builder and a fixer has the tests and the person who merges. Where no review is required, the pull request stays a draft.
- The `build` settings are accepted. Nothing acts on them.

## Questions

1. **Answered.** The pull request is ready for review where a review is required, and a draft otherwise. An unreadable answer stays a draft.
2. **Answered.** A named test fails on the base and passes on the head, except documentation (by file type), tests, CI, and a dependency update approved as exactly that patch. Documentation beside one of those counts as that class. A failed result is not hidden by `cannot-run` on the other side.
3. **Open.** Which source of issues comes second, after GitHub?
