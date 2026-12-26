# Budgets and what happens when one runs out

Project Hail measures every agent run and enforces limits on what it spends. This page describes every budget setting, the single policy that decides what happens when something runs out, and what an operator sees. The reasoning behind spending few tokens in the first place is in [token-economy.md](token-economy.md).

> **Status (pre-alpha).** Every agent run of a worker reserves and settles its budget, and both kinds of exhaustion below go through the one policy. Tested with a scripted agent over Postgres; no real run was ever charged. `hail breaker list` and `hail breaker clear` exist; `hail usage` and `hail budget status` do not. Not built: probes (a pause that waits for one ends at the time of the probe, and the next ordinary run is the probe), the `downgrade` step and a warning at the soft limit. What the page says about them is the design.

## Two things can run out

1. **Hail's own budgets**: limits you configure.
2. **A provider's allowance**: a runner reports that its subscription window or credits are used up (`usage-exhausted`), that it is signed out or its key was revoked (`auth`), or that the tool is too old to run (`outdated`).

Both go through the same exhaustion policy, so there is one place to look and one set of behaviours to learn.

A provider being briefly overloaded (`capacity`) is **not** exhaustion. It is a transient error: the job is retried with backoff and no breaker opens.

A breaker pauses a runner for everyone, so a false trip is expensive. A provider failure counts only when all of these hold:

- the failure class was read from the tool's own error channel or its final error event, not from ordinary output (an agent can print any text, including an error message it found in a file);
- the run exited by itself, rather than being killed by a watchdog, a timeout or the host;
- an `auth` failure is about the runner's own sign-in. An agent that failed to authenticate to the code host proves nothing about the runner: agents hold no code-host credentials by design.

## Budget rules

A budget rule has a scope, a window, a unit and a limit.

```yaml
budget:
  rules:
    - id: pr-tokens # stable name; appears in notices and reports
      scope: thread
      window: per_pr
      unit: tokens
      limit: 400000
      soft_ratio: 0.8 # optional; warn at this fraction of the limit
```

| Setting      | Values                                                           | Meaning                                                                                                                           |
| ------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | any name without whitespace or `:`                               | Identifies the rule. Renaming it re-arms its notices.                                                                             |
| `scope`      | `run`, `thread`, `repo`, `runner`, `global`                      | What the limit applies to: one agent run, one pull request, one repository, one runner, or everything.                            |
| `window`     | `per_run`, `per_pr`, `per_day`, `per_month`, `rolling` + `hours` | The period counted. Calendar windows (`per_day`, `per_month`) use UTC so every host agrees.                                       |
| `unit`       | `tokens`, `cost_usd`, `agent_runs`, `rounds`, `wall_clock`       | What is counted. `wall_clock` is in seconds. `cost_usd` counts reported cost, plus the held estimate of a run that reported none. |
| `limit`      | a number greater than zero                                       | The hard limit.                                                                                                                   |
| `scope_id`   | optional thread key, repository slug or runner id                | Restricts the rule to that one thread, repository or runner. Without it the rule applies to each separately.                      |
| `soft_ratio` | greater than 0, at most 1; default `0.8`                         | The fraction of the limit at which one warning is raised.                                                                         |

Combinations that make no sense are refused when the rules are loaded, not discovered later: scope `run` goes with window `per_run` and nothing else; `per_pr` needs scope `thread`; `rounds` needs scope `thread`; a rolling window needs `hours` greater than zero.

Three short-hand settings cover the common cases and expand to ordinary rules:

| Short-hand              | Expands to                                           |
| ----------------------- | ---------------------------------------------------- |
| `budget.per_pr_tokens`  | `thread` / `per_pr` / `tokens`, id `per-pr-tokens`   |
| `budget.per_day_tokens` | `global` / `per_day` / `tokens`, id `per-day-tokens` |
| `budget.max_rounds`     | `thread` / `per_pr` / `rounds`, id `max-rounds`      |

### How a rule is evaluated

Before an agent run starts, Hail estimates what the run will add and checks every rule that applies:

- **hard**: the limit is already reached, or the run would cross it. The run does not start; the exhaustion policy decides what happens.
- **soft**: the projection is at or past `soft_ratio`. The run proceeds, and one warning is raised per rule and window.
- otherwise the run proceeds silently.

Every rule at its hard limit is reported, narrowest scope first. Limits are never averaged or traded off against each other.

A `run`-scoped rule is different in one respect: the ledger only learns a run's numbers when the run ends, so per-run caps on tokens, cost and wall-clock time are also handed to the runner to enforce while the run is in flight.

## Accounting

Accounting is conservative and visible.

- **Reserve, then settle.** A ledger row with the estimate is written before the run starts and replaced with the real numbers when it ends. Until then the estimate counts as spend, so a crashed run still counts and two concurrent runs cannot both squeeze under a limit.
- **Cost is held too.** When the estimate carries a cost, the reservation holds that cost as well as the tokens, so concurrent runs cannot together overrun a `cost_usd` limit that each of them fits under alone. Settling replaces the held cost with the reported one.
- **Idempotent.** A run is recorded once however many times its job is delivered; settling twice changes nothing.
- **Reservations expire, spend does not.** Every reservation carries an expiry time. If a run has not settled by then, a periodic tick marks the row `expired` and its estimate stays counted as estimated spend: nobody knows what such a run consumed, so nothing is refunded on a guess. A settle that arrives late still replaces the estimate with the real figures. A run that never started releases its reservation at once; if that release arrives only after the reservation was marked `expired`, it still clears the held estimate, because the one thing known about that run is that it spent nothing. A settled run is never dropped.
- **A lost settle is reported.** `BudgetLedger.settle` returns false, and logs `budget.settle.failed`, when it finds no reservation to settle: real usage that could not be recorded is a fault, not a no-op.
- **Atomic.** The budget check and the reservation happen in one transaction (`BudgetLedger.reserve`), so two workers starting at the same moment cannot both pass a limit that has room for only one of them.
- **A rename keeps the spend.** When a repository is renamed or transferred, the usage of its pull requests moves to the new name as soon as any of them is seen again, found by the immutable repository id the code host reports. The ledger itself stores the name, not that id, and budgets are summed by name; a code host that reports no id cannot be followed. A `scope_id` in the configuration that names the old slug or thread key must be updated by hand.
- **Estimated versus reported.** When a runner reports token counts, they are used as they are. When it does not, Hail estimates from the size of the prompt and of the output (three characters per token, deliberately high) and marks the row `estimated`. Totals that include an estimate say so.
- **Rounds come from verdicts.** A round is counted from recorded review verdicts; a run that failed or hung is not a round. When the verdict count is not supplied, the ledger's own count of rounds is used, which can only be higher.
- **Per head and step.** Each ledger row carries the head commit and the role, so spend can be reported and limited per thread, head and step. Retry limits are counted the same way; see [token-economy.md](token-economy.md).
- **Cost is never invented, and silence is not zero.** No price list is used to make up a cost. When a runner reports no cost, the run settles at the cost its reservation held, and the row stays marked `estimated`; it is never recorded as zero dollars, because then a runner without prices could spend past every `cost_usd` limit. A run whose estimate has no price either holds, and settles at, the unpriced ceiling (`budgets.unpriced_reservation_usd`). A cost a runner did report, including zero, is used as it is.

## The exhaustion policy

When a rule hits its hard limit or a runner reports exhaustion, one pure function, `decideExhaustion(event, state, config)`, returns one action. It walks an ordered list of steps and takes the first one that applies.

| Step        | What it does                                                                                                                                                                            | When it does not apply (the next step is tried)                                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `failover`  | Routes the role to another runner: its own `runners` list, or the role's failover list. Logged as `assignment.failover`. When a runner ran out, that runner is also paused (see below). | No listed runner is unpaused, meets the role's minimum enforcement and model floor, and has budget left.                                                                                         |
| `downgrade` | Same runner, cheaper `model` and/or `effort`. Logged as `assignment.downgrade`.                                                                                                         | The role may not be downgraded (review roles); already downgraded; nothing to change; or the runner is signed out or outdated.                                                                   |
| `pause`     | Opens a breaker for the scope. Affected jobs go back to the queue **without spending an attempt** and **without a notice per job**.                                                     | The budget is per run (a single run cannot be paused), the run does not fit but a smaller one still does (or nothing was spent yet), or `until: reset` on a budget that never resets (`per_pr`). |
| `stop`      | Blocks the scope with exactly one notice.                                                                                                                                               | Always applies.                                                                                                                                                                                  |

If no step applies, the answer is `stop`. Hail never loops and never continues silently.

`pause` takes `until`:

- `reset`: for a provider, the reset time the provider stated, when the adapter could read one; otherwise a cheap probe is repeated with backoff (15 minutes, doubling, at most 6 hours; configurable). For a budget, the end of its calendar window; a rolling window is re-checked with the same backoff.
- `duration`: a fixed length of time.
- `manual`: until an operator resumes it.

**A failover pauses the runner it leaves.** Assignment decides from breakers alone, so a failover that left the exhausted runner unpaused would send the next run straight back to it. When the thing that ran out is a runner (a provider report, or a `runner` budget), the decision carries a breaker for that runner: until the stated reset time when one is known, otherwise until a periodic probe succeeds. An operator can resume it earlier. A failover configured for some other scope pauses no runner.

**A signed-out or outdated runner stays out until an operator resumes it.** After a failover caused by `auth` or `outdated` the breaker on the runner left behind is manual: it has no end time and no probe, because only a person can sign in again or update the tool. The decision carries exactly one operator notice for it, saying which runner needs attention and where the work went. A failover caused by `usage-exhausted` is different: it ends by itself, so its breaker keeps probing and it is logged, not announced.

**Review is paused, not downgraded.** The reviewer role has a model floor: a weaker reviewer silently lowers the bar. A `downgrade` step never applies to a review role, and a failover runner must be at or above the floor, so when nothing suitable is left the review waits.

Two guards run before any step:

1. **A run that already produced a valid result is completed**, whatever ran out. Paid work is not repeated.
2. **A capacity error is a retry**, never exhaustion. It does not reach the policy at all.

### Defaults

| Event                         | Default steps                                       |
| ----------------------------- | --------------------------------------------------- |
| provider `usage-exhausted`    | `failover`, then `pause` until `reset`              |
| provider `auth` or `outdated` | `failover`, then `pause` until `manual`             |
| `run` budget                  | `stop`                                              |
| `thread` budget               | `stop`                                              |
| `runner` budget               | `failover`, then `pause` until `reset`, then `stop` |
| `repo` budget                 | `pause` until `reset`, then `stop`                  |
| `global` budget               | `pause` until `reset`, then `pause` until `manual`  |

**What a used-up global budget looks like.** The first run that finds the budget reached, or too little left for the smallest configured run, opens one pause of everything until the budget resets. The jobs of all pull requests wait for that time in the queue, none of them gets a notice, and all go on by themselves afterwards, also when the budget resets once a month only. `hail breaker list` shows the pause with the reason `budget` and its end; `hail decisions` shows it too and says which pull requests wait for it. The log has one `breaker.opened`, and `hail_budget_exhaustions_total{scope="global",action="pause"}` goes up by one. If you raise the budget in the meantime, end the pause with `hail breaker clear global`.

A run that is too large for what is left, while a smaller one still fits, is different: only its pull request stops, with one notice that says how much is used, how much the run is expected to add and what a person can do. Nothing is paused. The smallest run is the smallest estimate among the configured roles that count against the budget: all of them for a global budget, those of the repository or of the agent for theirs. An agent budget still fails over first, and a failover pauses the agent it leaves.

A budget that is smaller than a single run is similar: with nothing spent, waiting would not help. That pull request stops with one notice that says so, and nothing is paused, because another run may fit.

Runs that are still going count with their estimate. So a pause may open although the runs then turn out cheaper than estimated; it still lasts until the reset, or until you clear it.

A global pause stops agent work only. Webhook ingest and short jobs (routing, gates, merges, notices) keep running.

### Overriding the steps

```yaml
exhaustion:
  policies:
    provider.usage-exhausted:
      - failover: [local-model]
      - downgrade: { effort: low }
      - pause: { until: reset }
    budget.thread:
      - stop
  rule_policies:
    pr-tokens: # steps for one rule, by id; overrides the scope's list
      - pause: { until: manual }
  probe: { base_seconds: 900, max_seconds: 21600 }
  webhook: false # also send stops and pauses to the outbound webhook
```

## Breakers

A pause is a breaker: a durable row saying "no agent work in this scope for now". Scopes are `runner:<id>`, `repo:<slug>`, `thread:<key>` and `global`.

| Resume mode | Closes when                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------- |
| `probe`     | A cheap probe succeeds. Exactly one worker runs each due probe; a failed probe schedules the next with backoff. |
| `time`      | The stated time passes.                                                                                         |
| `manual`    | An operator resumes it.                                                                                         |

**A pause follows its repository through a rename.** The breaker of a `repo` scope stores the immutable repository id the code host reports, and a pull request is paused by that id first. After a rename or transfer the pause is listed under the new name. A repository that takes the old name is not paused by it and cannot lift it; until the paused repository is seen again, its breaker is listed as `id:<repository id>`, and an operator closes it under that name. A pause is always opened through a pull request of the repository, so it finds the right one even when the work that opens it still has the old name. Only where the code host reports no id does the pause apply to whatever has the name; so do pauses stored before the id was. When the repository that has the name is renamed and its id is known by then, the pause goes with it. On a code host that reports no id, a rename leaves the pause behind under the old name: open it again under the new one.

Opening a breaker that is already open changes nothing, which is what makes the operator notice happen once. If a breaker cannot be read, agent work is treated as paused: failing closed costs a delay, failing open costs money.

## Notices: exactly one

- **Warning** (soft threshold): one per rule, scope and window.
- **Stop or pause**: one per scope and window, even when several rules of that scope ran out. A provider outage has no window of its own, so it notifies at most once per runner per UTC day.
- **A pause only a human can end is always announced.** Its notice key is unique per opening, so an earlier notice can never suppress it, and the same holds for a breaker an operator opens by hand and for the manual breaker a failover leaves on a signed-out or outdated runner. A pause nobody was told about looks like a hang.
- A thread-scoped or run-scoped event posts on the pull request. Wider scopes notify the operator (log event, and the outbound webhook when enabled), not every affected pull request.

Each notice states three things: **what ran out**, **what was preserved**, and **how to resume**.

| Log event              | Meaning                                         |
| ---------------------- | ----------------------------------------------- |
| `budget.warning`       | A rule passed its soft threshold.               |
| `budget.stopped`       | A scope was stopped.                            |
| `breaker.opened`       | A scope was paused.                             |
| `assignment.failover`  | A role moved to another runner.                 |
| `budget.settle.failed` | Actual usage of a run could not be recorded.    |
| `assignment.downgrade` | A role continues with cheaper settings.         |
| `runner.capacity`      | A transient capacity error; the job is retried. |

## Paid work is never lost

When exhaustion, or any kill, cuts a run short before it produced a valid result, the decision carries `preserveWork: true`: the host must capture the workspace's uncommitted and unpushed changes as a patch tied to the pull request and its head commit before the workspace is released. The next run, on the same runner or a failover runner, is told the patch exists and may apply it.

The patch is stored in the database, not on disk, because the next run may be on another host. It is kept with the head commit it was made on, the commit it applies to, its size and a SHA-256 digest, and it is checked before it is offered:

- a patch whose digest no longer matches is treated as absent;
- a patch is offered only while the pull request's head is still the head it was made on, or a descendant of it; unknown ancestry counts as moved;
- a patch over the size cap (5 MiB by default) is not offered;
- a patch is handed to exactly one later run;
- old patches are removed by retention in bounded batches.

**Ending a pause by hand.** `hail breaker list` shows every open breaker with its scope, reason and end. `hail breaker clear <scope>` closes one, for example `hail breaker clear runner:hosted`; the audit table records who did it (`--by <name>`, by default the operating system's user name). Waiting jobs are due at once. A job may wait for a limited time only (24 hours by default; as long as it takes when a budget with a known reset is used up) and then ends as failed; those that ended that way since the pause opened are queued again, unless their pull request has had a later job of the same kind. If the pull request was already told that the step had failed, one more notice says that work resumed; if that notice was still waiting, it is dropped.

Each breaker open, replacement and close is written to an audit table with the actor.

## Worked examples

### A subscription runs out mid-day: fail over to a local model

The reviewer role runs on runner `hosted` with failover list `[local-model]`. At 13:45 UTC the runner reports `usage-exhausted` with a reset at 18:00.

1. Default steps: `failover`, then `pause` until `reset`.
2. `local-model` is not paused, meets the role's minimum enforcement and has budget left, so `failover` applies.
3. Result: `failover` from `hosted` to `local-model`, log event `assignment.failover`, no notice. A breaker pauses `runner:hosted` until 18:00, so later runs also go to `local-model` until then. If the run was cut short, its changes are saved as a patch and offered to the run on `local-model`.

Without a usable failover runner the result is a pause of `runner:hosted` until 18:00, when it ends on its own. Jobs for that runner are re-queued without spending attempts; the operator is notified once.

### A pull request hits its token cap: stop with one notice

`budget.per_pr_tokens: 400000`. A pull request has used 330 000 tokens and the next fixer run is estimated at 90 000.

1. At 320 000 (80%) the thread received one warning.
2. 330 000 + 90 000 would cross the limit, so the rule is at its hard level and the run does not start.
3. Default steps for a thread budget: `stop`.
4. Result: the thread is blocked and one notice is posted on the pull request: the budget `per-pr-tokens` is used up; pushed commits and posted reviews are unaffected; raise or remove the budget and ask for a new review to continue. Later events on the same pull request do not post it again.

### API credits are exhausted: pause until an operator resumes

A runner using an API key reports `usage-exhausted` with no reset time, and you prefer not to probe an account that needs a top-up:

```yaml
exhaustion:
  policies:
    provider.usage-exhausted:
      - pause: { until: manual }
```

Result: breaker `runner:<id>` opens with resume mode `manual`. Agent jobs for that runner wait in the queue without spending attempts; other runners and all short jobs keep working. The operator is notified once and resumes the runner after adding credits.

## What the operator sees

- One warning before a limit is reached and one notice when it is, each saying what to do next.
- Log events from the table above, with the rule id, scope, window, used amount and limit.
- Totals per pull request and per day from the usage ledger, with estimated figures marked.
- Tokens per merged pull request and tokens per finding closed.
- Open breakers with their scope, reason, resume mode and expected end.
