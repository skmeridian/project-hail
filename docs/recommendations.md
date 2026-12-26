# Recommendations: setting Hail up well

How to set up Project Hail (HAIL: Human AI Loop) so that it helps, for people who have never run a loop of AI agents before.

**Where this advice comes from.** Before Hail we ran an earlier internal bot of this kind every day for months ([HISTORY.md](HISTORY.md)). This page is what we took from that, plus a review of Hail's defaults. It is experience, not a benchmark. The figures are rounded rules of thumb from one team's work, or our own choice of a starting point. Start from them, then watch your own pull requests.

**Hail itself is pre-alpha.** Today you can only [try it in shadow mode](try-shadow-mode.md), where it writes nothing; [status.md](status.md) says what works. No advice here comes from running Hail itself. The settings named here load and are checked today. Three marks are used:

- **Setting**: a key you can write in `hail.config.yaml` now, described in [configuration.md](configuration.md).
- **Your side**: something you set up outside Hail, such as CI or the code host.
- **Planned**: Hail does not have it yet. Do it by hand until it does.

## The short version

1. Start with one repository in shadow mode, then let a person do the merging.
2. Keep each pull request under about 450 changed lines, about one thing.
3. Bound every loop. When a loop does not converge, a person looks; do not raise the limit first.
4. Keep about half a dozen pull requests per repository being worked on at once.
5. Require at least one review stage wherever Hail merges.
6. Give paused work somewhere to go, or let it wait. Never let it carry on unreviewed.

## What a working loop looks like

An agent reviews, another agent fixes, and the review runs again on the new commit. A healthy loop has these signs:

- Most pull requests finish in a few rounds.
- Each round has fewer findings than the one before.
- Fixes are small compared with the change they fix.
- Every stop has one notice, and a person can act on it.

Signs that a loop is going wrong:

| What you see                                          | What it usually means                                          | What to do                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| The same finding returns after it was "fixed"         | The agents disagree, or the finding needs a decision           | Decide it yourself, in a comment or by hand                                         |
| New small findings each round, none serious           | The reviewer is polishing                                      | Let only serious findings block (`review.blocking_severities`)                      |
| The number of findings does not go down               | The change is too large or the design is wrong                 | Stop. Split it or rethink it                                                        |
| The pull request grows with every fix                 | Fixes are adding scope                                         | Move the extra work to another pull request                                         |
| A fix brings back what an earlier fix removed         | Two requirements conflict                                      | Write down which one wins                                                           |
| Updating from the base branch keeps restarting review | Too many pull requests are merging around this one             | Work on fewer at once; use a merge queue                                            |
| Nothing happens at all                                | A missing setting, a full disk, a paused agent or a lost event | Check those four first. An event for a repository not in the file is simply dropped |

## Size, rounds and time

**Keep pull requests small.** In our experience, loops get noticeably longer once a change passes about 500 lines. A reviewer misses more in a large change, each fix touches more, and the branch stays open long enough to conflict. Plan a split at about 450 lines, because fixes add lines and Hail stops at 600 by default. Measure the size again after fixes. Never delete or shorten tests to get under a size limit.

**Limit rounds, and treat the limit as a signal.** Most changes that will converge do so early. If a pull request is still in trouble after about three fix rounds, look at the design before paying for more.

**Limit time by silence, not only by length.** A long run that still produces output is working. A run that has been silent for a long time is probably stuck. Some models think quietly, so a limit that is too short kills good work.

The bounds are settings under `limits`; [limits.md](limits.md) has every default and ceiling. The defaults are a safe place to start. These are the ones to think about:

| Setting                                                           | Advice                                                                                                                 |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `limits.pr.max_changed_lines`                                     | Keep the default of 600, or lower it for a busy repository. Aim for less than 450, so that fixes have room.            |
| `limits.fix.max_changed_lines_per_round`                          | Keep the default. A fix of several hundred lines is a new change.                                                      |
| `limits.fix.max_rounds_per_pr`, `limits.review.max_rounds_per_pr` | Keep the defaults to start. Lower them for small, simple changes.                                                      |
| `limits.no_progress`                                              | Keep it strict, with the action `park`. A loop that is not converging is a question for a person.                      |
| `limits.max_elapsed`                                              | Keep the default to start. It counts only the time in which jobs run, so nights, weekends and queues do not use it up. |
| `review.blocking_severities`                                      | Leave `MINOR` out, as the default does. Minor findings can keep a loop going for ever.                                 |
| `agents.<id>.idle_timeout`, `timeout`                             | Keep the defaults (20 minutes, 2 hours). Raise the idle limit when a quiet command of yours takes longer. Keep both.   |
| `checks.wait_timeout`                                             | Set it a little above your slowest normal CI run.                                                                      |

Choose `park` when someone will look soon: the pull request waits for a command. Choose `stop` when nobody will. For one pull request that deserves more, a maintainer can raise a limit once with the `extend` command. That is better than raising it for everyone.

## One review or two

An **internal review** is done by an agent Hail runs. An **external review** is a second opinion from outside the loop: a hosted review service, a required check or a person.

- **Internal only** is enough for a small project, low-risk code, or wherever a person merges.
- **Add an external review** when Hail merges by itself, when a mistake is expensive, or when all your agents use the same model. A reviewer that shares the fixer's model tends to share its blind spots.
- **Use `advisory` to try a reviewer out.** You see its verdicts, and it blocks nothing.
- **Run the expensive review last,** when the branch is final. A review counts for one commit, so a later push throws it away.

**Keep at least one stage `required` wherever Hail merges** (`review.internal`, `review.external`). With none, nothing checks the agent's work except your tests, and Hail refuses to merge by itself unless you set `merge.allow_unreviewed`.

### Which stages for which repository

Each repository can run a different mix ([stages.md](stages.md)):

| Choose                                                                 | When                                                                                                                                     | Avoid it when                                                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Every stage](../examples/process-full.yaml)                           | Hail merges, or a mistake is expensive.                                                                                                  | The external reviewer is slow or often out of quota. Every pull request then waits for it.     |
| [No external review](../examples/process-no-external-review.yaml)      | You have no outside reviewer, the code may not leave your systems, or a person merges anyway.                                            | All your agents use one model and Hail merges. They then share the same blind spots.           |
| [Only the fixer](../examples/process-fixer-only.yaml), a person merges | People review every pull request already and want help with the repairs. It is also the cheapest mix: no agent run is spent on a review. | Your tests are weak, or nobody has time to read. Then nothing catches a wrong fix.             |
| Reviews, but no fixer (`fix.enabled: false`)                           | You want a second pair of eyes and people write all the code.                                                                            | Nobody answers findings. A `required` review then holds every pull request until someone does. |

Start a repository with more review than you think it needs. Switching a stage off later is one line.

**Silence is not approval.** A reviewer that is out of quota, times out or declines has not reviewed anything. Hail never reads that as a pass. Do not work around it by asking again without limit (`max_summons_per_head`, `silence`). [reviewers.md](reviewers.md) is the setup guide: which reviewers exist, a [quick setup](reviewers.md#quick-setup) and a [full one](reviewers.md#full-setup).

The [security gate](security-gate.md) is separate and needs no model. Leave the secret scan on, add a vulnerability source, and ask for a person's approval on sensitive paths (`security.risky_changes`).

## One busy repository or many repositories

These scale in different ways, because merge conflicts happen inside a repository and almost never between repositories.

**In one busy repository, conflicts and merging set the pace.** Once several pull requests are open they start to touch the same files. Each merge also puts all the others behind the base branch. Adding agents then makes things slower: more conflicts, longer waits and reviews of commits that are already out of date.

- Count the pull requests **being worked on**, not the open ones. About half a dozen at once worked well for us. Many more can be open and waiting without harm.
- Finish before you start. A pull request that is nearly done should come before a new one.
- Use a merge queue (below).

**Over many repositories, work runs in parallel.** Two pull requests in different repositories do not conflict, so you can run more in total. The limits become the machine, the model allowance and the code host. One busy repository cannot make the others wait for ever, because repositories take turns: a free slot goes to the one served longest ago ([several repositories](deployment.md#several-repositories)). `queue.max_working` keeps one repository from filling every slot.

- Keep the half-dozen limit for each repository, and add a total limit for the installation.
- Give each repository its own daily budget (a `budgets.limits` entry with `scope: repo` and no `id`).
- If two changes in different repositories depend on each other, merge them in order by hand. Hail treats them as unrelated.

Three settings cap the work. `jobs.concurrency` counts the heavy jobs of each worker, so two workers double it. `jobs.max_heavy_jobs` counts them over all workers, and `queue.max_working` counts the pull requests worked on in one repository ([limits across workers](deployment.md#limits-across-workers)).

**Planned:** ordering of pull requests that touch the same files. Until then, opt in only one of them at a time.

## Splitting work so pull requests do not collide

Most conflicts come from a few shared files: lockfiles, shared configuration files, lists that register every module, index files that re-export everything, and numbered migrations.

- **Split by module, not by step.** One pull request changes one part of the code.
- **Put new work in new files.** Keep the edit to a shared file to one line.
- **Stop sharing the file at all where you can.** One small changelog file per pull request replaces a changelog everyone edits. The optional `changelog-fragment-required` [rule](rules.md) can enforce it; set its `paths` to the fragment folder only, because by default an edit to the shared file counts too.
- **Regenerate lockfiles; never merge them as text** (`sync.lockfiles`). A text merge can produce a lockfile that looks right and is not. Give Hail the command that rebuilds it, in a form that runs no scripts. Do name every lockfile whose name is unusual: Hail would take a conflict in it for ordinary text and give it to an agent. See [Lockfiles](configuration.md#lockfiles).
- **Order the ones that must overlap.** Finish and merge the first, then opt in the second. The same goes for a pull request built on top of another: hold it until its parent has merged.
- **Reserve numbers early,** for example for migrations.
- **Bring in the base branch before a review, not after it.** Otherwise the review is spent on a commit that is about to change.
- **Let one person or one agent plan the split.** Several planners at once hand out the same work twice.

`sync.resolve_conflicts` lets an agent settle a real conflict. Treat it as a safety net: each one costs a run and a new review. When the same file keeps conflicting, `limits.update.max_attempts_per_file` stops the loop and says so; merge the pull requests that share the file one after the other.

**Use a merge queue in a busy repository** (**your side**; turn it on at the code host, then set `merge.mode: queue`). It tests a pull request together with what will merge before it, so nobody has to update every branch after every merge. Leave `sync.require_up_to_date` off with a queue, or you do that work twice. See [merging.md](merging.md).

## What runs out first as you grow

In the order we met them. Fix the first one that hurts; the next one then shows.

1. **Memory on the machine that runs agents.** Each agent brings a checkout, tools and often a build. A handful of agents was the practical limit of one machine for us.
   - **Setting:** start with `jobs.concurrency` at 2. Raise it by one while you watch free memory.
   - **Your side:** run full test suites in CI, not beside the agents. Keep `checks.commands` to quick checks. Add a second machine before you overload the first.
   - **Setting:** `jobs.min_free_memory` keeps a worker from starting another heavy job while less than that is free.
2. **CI capacity.** Every push by an agent starts CI, and a stuck run holds a place in the line.
   - **Your side:** run quick checks on each pull request and the heavy suite in the merge queue. Put a time limit on every CI job and cancel runs for old commits.
   - **Setting:** `checks.wait_timeout`, `checks.rerun`.
3. **Merging.** Merges happen one after another, and each one makes the others out of date.
   - **Your side:** a merge queue that tests several together. Smaller pull requests.
   - **Setting:** `merge.mode: queue`.
4. **Model allowance.** More agents use up a subscription window sooner.
   - **Setting:** `failover` for each role, budgets, and the `exhaustion` policy (next section).
5. **The code host's limits on writes.** Many comments, labels and pushes in a short time get an account slowed down.
   - **Setting:** `forges.<id>.pacing`: `write_spacing` is the gap between two writes, and `min_remaining` keeps some requests back.
6. **Disk.** Checkouts, caches and logs add up. A full disk often looks like a loop that has stalled.
   - **Setting:** keep `workspace.mode: ephemeral`. `workspace.max_disk` and `workspace.min_free_disk` keep new checkouts away from a full disk, and `cleanup.transcripts` bounds the logs of agent runs.
   - **Your side:** an alert on free disk. See [cleanup.md](cleanup.md).

The database was never the limit for us. Do not start by making it bigger.

## Budgets, and when a subscription runs out

- **Set a budget for each pull request first.** It stops one bad loop from spending everything. Then set a daily one for the installation.
- **Start with `agent_runs`.** It is easy to reason about: one review or one fix is one run. The examples allow 18 for each pull request, enough for the eight fixes and nine internal reviews that the default round limits allow. A reviewer that is an agent uses runs of its own on top. Add `tokens` or `cost_usd` when you have seen what normal looks like.
- **Decide now what happens when a subscription runs out.** By default Hail moves to the role's `failover` agent if there is one, and otherwise pauses until the allowance returns. Both are fine.
- **Two agents do not cover every case.** The reviewer is never the agent that wrote the fix, so with only two, some reviews wait when one runs out. A third agent closes that gap.
- **For reviews, waiting is better than a weaker reviewer.** A weak review looks like a pass. Choose a `failover` reviewer you would trust on its own, or leave the list empty.
- **Do not switch silently from a subscription to paid API use.** If you want that, configure the paid agent on purpose, with its own `cost_usd` budget.
- **A paused loop is healthy.** Nothing is lost. Do not restart or ask again; it will not make the allowance return.

See [budgets.md](budgets.md) for every option and for what is wired today.

## Starting safely

1. **Prepare the repository.** You need tests you trust and required checks on the main branch. A loop with weak tests produces wrong changes faster.
2. **Shadow, on one repository** (`mode: shadow`). Hail decides and logs what it would do, and writes nothing to the code host. Agent runs still cost tokens. Shadow mode has gaps today, one of them for private repositories: read [coexistence.md](coexistence.md) first.
3. **Live, with a person merging** (`mode: live`, `merge.mode: manual`). Opt in small, ordinary pull requests. Read every review and every fix.
4. **Let Hail merge** (`merge.mode: direct` or `queue`) when you agree with its verdicts almost every time.
5. **Add the next repository,** starting again in shadow. Do not add repositories and agents in the same week, or you will not know which one caused a problem.

Keep the list of `maintainers` short, use account ids, and keep the opt-in per pull request.

## Starting configurations

Complete files. For a first trial take `single-developer.yaml`: a worker starts with it. The others leave one choice to you, which `hail config check` names: `workspace.accept_detection_only`, explained in each file. Names, ids and models are placeholders. The figures are starting points, not measured optimums.

| File                                                         | For                              | What differs, and why                                                                                                                                                   |
| ------------------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [single-developer.yaml](../examples/single-developer.yaml)   | One person, one machine          | Polls, so it needs no public address. Two agent jobs at most. Internal review only, because you read and merge everything yourself.                                     |
| [small-team.yaml](../examples/small-team.yaml)               | A few people, a few repositories | Two agents that can stand in for each other. An external reviewer that only advises at first. Contributors may ask for a review or a fix; maintainers opt in and merge. |
| [busy-repository.yaml](../examples/busy-repository.yaml)     | Many pull requests in one place  | Built against conflicts: a merge queue and changelog fragments. Both reviews are required, because Hail merges.                                                         |
| [many-repositories.yaml](../examples/many-repositories.yaml) | One installation, many projects  | Strict shared defaults with small overrides. A daily budget for each repository, so that one cannot use up the allowance. New repositories start in shadow.             |

## Mistakes to avoid

- **Adding agents to a slow loop.** Find what is full first; see the list above.
- **Raising a limit because it was reached.** The limit did its job. Find out why first.
- **Killing a run because it is old.** Judge by silence, not by age.
- **Restarting workers without letting them finish.** You pay for the interrupted work twice.
- **Treating "no answer" as "yes".** It applies to reviewers, checks and agents alike.
- **Letting agents merge, close review threads or weaken tests to get a pass.** Hail keeps merging and threads away from agents. Set `fix.test_paths` so that a fix which deletes tests is not pushed.
- **Reviewing before the branch is ready.** The next push makes that review worthless.
- **Running full test suites next to the agents.** Both get slower, and memory runs out.
- **Forgetting to list a repository.** It gives no error on the pull request, only silence.
- **Running two bots on one repository** without naming each other's accounts (`foreign_bots`). They can answer each other without end.
