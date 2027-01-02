# Working notes

## 2027-01-02: First findings of a clean installation in WSL

- `hail doctor` never showed `read` for a GitHub App, so step 10 of the guide could not pass without an unlisted warning. It now compares all permissions of the installation with the permission sets in `GITHUB_TOKEN_PERMISSIONS`.
- WSL 3.0.5 registers `WSLInterop` at every start of its virtual machine, whatever `/etc/wsl.conf` says. `hail-wsl-interop.service` turns it off, and the start check also reads `[interop] enabled` from `/etc/wsl.conf`, because `/init` can be called without the starter. Tried in WSL 3.0.5 with a real Windows program, before and after a restart: neither a direct start nor `/init` reached Windows.

## 2026-12-30: Encrypted backup copy

- Wired `backup-copy.mjs` after a successful systemd dump. `hail doctor` checks its local record, copied dump timestamp and sign-in certificate expiry, including in quick runs when configured. The Azure path has only been tested against an invented server; it has never been run against Azure.

## 2026-12-30: Chat apps connect through exact addresses only

- The return addresses of Gemini, and some of ChatGPT, contain a project or connector that anybody can make, so none of them is built in. The operator lists exact ones in `HAIL_WEBSITE_APP_ADDRESSES`; the log event `site.app.refused` names the address that an app asked for. Not yet seen with a real Gemini.

## 2026-12-30: Doctor alerts on work with no next step

- New check `stuck` of `hail doctor`, also with `--quick`, so the watcher tells it. It counts what the status calls stuck, and what waits for nobody, once it is older than `jobs.stuck_after` (default `1d`). It leaves out: issues in the line, split issues, issues with a pull request, "not now", work with a stored later look, and repositories that are not live. At most five are named.

## 2026-12-30: Local status sites can hand over signed requests

- Migration 264 stores the text shown for a local request. `hail_site.keep_here` applies queue and account limits, and `asked_here` exposes only requests that include that text to `hail_publisher`. The regular task accepts messages from either configured website origin. Settled changes are retained 365 days, covering the view's 30-day window.
- `hail site` offers the pages for settings and the order. The people who may change something come from the readers of the site that asks, and `site.changes` also runs without a site at Cloudflare. It reads the settings file once at its start, so restart it after an edit. Tried from the form to the stored row with a real Postgres; GitHub was invented.

## 2026-12-29: After a restore Hail looks before it writes

- Migration 263: `installation.server` and `restored_at`. `mayHaveForgotten` compares the server, the database and the timeline at the start of every process that composes a worker. For 90 days `runOnce` asks the probe of a write also when it has no row. `requireAbsent` returns at once without a row.
- `test/e2e/restored.dbtest.ts` puts an older state back after a write. All nine writes were tried once by hand; three stay in the test. Not tried: a real `pg_dump` and `pg_restore` with a worker after it.

## 2026-12-29: The setup guide covers the website

- Step 15 of `docs/setup.md`. Its database commands, the start of `hail site`, the check of the settings, making the key and building the upload were run by hand on one computer against an empty Postgres 17 container. Not run: systemd, GitHub sign-in, Cloudflare, and sending a report to a real site.

---

## 2026-12-29: People change an issue or pull request's place in line

- A person who may change a repository can set one unfinished issue or pull request next, at a position, not now, or back to the automatic order. The page carries the order it showed and refuses a stale submission; Hail checks it again. It works also while the settings of the website are refused.
- History shows an order and offers undo only while the latest applied order still matches an unfinished item in the report.

## 2026-12-29: What happened to an issue or pull request

- The page of one issue or pull request lists what happened with times: asked for, looked at for a plan, built, reviews, merged or closed. When a plan was approved and when the pull request was opened have no time of their own on record, so they are missing there.

## 2026-12-29: Branches that builds left behind

- `build.left-branches` runs every hour where Hail may write. The saved commit is the proof that a branch is Hail's own: it left the machine only by Hail's push. What became of each branch is the effect `build.left-branch`.

## 2026-12-29: People change settings on the website

- `src/web/settingRoutes.ts` holds the four addresses. What a person saw travels in the page itself, signed for that session and good for ten minutes; confirming uses it once. The site signs the change and keeps it until Hail fetches it with the next report. Nothing of it has run at Cloudflare.

## 2026-12-29: Status reports describe website settings and change outcomes

- `src/cli/compose/siteFacts.ts` builds the block `changes` of the report, only with `website.changes.enabled`. A block that the website would refuse is left out and named, so the report itself always goes.
- The site hands a change out until a report says that Hail has it, for one hour at most, and keeps it for 30 days as the history. Not tried at Cloudflare.

## 2026-12-29: Optional visual approval rule

- `visual-approval` is off by default. It asks for the approval of the exact head, and with `check` only after that check has succeeded there. A later wish: keep the approval over a commit that touches no such file.

## 2026-12-29: The place in the issue line is stored and told

- A live look saves the places of all issues that could start, each time it read the rank of every one of them. That is when it chooses what comes next, so the places age while an issue is worked on. After the upgrade `reader.sql` has to be run once more.

## 2026-12-29: Signed website changes can travel with a status report

- The site returns up to 20 waiting messages with an accepted report; the sender checks only their outer form and hands them over through `hail_site.keep` using the `hail_publisher` role. The Cloudflare switch is `HAIL_WEBSITE_CHANGES=on`.
- Durable Object rows expire after 24 hours. No website page creates changes yet, and this transport has not been tried on Cloudflare.

## 2026-12-29: The status site has a health page

- `/health` shows the worker and shared health facts in plain words, links back to the start page, and says when health was not included in a report.
- It uses the same worker sentence as the start page and the existing site session, freshness and response protections.

A dated working log for maintainers and AI coding agents. Agents start each session without memory; this file is where the current state lives.

**How to use it**

- Read the newest entry before starting work.
- Add a new entry at the top when you finish something that changes the project's state. Do not rewrite old entries; correct them with a new one.
- Keep entries short: what the state is, what comes next, what is undecided.
- Decisions with lasting effect belong in an ADR under [`../decisions/`](../decisions/README.md); link to it from here.
- This file is public. No names, addresses, tokens or internal identifiers.

## 2026-12-29: Killed on the way from an issue to a merge

- `test/e2e/issueKilled.dbtest.ts` kills a real worker after each of the nine writes and while each of the four agents runs. Every time the next worker goes on: no write is made twice, no finished agent run is paid again, the orphaned agent is ended by `hail gc`, and nothing stays on the disk.
- Not tried: a kill in the middle of a split, and against the real code host.

---

## 2026-12-29: Hail follows changes from the website

- `site.changes`, every minute: `src/cli/compose/siteMessage.ts` rules on one message, `siteChangesTask.ts` reads the file, the rights and the list, `PgSiteChangeStore.apply` writes the list and settles the row in one transaction. The worker then restarts by itself (`siteWatch`).
- A message holds either settings or a new order of issues. `PgSiteChangeStore.applyOrder` writes only the order and leaves the revision of the issue, so that an agent at work on it can still store what it made.
- The order of a pull request is kept with its thread (migration 261) and read by the merge line; "not now" also stops the merge.
- Next: the place in line in the status, then what the website sends and shows.

## 2026-12-29: What people may change on the website

- `src/config/siteSettingList.ts` is the closed list, `siteSettings.ts` lays changes on top of the file and judges them. The website is assumed to be in the wrong hands: the file sets how far each limit, each question to a person and each model may go.
- A change is judged by what is in force before and after it, per repository, with all defaults filled in.
- `src/core/siteTree.ts` keeps them as one audited value with a revision, and `src/cli/compose/siteConfig.ts` lays them on top of the file for every command that has the database. One that does not fit makes all of them count for nothing, and no worker starts an agent until a person has looked.
- A running worker and `hail serve` end when other settings count (`src/cli/compose/siteWatch.ts`), and their service starts them again. An agent run does not record the revision it ran with.
- Nothing writes a change yet. The `when` rules and `budgets.limits` are left out, because the entries of a list have no lasting address.

---

## 2026-12-29: Hail asks GitHub whether its events arrive

- `events.arrival` compares what GitHub tried to deliver with the events on record, every 15 minutes, and keeps the judgement in `event_arrival` (migration 259). Not tried against GitHub.
- `hail doctor` reads it, also with `--quick`.

## 2026-12-29: The builder is switched on

State:

- Issues are taken in from webhooks and by polling. `build.enabled` of a repository is the only switch, and it is off by default. Where it is off, the job of an issue ends without asking the code host.
- The whole path exists: look, plan, split, build, open, follow. A build that is not proven waits for a person, and its cost counts in the budget of its pull request. [building.md](../building.md) says how to use it.
- Everything was tested with an invented code host and invented agents. Nothing of it ran on the real GitHub.

Next: a test that goes from a labelled issue to a merged pull request with a real database, with the worker killed at each step.

---

---

---

## 2026-12-29: Chat apps can ask the status site

- `src/web/appSignin.ts` holds the rules of the sign-in (OAuth with PKCE, apps register themselves), `appRoutes.ts` the addresses. The site keeps only which ids were used; everything else is signed and carried by the app. Off unless `HAIL_WEBSITE_APPS` is `on`; never at `localhost`.
- Tried with invented apps and a real SQLite behind the fake platform. Not tried: Claude, Gemini, ChatGPT, Cloudflare.

## 2026-12-29: Status text for AI and a copy page

- `/copy` shows `statusText`: the words of the pages as plain text, for all or one entry. When it is too long, what needs a person stays.
- `src/web/mcp.ts` answers one question of a chat app.

## 2026-12-29: A status report says what was run

- Each issue and pull request in a report has its newest ten runs (job, model, effort, times, tokens, cost) and totals. `src/core/workRuns.ts` reads them; no page shows them yet.
- Only figures of ended runs count. A cost that Hail estimated is left out, and `unpriced` says how many runs that concerns.
- After this change `deploy/postgres/reader.sql` has to run once more, or the reader account cannot read.

## 2026-12-29: The status site without Cloudflare

- `hail site` serves the handler of `src/web/site.ts` next to the database, with the account that only reads. Tested against a real Postgres and with an invented GitHub.
- Not tried: the sign-in at the real GitHub, the unit on a host, a proxy in front.

## 2026-12-29: The website writes a mail when reports stop

- `src/web/silence.ts` holds the rule, the Cloudflare program sends the mail from its alarm. Its record holds times and counts and outlives the report.
- Never run at Cloudflare.

## 2026-12-28: The agents under a user of their own

### Current state

- `workspace.run_as` runs the agents, and every command that runs code of a pull request, as a second Linux account through one `sudo` rule for the launcher. At start Hail proves as that account that it cannot read the App key, the configuration, secret files, Hail's environment or other people's sign-ins, that it is in no privileged group and has no sudo rule, and that the database asks for a password. CI tries it with two real accounts and with the shipped systemd drop-in under a test name. Concurrent runs still share one account, so use `jobs.concurrency: 1` for untrusted pull requests.
- After a run the files of the agents are opened to the shared group, so the host can read and remove them. Files with several hard links are left alone.
- `scripts/test-run-as-throwaway.sh` tries it with two real accounts, only on a machine that is thrown away. It passed in a Debian container; the CI job `test-run-as` runs it on Ubuntu.

### Next steps

- Try it on a permanent installation with systemd, and refuse Windows drives inside WSL before the first agent runs.

### Follow-up

- WSL checks share one `/proc/mounts` selector and ignore only the read-only 9p graphics-driver mount. Run-as startup notices use a per-run nonce hidden from the program; a missing start notice is a launch failure. Files opened for checkout sharing are rechecked by owner, link count, device and inode before chmod. Account-dependent lifecycle coverage remains for a host with `HAIL_TEST_RUN_AS` configured.

---

## 2026-12-28: Hail asks on the issue and reads the answer

State:

- `issueTalk.ts` posts each notice on the issue once per reason, round and plan, through the effect ledger. A question names the plan, its concerns and the command that answers it. The row keeps the comment's id and time; only later comments answer it.
- A maintainer's `bot:approve` approves exactly the stored plan: the rules run again on the same base with that approval, and no agent runs. From the second plan on the number is needed. `bot:answer` (new, `commands.answer`) makes a new plan. The author's and the last editor's roles are read by account id; a comment that cannot be read makes the issue wait.
- A split that is only proposed (`build.oversized: propose`) stays a proposal: no approval starts it, `ask` is for that.
- A comment whose author's account is gone no longer keeps an issue from being planned.
- An issue that takes no comment (gone, locked) is only logged (`build.notice-refused`).
- The regular look finds issues by the id of their repository, asked for at each run, so a rename does not lose them.

Next: the parts of a split, then the intake.

## 2026-12-28: An issue can be looked at and planned, and nothing starts it

### Current state

- `run.build-look` has a handler (`buildLook.ts`). It reads the issue, stores its row, finds out whose turn it is, plans, and leaves the row `ready`, `split`, `question`, `done` or `stopped`. The intake is still off (`BUILD_LOOK_INTAKE`), so no job of this kind exists.
- After a run everything is read and decided again before its plan is used. A text that changed meanwhile gets a new plan.
- Attempts count only real runs: a crash or a time-out of the agent, an answer that cannot be used, and a worker that died. A pause, a refusal and an agent that is not available do not count.
- The regular look (`build.look`, every 5 minutes) asks for a look at each issue whose next try has come, at a row left in `planning` without a job, and at one issue per repository when one could be planned now.
- Notices go through `IssueNoticePort`, which only logs. The row notes a notice after it was said.
- GitHub's issue history has account ids only. The permission lookup finds the login of an id first.

### Next steps

- The place in line in the shadow log line: it needs the list of labelled issues, so it comes with the intake.
- Not decided here: which round number an issue gets when its old row was deleted but its branch still exists. The step that names the branch has to look.

---

## 2026-12-28: The planner can run, and nothing starts it

### Current state

- A plan is one accounted read-only agent run plus at most one repair, in a checkout of the base commit without a pull request. The paid answer is stored (`plan_answer`, migration 253) under an id made of the issue, the round, the base commit, the text digest and the answered question, so a repeated job never pays twice.
- Only an answer is stored. A refusal, a crash, a time-out and a passing failure are not, so the next attempt is a real one. A pause goes back to the queue.
- Jobs of an issue are now held to the ownership check, the write mode and the request reserve of their repository. Its name comes from the job's payload (`repoOfJob`), because the key of an issue has only the repository's id.
- The files a plan names are read from the code host at the commit, never from the agent's checkout.

### Next steps

- The handler of `run.build-look`: carry out `decideLook`, run the planner, store the plan.

---

## 2026-12-28: Installation health

### Current state

- `hail --version` is the package version and the commit written at build time (`dist/cli/commit.txt`). Pre-release versions use the same accepted format in `hail status`, `hail doctor` and `hail report`. No migration.
- `hail doctor` checks an installation and writes nothing. Quick checks include worker capability, stalled due work, disk, memory and operator pauses. A clean worker stop is expected only with `worker.scheduled: true`; below-floor disk or memory warns unless due work is stalled. `--quick` says nothing about events: no time of a successful quiet poll is stored. `hail doctor` without it looks at the last events.
- `deploy/systemd` has a nightly custom-format backup and a watcher outside the worker. Both are Linux only, and neither has been installed. The backup verifies the partial with `pg_restore --list`, reserves room before dumping and syncs across rename. The watcher alerts by problem id, reports a doctor that does not finish as a problem of its own, confirms noncritical problems twice, repeats daily, and can run an optional sign-of-life command. Start one backup by hand before enabling it. The watcher cannot report a whole-machine outage; configure an outside service to consume its sign of life if needed.
- The janitor does not clean an agent's home. Adapter files cannot name those paths (`src/runners/spec/schema.ts` is strict). The smallest addition would be an optional `home_cleanup` on the adapter: `sessions` and `sandbox_blocked_dir`, each one relative path segment, absent means delete nothing there. Retention would be the log retention (14 days). Not built.
- A database restore was not handled then; see the entry of 2026-12-29.

### Next steps

- Confirm App post and checks permissions with a read that shows them, when one exists. Today those needs stay a warning.
- Decide the adapter `home_cleanup` field before the janitor deletes anything in an agent home.

---

## 2026-12-28: Issues can be read, and nothing uses it yet

### Current state

- `issueSource` reads GitHub issues with who set each label, every edit and the comments. `issueParts` creates, finds, links and closes the issues of a split. Labels and renames come from the GraphQL timeline, so many comments do not hide them; that query was tried once on a public issue. The intake is off and nothing calls any of it. The routes come from GitHub's documentation and were not run on GitHub.

### Next steps

- A handler for `run.build-look`, then turn the intake on.

### Open questions

- Whether a GitHub Enterprise Server answers 404 for sub-issues as the public documentation describes.

---

## 2026-12-28: Issues that may be built are remembered

### Current state

- `build_item` has one row per issue, keyed by the code host and its immutable repository id, so a rename keeps the row and another repository taking the old name does not inherit it. Nothing calls it yet.
- Each new opt-in after a finished or stopped build is a new round: fresh attempts, its own branch and marker, the earlier pull request number kept.
- A finished row goes after 180 days only when its issue is known to be closed. A part waits for its parent to be finished, and its row goes before the parent's.
- `decidePullStart` in `src/core/buildOpen.ts` decides what to do after a crash. It gets every candidate, leaves out strangers' pull requests, and never pushes without a saved result commit.

### Next steps

- The handler that plans an issue, and with it the callers of these rows.

---

## 2026-12-28: The rules for building from an issue

### Current state

- [ADR 0008](../decisions/0008-issue-to-pull-request-builder.md) is accepted, and its pure rules are in `src/pipeline/build`: who may start, the order, the plan and its approval, a split and its parts, the checks before a push, the proof, and closing. Nothing calls them, and every `build` setting still has no effect.
- The pure decisions now cover parent consent and child closure, bounded replanning, unread fact waits, exact-digest approval checks, full concern storage with shortened display, and terminal part result states. `build.max_replans` and `build.unread_wait` are in configuration and generated schema.
- Split dependency waits use the same exhaustive states as part rulings. Comment instructions require both a maintainer author and maintainer last editor. Saved blocked or too-large work uses `retention.preserved_work` and remains until a new round, issue closure or expiry.

### Next steps

- Wire the rules once an issue source and pull request creation exist.

### Open questions

- Which source of issues comes second, after GitHub. See ADR 0008.

---

## 2026-12-28: An unreadable decision stops

### Current state

- An answer the read-only decision cannot read is asked once more in the same checkout, inside its own time limit, and that second question is stored before it is asked ([ADR 0019](../decisions/0019-a-read-only-decision-before-a-fix.md)). Still unreadable, or out of time, one `decision-unanswered` notice is posted, nothing is pushed, and the fixer does not run. No decision fact is stored and the finding is not counted as told. A person's fix or retry command is the way past that notice. No capacity, a pause, or a refused ticket waits and is tried again. A readable "leave it" the host cannot prove is still "fix it".

### Next steps

- Measure the step with real models on findings nobody tuned it for before recommending it.

---

## 2026-12-28: The read-only decision runs before a fix

### Current state

- The fix handler calls the read-only decision ([ADR 0019](../decisions/0019-a-read-only-decision-before-a-fix.md)) when `fix.decide_first` is on. Off by default. A withheld finding stays open and is not given to the fixer. The notice shows the reason, the whole lines, whether the pull request added or changed the file, and when a finding could not be read. An answer carries when the finding, the Spec hash and the files match. The stop is silent only when a posted notice named every open blocking finding, and never when a finding could not be read. A person's `bot:fix` or `bot:retry` skips that round and a decision stored before it is not used again; a later round may ask. When the step will ask, carry or stop, the pull request leaves the merge queue first.

### Next steps

- Measure the step with real models on findings nobody tuned it for before recommending it.

---

## 2026-12-28: A when rule that names agents keeps their own models

### Current state

- A `when` rule that names `agents` and no `model` does not keep the role's model, and it has no pin. Effort stays, and so does a failover the rule does not name. Agents that appear only in a rule rotate and are kept apart by `distinct_from_*`. `hail config check` counts them for families, the same tool and a round with only one agent.
- `agent_run.effort` stores the effort of a run. An older row is null. `hail runs` and `hail decisions show` do not print the model, so they do not print the effort.
- The assignment log carries the plain-words reason (`assignment.chosen`, and `reason` on the failover, pause and halt events). Label spelling is the operator's.

### Next

- Nothing further on this choice. `plan` and `build` still do not run.

## 2026-12-28: Plan and build results agree with the prompts

### Current state

- For `blocked`, `too-large` and `no-change` the builder makes no further commit and leaves earlier ones. The host decides by the outcome and does not publish those commits.
- `defuseReferences` rewrites every issue, pull request, merge request and work item reference to plain words. A number is rewritten also inside a code span. Nothing calls it yet.
- The accepted plan and saved work are JSON. A plan or saved work that would be cut is refused. `noTest` on Run is `documentation` or `unknown`.
- `partly-done` needs evidence. A missing test needs `noTest`. `already-done` is exactly `nothing to change`, with empty files and parts, estimate 0, and no test. `parseBuild` refuses a completion that contradicts the outcome or `leftOut`. Nothing calls the planner or the builder yet.

### Next steps

- Call them only from the builder's own rules, which are not part of this change.

---

## 2026-12-28: A plan names a premise; a build names how far it got

### Current state

- A plan's `premise` is `still-true`, `partly-done` or `already-done`. `already-done` needs evidence the host can compare with the base commit. `partly-done` plans only what is missing. Concerns are `money`, `art`, `legal`, `security` or `approval`; the planner can only add a question.
- A build's `completion` is `full` or `partial`. `no-change` is a valid outcome. Each proving test says whether it needs a module the build adds. `cleanClosingWords` defuses closing keywords. A continue prompt lists saved work. Nothing calls any of this yet.

### Next steps

- Call them only from the builder's own rules, which are not part of this change.

---

## 2026-12-28: Planner and builder prompts, not wired

### Current state

- The two model calls of a builder are pure and tested: a read-only plan of one issue (`prompts/planner.md`) and a build of the accepted plan (`prompts/builder.md`). The parsers are `parsePlan` and `parseBuild`. Nothing calls them.

### Next steps

- Call them only from the builder's own rules, which are not part of this change.

---

## 2026-12-28: What has been tried on a real host

### Current state

- A repository with no `mode` is in shadow mode. Hail writes only where the file says `mode: live`.
- Polling github.com with a GitHub App ran for about two days, from 2026-12-26 to 2026-12-28, in shadow mode on private repositories, as a transient systemd unit under a Linux user of its own, with a Postgres 17 container bound to 127.0.0.1. It stopped cleanly on SIGINT. The units in `deploy/systemd` ran on 2026-12-28 in an empty Ubuntu 24.04 container with systemd, by the steps of `docs/setup.md`, with an invented App and no agent signed in; they have not run on a real host.
- On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail, webhooks from github.com, Windows, macOS and API-key mode have not been tried on a real host.
- `grok login`, `codex login` and Claude's sign-in were done by a person in a terminal as the service user (`sudo -iu <user>`), with a link or code opened in a browser on another machine. Hail does not run those commands.
- The developer script of 2026-12-26 still stands, including its merge. That merge was the script, not Hail.

### Next steps

- A merge by the worker, a webhook delivery from github.com, and a try of the units in `deploy/systemd`, each recorded in `docs/status/` when it happens.

---

## 2026-12-28: A decision names up to three passages

### Current state

- The read-only decision ([ADR 0019](../decisions/0019-a-read-only-decision-before-a-fix.md)) keeps at most three passages. Each is given for one ground and counts only when it is at the base and at the head: text the pull request adds, removes or rewrites does not. In a new file it counts for `elsewhere` only. The prompt lists the files the pull request changes. Nothing calls the step.

### Next steps

- Wire the step into the fix handler, before the fixer edits.

---

## 2026-12-28: A read-only decision before a fix, not wired

### Current state

- The prompt, parser and judge for a read-only decision are in the tree ([ADR 0019](../decisions/0019-a-read-only-decision-before-a-fix.md)). Nothing calls them. `fix.decide_first` is off and has no effect; when it is on, the configuration must name the models, and the step has its own time limit.

### Next steps

- Wire the step into the fix handler, before the fixer edits.

---

## 2026-12-28: A stored no-change names only a finding that is still open

### Current state

- A no-change fact is stored with the finding's row key. A later job uses it only when that key is a blocking finding open now; otherwise it posts the open-findings notice. An external decline in a round that stopped for a blocking no-change is named in that notice, for its reviewer to look at.

### Next steps

- None from this change.

---

## 2026-12-28: One left-open row, and a kept commit is named

### Current state

- A round that leaves findings open stores them in one row for that commit, with the facts of a no-change notice. A later job posts that notice from the row and does not ask a model about those findings. A finding that is new since the row still reaches the fixer.
- An accepted no-change stops the pull request only when that finding blocks. Beside other open blocking findings the notice names those too. An advisory no-change does not skip the summary.
- When the fixer made a commit and did not answer every finding, the commit is kept and not pushed, and the notice says so.

### Next steps

- None from this change.

---

## 2026-12-28: A no-change answer stops only a blocking finding

### Current state

- A round of only advisory no-change answers posts the summary and goes on. A blocking finding left unchanged still posts one notice, stored with the left-open rows so a later job says the same thing once, and the notice points at the review command.
- A commit is not pushed when the fixer gave answers and none of them claims a fix; the work is kept. A source that is not a file of the commit is its own notice. A failed lookup of that file retries and does not mark the finding left open.

### Next steps

- None from this change.

---

## 2026-12-27: Another program's merge queue throws a pull request out

### Current state

- In manual mode, with `checks.publish.clear` set, a removal for a failed check on the queue's own commit is handed to the fixer when the failure belongs to this pull request. `hail/clear` stays pending with the reason `fixing` while that goes on.
- A failure that also failed on the parent commit, or one outside the code, is left alone. What Hail cannot tell asks a person once. One round of the fixer for each removal; after it a person decides.

### Next steps

- Merge the newer base branch into the fixer's working copy before it decides that the test passes. That is not done yet.

---

## 2026-12-26: A merge of the base that left a change out

### Current state

- The gate condition `lost-base-changes` refuses a merge, by default, when a merge of the base plainly left out a change of the base. `merge.lost_base_changes: report` says it once and stops nothing. A guess never blocks.
- `bot:accept-base-loss` accepts named paths of one merge. The bare word `all` accepts a merge that lastingly cannot be compared. Write access counts as contributor only.
- The comparison runs in the scan `base-changes`. It is tested over invented findings and local git, not on a pull request of a real code host.

### Next steps

- The bounds for a plain loss (three lines, half of them) are first guesses. Look at them again after some use.

---

## 2026-12-26: Hail's commits on a listed bot's pull request

### Current state

- In shadow mode, a commit on a pull request by a listed bot counts as Hail's only when its exact id is in Hail's record of a push to that same pull request. Who pushed each change of the branch is read as well, on GitHub. See [ADR 0016](../decisions/0016-pull-requests-by-a-listed-bot.md).
- Live mode for a listed bot stays closed. A worker does not start while a repository in live mode lists one. Recognising those commits does not open it.

### Next steps

- A code host other than GitHub still cannot say who changed a branch, so a listed bot's pull request there stays unreadable once an opt-in is present.
- Whatever else live mode needs is still closed.

---

## 2026-12-25: Any mix of stages per repository

### Current state

- Internal review, external review, fixer and merge are switched separately per repository with the settings that existed already. [`docs/stages.md`](../stages.md) has every combination, and `hail config check` prints the stages.
- `test/pipeline/handlers/stageLoop.test.ts` runs every mix through the real handlers and checks that each ends once.

### Next steps

- Composition must supply `FixSettings.failingChecks` from the same source as the gate's checks, with `pipelineId`, and `FixSettings.checkLog` through `toCheckLogSettings`. Job logs have never been read from a real code host.
- Repeat the table with the merge executor once it is on `main`.

---

## 2026-12-24: Postgres stores for the handlers' state

### Current state

- Opt-ins, limit grants, command consent, the verdict log and step budgets have Postgres stores and migrations (block `150`), and so do agent runs (`011`). Token usage per pull request stays in `usage_ledger`, under the same run id. `createStateStores` in `src/pipeline/stores` builds them for the composition root.
- Rows are kept apart by write mode. Consequence for `command` consent: an opt-in given while a repository was in shadow mode does not carry over; after going live a new consent refresh is needed.

### Next steps

- Compose the stores into the worker and plug the ownership fence into `StateStoreOptions.fence`.
- `PgLimitGrantStore.use` records what a grant was spent on; the loop governor does not call it yet.

---

## 2026-12-24: Verification status page

### Current state

- [`docs/status.md`](../status.md) is now the one place that says what is confirmed to work and on what evidence. It is generated from the facts under `docs/status/` (`pnpm status:write`, `pnpm status:check`; until 2026-12-25 from one file, `docs/status.data.json`), and `test/docs/status.test.ts` holds it to the tree: a forge directory, bundled runner adapter, command, job kind, secrets provider, observability source file, audit format or deploy directory without a row fails the test, and so does a row whose evidence file is missing.
- The README's "What exists today" points there instead of repeating the detail.
- This corrects the entry below in three places: a Postgres job store (`PgJobStore`), a migration runner and Postgres stores for threads, effects, waits and holds are on `main` and tested against a real Postgres; `hail config check` is a command; three adapters (GitLab, Gitea/Forgejo, Bitbucket Cloud) have a permission lookup and two (GitLab, Gitea/Forgejo) read who applied a label. Still true: no verdict or agent-run store on Postgres; every job handler except the notice handler is a placeholder; no worker command.
- No row is Live-verified. The tree holds no record of any run against a real code host, agent CLI, model endpoint, cloud secret store or monitoring backend.

### Next steps

- Update a row in the pull request that changes what it describes; raise a level only with the evidence ([`CONTRIBUTING.md`](../../CONTRIBUTING.md#raising-a-verification-level)).
- Pages that still contradict the tree and were left alone here: `docs/deployment.md` and the two serverless READMEs say the ingest function is not implemented (it is, as a library); `docs/deployment.md` says polling ingest is not implemented (it is, as a library); `test/README.md` says unit tests start no real process (several do); `src/observability/README.md` and `docs/roadmap.md` predate the job-queue migration.

---

## 2026-12-24: Shared documents brought back in line with `main`

About 85 pull requests merged in one day from parallel work that kept away from shared files, so the shared documents fell behind the tree. This entry is the current state; it replaces the "Current state" of every entry below.

### What exists on `main`

Every module under `src/` holds tested library code. Module READMEs carry the detail; [`roadmap.md`](../roadmap.md) has the item-by-item status.

- `src/util`: thread keys, markers, command tags, quoting, redaction, durations, confined removal, disk measurement.
- `src/core`: contracts (three revisions); the worker engine (claim loop in `loop`, `once` and `drain` modes, job runner, heartbeats, follow-up jobs in the finishing write, retry budgets per `(thread, head, step)`, the tick runner with `queue.reap`); the resource ledger with its Postgres store; the janitor; usage and budget ledgers, breakers and preserved-work stores on Postgres.
- `src/config`: schema, loader (file or environment), per-repository resolution, `checkConfig`, a JSON Schema under `schema/`.
- `src/secrets`: the wrapper, resolver, value registry, `env`, `file` and `exec` providers, experimental vault and cloud providers.
- `src/security`: secret scanner, vulnerability policy, risky-change rules, gate predicates. The scanner also runs on this repository in CI.
- `src/forge`: the interface, shared HTTP layer, a write guard for shadow mode, in-memory fake and conformance suite; GitHub webhooks, authentication and reads; experimental GitLab, Gitea/Forgejo, Azure DevOps and Bitbucket Cloud adapters.
- `src/authz`: roles, permission matrix, command rules, rate limits, audit trail with Postgres stores.
- `src/runners`: process host, agent executor with environment policy and transcript, declarative adapter specs for five agent CLIs, the direct runner, registry, role assignment, breaker handling.
- `src/reviewers`: comment-summoned, native-review and status-check reviewers, chains, summon budget, registry, parser.
- `src/workspace`: ephemeral workspaces, object cache, hardened git runner, host-side merges, the push policy and guarded push, preserved-work capture, the approval-carry proof.
- `src/pipeline`: consent, trust, outbound guard, notices, result protocol, verdict acceptance, checks, gate predicates, merge plan and executor, budgets and exhaustion, skip rules, context budgeting, prompt rendering, polling ingest. All decisions; no handler.
- `src/policy`: plugin contract, loader, gate composition, rule evaluation.
- `src/observability`: registry, catalogue, Prometheus, OTLP and StatsD exporters, log sinks, tracer, status snapshot queries.
- `src/supervisor`: worker-generation state machine, Postgres stores, supervisor shell, triggers, health probe.
- `src/webhook` and `src/deploy`: the ingest function, a `node:http` server, serverless wrappers, a container health check; a container image and example manifests under `deploy/`.
- Migrations `100` to `131` (see [`migrations/README.md`](../../migrations/README.md)); prompt templates for reviewer, fixer and resolver.

### What is NOT wired

**Nothing is composed into a runnable worker.** Read this list before describing Hail as able to do anything.

- **No CLI composition.** `hail` has `--version` and `--help`. There is no `serve`, `worker`, `tick`, `gc`, `supervise`, `status`, `config check`, `secrets` or `policy` command; the text some of them would print exists as library functions, and `src/cli/compose` holds pure mappers from configuration to some modules' options that nothing calls.
- **No pipeline handlers.** Routing, internal review, fixer, external review, merge, conflict resolution, notices and reconcile have their decisions written and no handler that calls them. No handler is registered with the worker.
- **No Postgres job store.** There are no migrations or stores for deliveries, jobs, threads, effects, waits, verdicts or holds, and no migration runner. The worker engine has only run against the in-memory fake, and webhook ingest has nowhere to write.
- **No live verification of any adapter.** Every forge adapter and every agent CLI adapter was written from published documentation and tested against stubs, fakes or scripted responses. The same holds for the direct runner, the vault and cloud secret providers and the metric exporters.
- **Experimental adapters:** GitLab, Gitea/Forgejo, Azure DevOps and Bitbucket Cloud. The GitHub adapter, the intended reference, is the least complete: it has no writes, no review threads, no merge queue and no assembled `CodeHost`.
- Gaps that hold features closed: no adapter implements `PermissionLookup` (forge-permission and team roles grant nothing) or `labelAppliedBy` (`label` consent grants nothing); no Postgres store for `command` consent or the polling cursor; the worker loop does not consult the supervisor's `ClaimGate`; nothing records a metric or a span.

### What changed in this entry

- `AGENTS.md` "Layout and dependency direction" lists every directory under `src/` with the imports its code makes, and `test/docs/layout.test.ts` fails when a directory has no row or no README, or when a module imports what its row does not allow.
- `migrations/README.md` describes the real naming (`NNN_short_description.sql`, blocks of ten per area) and lists the files.
- `README.md` "What exists today", `docs/roadmap.md`, `docs/README.md`, `examples/README.md` and a few module READMEs that contradicted the tree.

### Next steps

1. The core schema and Postgres stores (deliveries, jobs, threads, effects, waits, verdicts, holds) passing the same conformance suite as the in-memory fake, with a concurrency test against real Postgres, and a migration runner.
2. GitHub writes, review threads and the assembled `CodeHost`, passing the forge conformance suite.
3. The pipeline handlers, one at a time: routing with consent and authorization, internal review, fixer with the guarded push, merge gate and merge, notices, reconcile.
4. CLI composition: `hail serve`, `hail worker` (loop, once, drain), `hail tick`, `hail gc`, then the reporting commands.
5. A first end-to-end run against a real repository and a real agent CLI; only then drop "experimental" from whatever was verified.

### Open questions

- The open questions in the Foundation entry below all still stand.
- Module READMEs still state "allowed dependencies" in their own words. The table in `AGENTS.md` is the checked one; where they differ, the table wins and the README should be corrected.

---

## 2026-12-24: Requirements and decisions recorded

### Current state of `main`

- Foundation: layout, tooling, CI, licence and community files.
- Public docs set: [`HISTORY.md`](../HISTORY.md), [`concepts.md`](../concepts.md), [`threat-model.md`](../threat-model.md), [`faq.md`](../faq.md), [`roadmap.md`](../roadmap.md), [`architecture.md`](../architecture.md).
- Contracts for every module in `src/<module>/types.ts`, with type-level tests, and the pure helpers in `src/util` with unit tests. A CLI stub (`hail --version`, `hail --help`).
- Decision records 0001 to 0007.
- **Still no bot functionality.** No store, worker, adapter, handler, migration or prompt is on `main`. Several modules are being built on branches; none is described as existing until it merges.

### What changed in this entry

- [ADR 0006](../decisions/0006-policy-plugins-and-supervised-reload.md): hot code reload and compiled-in policy are no longer listed as "not carried over". Reload inside a running worker is replaced by supervised worker generations (optional, VM-only, `hail supervise`); organisation-specific policy is replaced by configuration and policy plugins. Both are planned, not built.
- [ADR 0007](../decisions/0007-requirements-r1-r11.md): the eleven requirements R1 to R11 in one place: deployment shapes, cleanup, token economy, open models, budgets and exhaustion, many forges, security gate, checks and merges, observability, secret consolidation, policy plugins and supervised reload.
- The roadmap gained rows for checks and merges, security, secret handling, observability, policy plugins and supervised reload, all "Not started". Module contracts and the `src/util` helpers are marked "Done"; the code-host interface is "In progress" because its in-memory fake is not on `main`.

### Next steps

- Unchanged from the Contracts entry below: stores on Postgres with fakes that pass the same suite, then the worker loop.
- Update the roadmap status of an item in the pull request that lands its code and tests, not before.

### Open questions

- AGENTS.md lists the module layout without the planned `src/config`, `src/workspace`, `src/policy` and `src/supervisor` directories. It should gain each one in the pull request that creates it.
- The open questions in the Foundation entry below all still stand.

---

## 2026-12-24: Contracts, third revision (review 4)

### Current state

- An independent review found contract gaps; this revision closes the ones in `src/core/types`, `src/forge/types`, `src/pipeline/types` and `src/reviewers`. Interfaces and pure helpers only, plus the fakes and the GitLab adapter that had to follow.
- Breaking, to adopt in any open work: `Reviews.approve(pr, body, { expectedHead })` (mandatory); `ThreadStore.setHead(threadKey, headSha, expectedPrevious)` returns `boolean`; `WaitStore.resume(threadKey, trigger, head)`; `JobStore.reapDeadHolders(hostWorkerIds, liveWorkerIds)` matches ids exactly; `CodeHost.ciReruns.rerun` replaces `CodeHost.ci.rerun`; `HostError("head_moved")` has retry class `replan`, and `decideAfterError` returns the new `replan` disposition for it (exhaustive switches over `RetryClass` and `ErrorDisposition` need the new case).
- Additive: `HoldStore`; `reap(staleSeconds, idleSeconds?)`; `rateLimited()` and `retryAtOf()` for `Readable`; `checkReviewerChain`; `RepoRef.id`, `Thread.repoId`, `ensure(..., repoId?)`; `foldRepoSlug`, `SLUG_CASE`; `webhookAuthenticatesBody`, `checkWebhookAuth`; `Hint<T>` and `HINT_FIELDS`.

### Next steps

- Store implementations: `HoldStore` (table plus the handler that records a hold from a trusted body marker), the compare-and-set `setHead`, head-bound `resume`, atomic `takeExpired`, activity-based `reap`.
- Adapters: fold slugs with `foldRepoSlug` and set `RepoRef.id`; startup must call `checkWebhookAuth` and `checkReviewerChain`.
- The worker must handle the `replan` disposition by finishing the job with a re-plan follow-up in the same transaction.

## 2026-12-24: Contracts, second revision

### Current state

- A design review added nine invariants ("Loop safety", 20 to 28 in `AGENTS.md`) and a set of additive contract changes. Every new member is optional or a new export, so code written against the first contracts still compiles.
- `src/core/types/stores.ts` was split: effects are in `effects.ts`, verdicts in `verdicts.ts`. Import paths through `src/core/types.js` are unchanged.
- Deprecated but still working: `EffectStore.once` releasing on any throw (it now releases only on `EffectNotSentError`), a `Lease` without `token`, a wait without expiry, enqueueing a follow-up after `finish` in a separate call, `InProcessContext.fetch` and `secret`, the boolean kill flags on `ProcessExit`, `Blocker` where `StrictBlocker` fits.
- New union members that an exhaustive `switch` or `Record` over the type must handle: `WaitTrigger` (`command`, `ruling`), `ResourceKind` (`git-lock`, `credential-file`, `pending-review`, `job-home`), `HostErrorKind` (`protected_branch`).
- Store tasks: the delivery table needs a `forge_id` column with uniqueness over `(forge_id, delivery_guid)`; the job table needs a lease token column; the effect table needs `state` and `head`; the verdict table is append-only with `seq`; the wait table stores the follow-up job; the resource table stores `generation`.
- Also new: `BudgetLedger` (atomic reserve and settle), `TwoPhaseResourceTracker` (intent before spawn, locator after), `Classification` (a rate limit always has a retry time), `singleHeader` (a duplicated webhook header is refused).
- [`docs/design-notes/failure-modes.md`](../design-notes/failure-modes.md) records the failure modes behind these rules.

## 2026-12-24: Contracts

### Current state

- Every module has its contracts in `src/<module>/types.ts` (re-exporting `src/<module>/types/*.ts`), with a doc comment on each export stating the invariant it protects. `test/contracts/*.test.ts` builds a minimal object for each main interface, so a breaking contract change fails the type check.
- `src/util` gained `markers`, `tags`, `quote`, `redact` and `duration`; `threadKey` now accepts multi-segment slugs and an optional `@<forgeId>` suffix and formats dedupe keys.
- `test/fakes` has a manual `FakeClock` and a `MemoryLogger`.
- [`docs/architecture.md`](../architecture.md) describes the design the contracts encode. **Still no bot functionality:** nothing implements the interfaces yet.

### Things a contract decided

- Handlers return a typed `Outcome`; the worker classifies thrown errors by a structural `retryClass` field, so core never imports an adapter's error class.
- Agent profiles are `read-only` and `workspace-write` only. No profile can push: the host pushes.
- `AuthMode` is `subscription` or `api-key`; a local model endpoint is `api-key` with no key variable named.
- Scheduled work is a `TickTask` run by `hail tick`, not a job kind.
- `ConsentPolicy` is a tagged union on `mode` (`label`, `reviewer`, `command`, `branch`).

### Next steps

- Implement the stores on Postgres with in-memory fakes that pass the same behavioural suite, then the worker loop.
- Contracts for `src/workspace` and `src/config` are not written yet; their modules define them.

---

## 2026-12-24: Foundation commit

### Current state

- The repository has its foundation and nothing else: layout, tooling, CI, licence, community files, decision records. **No bot functionality exists.**
- Real code so far: `src/util/threadKey.ts` (thread key formatting and strict parsing) and a CLI stub (`hail --version`, `hail --help`), both with unit tests. One integration smoke test checks that the test database is reachable and is Postgres 17 or newer.
- Module directories under `src/` contain only a README stating each module's responsibility and allowed dependencies.
- CI: lint, tests on Node 22, 24 and 26 with a Postgres 17 service, unit tests on Windows, build, and one aggregating `ci` job intended to be the single required status check. Dependabot, dependency review and OpenSSF Scorecard are configured. Code scanning is expected to be enabled through the repository's default setup, not a workflow file.
- Decisions recorded: [0001](../decisions/0001-name-and-scope.md) name and scope, [0002](../decisions/0002-license.md) license, [0003](../decisions/0003-stack.md) stack, [0004](../decisions/0004-redesign-principles.md) redesign principles and stable contracts, [0005](../decisions/0005-deployment-cleanup-and-token-economy.md) deployment targets, cleanup and token economy.

### Next steps (towards v0.1)

1. `src/core`: schema and migrations for jobs, threads and the resource ledger; claim, lease and heartbeat SQL with integration tests.
2. `src/core`: the thread state machine as pure functions, and typed configuration loading.
3. `src/forge`: the provider interface, an in-memory fake, then the GitHub client.
4. `src/webhook`: signature verification over raw bytes, event normalisation, enqueue.
5. `src/runners`: process supervision (cross-OS spawn and process-tree kill), then the first agent adapter.
6. `src/pipeline`: internal review, fixer, merge gate and merge handlers; external review after that.
7. Worker modes (loop, run-once, drain), `hail tick` and `hail gc`.

### Open questions

- **Contact address.** No address has been approved for publication. One is needed for Code of Conduct enforcement (marked with a `TODO(maintainer)` comment in `CODE_OF_CONDUCT.md`) and would help for licensing inquiries, which currently go through a public issue form.
- **npm scope and name.** The bare name `hail` and the scope `@hail` are taken on the npm registry. Candidates: `@hailhq`, `@gethail`. The package is `private` until this is settled.
- **Trademark check** on the name has not been done.
- **Legal review.** The commercial license text does not exist yet, and both it and the CLA (`CLA.md`, marked as a draft) need legal review. Pricing is to be announced.
- **CLA process.** Agreement is a pull request checkbox for now; decide whether to adopt a signing tool.
- **Deployment matrix.** Which serverless targets can host agent work, given their execution limits, is untested (see ADR 0005).

---

## 2026-12-24: Supply-chain rules and check

- `AGENTS.md` has a "Supply chain" section; [`docs/supply-chain.md`](../supply-chain.md) lists what is enforced mechanically and what is rule only.
- `pnpm check:supply-chain` (`scripts/check-supply-chain.mjs`, no dependencies) runs as the `supply-chain` CI job, required by the aggregate `ci` job. pnpm controls live in `pnpm-workspace.yaml`.
- Open: repository settings the maintainer still has to turn on are listed at the end of `docs/supply-chain.md`. The `packageManager` field pins a version but carries no integrity hash yet. No release process exists, so the release rules are untested.

---

## 2026-12-24: GitHub adapter complete behind the forge interface

- `src/forge/github` implements `CodeHost` (reads, writes, review threads, merge queue, branch update, edit history with `labelAppliedBy`) and the webhook source. `createGitHubCodeHost` assembles it; nothing composes it into the `hail` command yet.
- [`docs/forges/github.md`](../forges/github.md) lists every call, its documentation, the App permission it needs and what was verified. Reads were run live and read-only with `scripts/verify-github.mjs`; no write has ever been sent to a real repository.
- Open: writes need a first run against a disposable repository; App installation tokens, review threads with content and a real merge-queue entry were not exercised live; GitHub Enterprise Server is unchecked.

## 2026-12-24: Configuration, second pass

- The schema now covers `secrets` (with `${secret:NAME}` references), `observability`, `policy.plugins`, `supervisor`, `routing.owned_repos`, a per-repository `mode` (`live`, `shadow`, `off`), `authz`, `markers` and `merge.allow_emulated_head_guard`. `src/config` imports `src/secrets` for the declaration rules.
- Every trusted account in the configuration is a stable account id, or `{ id, login }` with the login for display only: maintainers, command authors, role members, blocked accounts, foreign bots, the bot (`bot_id`) and external reviewers (`reviewers.<id>.accounts`). A bare login is refused and nothing resolves a login to an id.
- `checkConfig` (`src/config/check.ts`) is the logic of `hail config check`; `pnpm schema:write` regenerates the JSON Schema.
- `src/cli/compose` holds pure mappers from configuration to module options. They are tested against `examples/full.yaml`; nothing calls them.
- Open: no CLI command is wired (`hail config check` included). No mapper yet for the webhook server, worker, runners, reviewers, security gate, observability or supervisor. `routing.owned_repos` and shadow mode are decided by `routeRepo` but nothing enforces them at run time. Nothing checks that a secret source's scheme has a configured provider. The merge module has no `{author}` placeholder, so `toMergeConfig` refuses a template that uses it although the schema accepts it.

---

## 2026-12-24: Internal review and fix handlers

- `src/pipeline/handlers` holds `createReviewHandler` (`run.internal-review`) and `createFixHandler` (`run.fixer`), both registered in `HANDLER_FACTORIES`. The handler bundle has an `agentStep` member (`ports.ts`) with what an agent step needs: runners, breakers, budget ledger, verdict log, step counters, checkout ports and per-repository agent settings.
- Both are tested against in-memory fakes only (`test/pipeline/handlers/agentFakes.ts`, built into the harness).
- `src/cli/compose/agentStep.ts` (`composeAgentStep`) builds `agentStep` for the review role; nothing calls it yet. Open: the fix role (security module to `FixSettings.scanPush`, push policy, fix checkouts), breaker probes, transcripts. `src/cli/compose/checkouts.ts` has the checkout adapters, tested with real git; `src/cli/compose/claimTests.ts` runs the test a claim names, once composition passes `claimTests` (without it no claim is verified). The shared cache needs a cross-process lock. `fix.verify_checks` is read by nothing.
- The fixer is fed by the internal verdict and by the external reviewers' verdicts at the current head (`fixWork.ts`). Open: failing checks reach it only through a status-check reviewer. Findings are posted as one comment, not as review threads.

## 2026-12-28: Issue build push decisions

- `judgeBeforePush` waits only on unread facts needed by its current branch. An unread merge result is ignored until a base move reaches the recheck limit; place-wait timing facts are ignored until the open pull request cap is reached. A known stop wins over other unread facts.
- Label consent is bound to the approved title/body digest. An outsider edit that is later restored to that exact text still stands; current text that differs requires a new label.
- Added focused regressions in `test/pipeline/build/gates.test.ts`; the rules remain pure and unwired.

## 2026-12-28: Issue planner run helpers

- Added an isolated planner prompt and one-run recovery shell, strict pinned-base evidence/path validation, and the `plan` seat in the live read-only reading lock.
- Nothing calls the planner; it makes no issue or code-host writes. Focused tests cover prompt provenance, validation, one repair, same-run recovery, cancellation and checkout release.
