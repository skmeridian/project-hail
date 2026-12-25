# Coexistence and migration

How Hail shares a code host with another bot, how two Hail instances are kept off the same repository, and how to move a repository to Hail without a day on which two systems both act on it.

**Status.** Hail is pre-alpha and none of this runs end to end yet. On `main` today:

- The configuration keys ([`routing.owned_repos`](configuration.md#routing), a repository's `mode`, a forge's `foreign_bots`) are parsed and validated.
- The ownership lease exists as a library: the contract, a Postgres store with its migrations (`113_repo_ownership.sql`, `114_repo_ownership_epoch.sql`), a fence for write transactions (`src/core/ownershipFence.ts`), and the pure decision `mayActOn` (`src/core/ownership.ts`). **Nothing calls it yet**, so today two instances are kept apart by configuration only.
- The forge write guard exists as a library too (`guardWrites` in [`src/forge/writeGuard.ts`](../src/forge/writeGuard.ts)): it wraps the code-host client and holds every write back in `shadow`. The `git push`, the credential for it and a reviewer's summon actions go through the same guard. **Nothing composes it yet.** Until the worker wraps every client in it, treat `mode: shadow` as a statement of intent, not a guarantee.

## Three layers, each fails closed

| Layer           | Question it answers                                     | Where it lives             | If it cannot be answered |
| --------------- | ------------------------------------------------------- | -------------------------- | ------------------------ |
| Routing         | Is this repository configured for this instance at all? | The configuration file     | The event is dropped     |
| Ownership lease | Is this instance the one that holds the repository now? | The `repo_ownership` table | No work is done          |
| Mode            | May this instance write to the forge, or only decide?   | The repository's `mode`    | Writes are refused       |

Routing is a promise the operator makes. The lease is how Hail checks that promise against every other instance that uses the same database, because configuration files drift and a migration between hosts has a moment when two of them list the same repository.

## Sharing a forge with another bot

Another bot here means any other automation that comments, labels, pushes or merges: an older system that Hail is replacing, or a different tool altogether.

- **Give each repository to one system.** List under `repos` only the repositories Hail should serve, or list them all and name Hail's share in `routing.owned_repos`. An event for any other repository is dropped before any work.
- **Name the other bot's accounts** in the forge's `foreign_bots`. A write by one of those accounts never starts work and is never trusted as a human's or as Hail's own. Without this, two bots can answer each other without end.
- **Do not share a consent label, command words or marker prefix** with the other system. Hail acts only on a pull request that carries its own opt-in; a label both systems read opts a pull request into both.
- The other bot does not take part in Hail's lease. Nothing in Hail can stop it from acting; keeping it off Hail's repositories is done in that bot's own configuration.

## Two Hail instances

Two instances may run against the same database on purpose (two hosts for capacity) or by accident (a copied configuration file, a host that was meant to be retired). For job claiming that is fine: a job is claimed by one worker. The lease covers what job claiming does not: scheduled work, reconciliation and anything else an instance starts on its own for "its" repositories.

How the lease behaves:

- One row per repository holds the instance that owns it and when that ends. The key is the forge's base URL plus the repository's immutable id, so two instances that give the same forge different names in their configuration still contend for the same row, and a rename does not free the repository. A repository whose immutable id is not known is refused: its path is no substitute, because a path can change hands.
- An instance takes the lease when nobody holds it, extends it while it works, and releases it on a clean stop. Extending is an idempotent `hail tick` task; no in-process timer holds it.
- **Another instance gets the repository only after the lease has expired.** A crashed instance therefore blocks its repositories for at most one lease length; a clean stop frees them at once.
- Extending and releasing are checked against the instance id. An instance whose lease was taken over learns it on its next attempt and must stop.
- Every newly taken lease has a higher **epoch** than any before it, also after a release and also for the same instance. Work remembers the epoch it was decided under. A write to the forge is refused when the epoch has moved on. For Hail's own database writes there is a fence that a transaction checks first and holds until it commits, so a takeover waits for it. The stores for thread state, waits, effects, holds, retry budgets, preserved work, verdicts, consent, limit grants, step budgets and budget reservations require it, and so does the job queue for writes made without a job lease (`src/core/README.md` lists them).
- Expiry is judged by the database clock, so hosts whose clocks disagree still agree on who holds a lease.
- Before work for a repository, and again before each side effect, the instance reads the lease and asks `mayActOn`. The answer is yes only when the repository is listed, routed to this instance, not `off`, and the lease names this instance. No lease, another instance's lease, or a lease that could not be read all mean no.

Each instance needs an id that is the same after a restart (or it waits out its own old lease) and different from every other instance. Two instances that do not share a database cannot see each other's leases; for them, routing is the only separation, and `hail config check` on both files is the only check.

Choose the lease length as the longest time you accept a repository going unserved after a crash, and extend at a third of it or less.

## Shadow mode

`mode: shadow` on a repository means: take events in, run the whole decision process, and log every write Hail would have made as an `effect.would` event (the operation, the target, and the arguments with secrets removed and long text cut), while sending nothing to the forge. Reads still happen.

The guard covers every way out, not only the code-host API. A `git push` runs its checks, then logs `effect.would` with the commit it would have pushed and does not contact the remote. A request to an external reviewer is a comment or a review request like any other and is held back the same way. With `mode: off` each of these is refused.

Credentials are held back as well, so that no code Hail runs through the guard is given a token that could push. This is a rule about what is handed out, not about what exists: the forge adapter still holds the credentials it was configured with and could mint a write token, so for a stronger guarantee give the instance credentials that cannot write. The credential for pushing is released only in `live`, and the push accepts only the credential that was released to it. The credential for cloning is handed out in shadow only when the forge minted it without write access. The GitHub adapter can ask for a token limited to reading repository contents (its `fetchTokens` option), but nothing in Hail configures that yet, so for now a private GitHub repository cannot be cloned in shadow mode either. The other forge adapters cannot do that yet, so **a private repository on GitLab, Gitea, Bitbucket or Azure DevOps cannot be cloned in shadow mode**: Hail withholds the token (logged as `credential.withheld`) and the clone is attempted anonymously.

What shadow mode does not hold back: agent runs still cost tokens (a review is needed to know what Hail would have said), and Hail still writes its own state to its database. A shadowed write is recorded in the effect ledger flagged as shadow, so a shadow run moves through the same states as a live one (it does not, for example, plan the same step again on every event). A flagged record never stands for a real write: once the repository goes live, each effect happens once for real.

### Switching the mode

A worker process reads each repository's mode from the configuration it loaded at start and keeps it, so a changed file does nothing until a worker starts with it. During a rolling restart, or while a supervised old generation finishes its jobs (up to `supervisor.drain_timeout`, two hours by default, before an operator is told), two processes can hold different modes. What happens then depends on the direction:

- **Stricter (`live` to `shadow` or `off`, or the repository is no longer listed): at once.** Before its first job, a starting worker records the mode of every repository in Postgres (`runtime_config`, with an audit row for each switch). Before every write that would really be sent, a worker reads that record; if it does not say `live`, or cannot be read, the write is refused and the job starts over later. A job that starts after the switch, also in the older worker, runs in the stricter mode from its first step: in `shadow` it logs what it would have sent. The state Hail keeps itself, such as a verdict, is stored as shadow from then on, also by a job that was already running. The record is read immediately before each request, not in one step with it, so a request that was already on its way, or left in that moment, is not called back.
- **Looser (`shadow` or `off` to `live`): when the old worker has ended.** A process never writes in a looser mode than its own configuration says, so jobs of the old one stay held back. **Drain the workers for this direction**: stop them so that they finish the job they hold and exit, change the configuration, then start them again.

The record is that of the worker that started **last**. Do not start a worker with an older configuration after a switch, for example from an autoscaler that still has the old file: it would record the old mode again. A repository moved to another Hail instance is protected by the ownership lease, not by this record.

Hail does not depend on the drain to keep its own records right:

- A job reads the mode once, when it starts, and keeps it. Should the mode change inside the process, the job stops before its next write to the code host and starts over in the new mode; it never holds a push back and then announces it. The same holds for what it stores: a verdict, a round or an opt-in of a job that began in shadow mode stays marked as shadow, also when the repository has become live by then.
- What a job held back is recorded as held back, so it is done for real once the repository is live.

A write that was already sent stays sent.

## Moving a repository to Hail

1. **Name the old system.** Add its accounts to `foreign_bots`. Give Hail its own consent label and command words.
2. **Shadow.** List the repository with `mode: shadow`. Leave the old system in charge. Compare Hail's `effect.would` events with what the old system actually did on the same pull requests: the same verdicts at the same commits, the same merges, no notice the old system would not have posted.
3. **Drain.** Stop the old system from starting new work on the repository and let what it has in flight finish. Two systems must never both be live on one pull request; there is no lease between Hail and a foreign bot, so this step is the operator's.
4. **Go live.** Remove the repository from the old system's configuration, drain Hail's workers (see [Switching the mode](#switching-the-mode)), then set `mode: live`. Hail starts from the pull requests' current state on the forge; it does not import the old system's history.
5. **Back out** by setting `mode: shadow` or `off` again and starting a worker with it; workers that still run stop writing at once. `off` refuses writes outright.

Moving a repository from one Hail instance to another is the same shape with the lease doing step 3: take the repository out of the old instance's `owned_repos` and stop it cleanly (it releases the lease), or let its lease expire; the new instance takes the lease on its next tick.
