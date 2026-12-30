# Deployment

Project Hail is one codebase that runs in three shapes: on a virtual machine, as containers, or with serverless webhook ingest. This page explains the roles, which role can run where, and the files under [`deploy/`](../deploy/README.md) for each shape.

> **Status: pre-alpha.** This page describes the deployment design and the pieces that exist. Today the container image builds and runs `hail --version` and `hail config check`, and the AWS Lambda and Azure Functions ingest wrappers and the container health check are implemented and unit-tested. `hail migrate` applies pending migrations to the database named by `HAIL_DATABASE_URL` and is safe to run again or from several hosts at once. `hail worker --mode loop|once|drain` runs, in shadow mode unless a repository says `mode: live` (see [What the worker can do today](#what-the-worker-can-do-today)). `hail poll --once` queues jobs for changes it finds by polling (see [Installations without inbound webhooks](#installations-without-inbound-webhooks)). `hail serve` receives webhooks and queues jobs (see [Receiving webhooks](#receiving-webhooks)). `hail tick` runs the scheduled work once (see [Scheduled work](#scheduled-work-hail-tick)). `hail gc` cleans the host it runs on ([cleanup.md](cleanup.md#running-it)). `hail --version` names the package version and the commit it was built from. `hail doctor` checks an installation and writes nothing. `hail report` writes one local file for a bug report and sends nothing. A nightly database dump and a watcher that runs `hail doctor --quick` are systemd units; they have never been installed. Names, flags and settings may change before v0.1. Nothing here has been run in production.

## The simplest set-up

**For a first trial follow [Try Hail in shadow mode](try-shadow-mode.md).** It has every step and a complete configuration. **For a service that stays up, follow [Install Hail](setup.md).** That page is the permanent install, from an empty Linux machine to a worker that can go live on GitHub. The units in `deploy/systemd` ran on 2026-12-28 in an empty Ubuntu 24.04 container with systemd, by the steps of `docs/setup.md`, with an invented App and no agent signed in; they have not run on a real host. A transient systemd unit did run the shadow poll; it is not those files.

One worker and a Postgres database are a whole installation:

1. Set `routing.instance_id` and `forges.<id>.polling.enabled: true` in the configuration, and the connection string in `HAIL_DATABASE_URL`.
2. Run `hail migrate`.
3. Run `hail worker --mode loop --capabilities agent`. It takes short jobs and agent jobs, and needs `git`, a workspace and the agent CLIs you configured (see [What the worker can do today](#what-the-worker-can-do-today)).

By itself the worker asks the code host for changes every `polling.interval`, takes back the jobs of dead workers, and deletes old rows from the database. **It needs no timer, no public address and no webhook.** It also cleans the disk of its own host. It writes to the code host only for a repository in `mode: live`.

### A private repository

In shadow mode Hail clones only with a credential that cannot write. On GitHub there are two ways.

A GitHub App (recommended). Hail asks for a short-lived read-only token for each clone by itself:

```yaml
forges:
  main:
    kind: github
    auth: { type: app, app_id: 12345, private_key: "${env:HAIL_APP_KEY}" }
```

Or a token, with a second one of the same account that can only read. Hail reads and clones with the second one:

```yaml
forges:
  main:
    kind: github
    auth:
      type: token
      token: ${env:HAIL_TOKEN}
      read_token: ${env:HAIL_READ_TOKEN}
      # Only after you checked in the token's settings that every permission is a read one.
      accept_unproven_read_token: true
```

The read token must be a fine-grained one, because a classic token that can read a private repository can write to it too. According to GitHub's documentation a fine-grained token cannot read the check runs of a private repository, because there is no such permission for it. Hail then cannot see that a required check is green, so use an App where checks count. [The permissions](forges/github.md#app-permissions-by-operation) of an App are listed there.

**With `token` alone a private repository cannot be cloned in shadow mode.** The log then says `credential.withheld`, and no review starts.

GitHub does not tell Hail what a fine-grained token may do, so a worker starts with one as `read_token` only when you [accept that](forges/github.md#a-token-that-can-only-read) with `accept_unproven_read_token`. An App needs no such trust.

### When to add a part

| Add                      | When                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `hail serve`             | Hail should react within seconds: it [receives webhooks](#receiving-webhooks).                    |
| More workers             | One host is not enough, or short jobs should not wait for agent jobs.                             |
| `hail tick` from a timer | No worker runs in loop mode, and the scheduled work should not wait for the next run-once worker. |

## Publishing status to a website

A report holds names of repositories, numbers of issues and pull requests, states, reasons, times, review results, what happened to each and when, and the newest runs of each with model, effort, tokens and cost. It also says which AI programs are paused and why, whether merging is stopped, and which kind of job has been due longest. It holds no title, branch, comment, file, person, machine or raw error, and no name that you gave to an agent, a reviewer, a sign-in or a budget. `hail publish-status` makes one read-only snapshot and one signed `PUT`. Its systemd service has a separate `/etc/hail/publish.env` containing only `HAIL_READ_DATABASE_URL`, `HAIL_WEBSITE_PUSH_SECRET` and `HAIL_CONFIG_FILE`; its timer starts every two minutes and does not replay missed runs. The file belongs to root with mode 0600; systemd reads it before it changes to the user. With another `website.push.every`, set the same time in the timer. Set `website.push` in the configuration as described in [configuration](configuration.md#website). A receiver exists at [`deploy/cloudflare`](../deploy/cloudflare/README.md), but it has never been uploaded to Cloudflare. It can also [write a mail when reports stop](../deploy/cloudflare/README.md#a-mail-when-reports-stop), which notices a computer that is off. The service and timer have never been installed on a host.

### The site on the computer that runs Hail

`hail site` shows the same pages without Cloudflare. It reads the database itself, at most once in 10 seconds however many people look, and takes no reports. People can change settings and the order there too: [setup](setup.md#change-settings-on-the-website) says how. It can be used next to the site at Cloudflare.

The start page lists what Hail works on. Each issue and pull request has a page of its own with everything that was run for it. An address of one that you may not see gives the same answer as one that does not exist.

1. Register an OAuth app at GitHub with the callback address `http://localhost:8081/callback`. It needs no permission: it only tells who signs in.
2. Set `website.local` as described in [configuration](configuration.md#website).
3. Create `/etc/hail/site.env`, owned by root, mode 0600, with `HAIL_READ_DATABASE_URL`, `HAIL_WEBSITE_SESSION_SECRET` (random, at least 32 characters), `HAIL_WEBSITE_GITHUB_CLIENT_ID` and `HAIL_WEBSITE_GITHUB_CLIENT_SECRET`. Not the App key and not the main database account: the site needs neither.
4. Install and start [`hail-site.service`](../deploy/systemd/hail-site.service), and open `http://localhost:8081`.

It listens on `127.0.0.1` only and answers only for the host in `website.local.origin`. Plain HTTP is for this computer alone. For other computers put a reverse proxy that ends TLS in front, pass the `Host` header on, and use its HTTPS address as the origin and in the OAuth app. Safari keeps no sign-in over plain HTTP; use another browser there.

The unit and the sign-in at the real GitHub have never been tried on a host.

## Three roles, one program

| Role       | What it does                                                                                                                                                                | Needs                                                                                          | Lifetime                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **ingest** | Receives a webhook, verifies its signature over the raw bytes, normalises it, inserts a job                                                                                 | Postgres; an inbound HTTPS endpoint                                                            | Per request; holds nothing in memory         |
| **worker** | Claims jobs from the queue and runs them                                                                                                                                    | Postgres; outbound access to the code host; for agent jobs also a workspace and the agent CLIs | A loop, one job, or until the queue is empty |
| **tick**   | One pass of scheduled work: poll, take back jobs of dead workers, find missed closings, remind of forgotten holds, database retention. A running worker does this by itself | Postgres; outbound access to the code host                                                     | One short run, started by any timer          |

These rules make the roles separable:

- **All state lives in Postgres.** Local disk is cache and scratch only. A container, VM disk or function instance can disappear at any moment without losing work or a decision.
- **No role assumes it is long-lived or runs beside another.** Ingest and workers never talk to each other; they meet in the database.
- **No timer holds job state.** What is due stands in Postgres. A running worker does it, and `hail tick` does the same from cron, a systemd timer, a Kubernetes CronJob or a cloud scheduler. It is safe to run late, twice or concurrently. The backup and the doctor watcher are the exception, and they do not decide work: the watcher keeps a state file outside Postgres so a database outage still alerts once, and the recovery once.

### Worker modes

| Mode           | Behaviour                                            | Fits                                               |
| -------------- | ---------------------------------------------------- | -------------------------------------------------- |
| `--mode loop`  | Claim and run jobs until stopped                     | VM services, long-running containers               |
| `--mode once`  | Claim one job, run it, exit                          | A container or function started per job            |
| `--mode drain` | Run until the queue has nothing claimable, then exit | Cron, scheduled container jobs, serverless workers |

### Scheduled work: `hail tick`

`hail tick [--config <file>] [--schema <name>]` runs the scheduled work once and exits. **An installation with a running worker does not need it:** every worker does the work that is due by itself. A worker in loop mode asks the database every minute; one in once or drain mode asks after its last job and spends at most about a minute on it, or less when its `--time-limit` leaves less. The database hands each piece of work to one worker (`scheduled_task`), so more workers do not repeat it. A timer is useful where no worker runs for a long time. The work, in this order:

1. **Polling** (`ingest.poll:<forge>`), for each forge that has `polling.enabled`: the same pass as `hail poll --once`. A worker polls each forge every `polling.interval` of that forge. A repository that another process is polling at that moment is left out (`poll.repo.busy`).
2. **Queue upkeep** (`queue.reap`): jobs whose worker went silent for `jobs.lease` go back in the queue. A waiting job of a kind that this version no longer has ends as failed (`job.retired`). Every running worker does both on its own, more often.
3. **Closings nobody saw** (`threads.unseen`): it asks the code host about open pull requests that nothing has touched for a day, at most 20 per run, and queues the closing of those that are closed or merged. A worker does it every hour.
4. **Lost work** (`reconcile.enqueue`), unless `reconcile.enabled` is off: one job per served repository, which looks for open, opted-in pull requests nobody works on and plans them again; see [`reconcile`](configuration.md#reconcile). The job is done by a worker, which queues it itself every hour.
5. **Forgotten holds** (`holds.remind`): a hold by comment that is older than `notices.stop_reminder` (three days) is told once on its pull request: this queues the job that says it, at most 50 per run. `0` turns that off. A worker does it every hour.
6. **Pull requests another merger may merge** (`checks.clear`), where `checks.publish.clear` is set: one look at each of them, at most 50 per run, so that a new conflict with the base branch is settled. A worker does it every 10 minutes.
7. **Issues that wait** (`build.look`), in live repositories where `build.enabled` is on: a look at each issue whose next try has come, at one that a lost worker left in planning, and at one per repository when an issue could be planned now; at most 50 per run. A worker does it every 5 minutes. No issue is stored yet, because the intake of issues is off.
8. **Database retention** (`retention`): finished rows older than `retention.*` are deleted, in batches of `cleanup.batch_size`. A large backlog takes several ticks. What an open pull request still needs is kept; see [cleanup](cleanup.md). A worker does it every hour.

It needs `HAIL_DATABASE_URL`, the configuration and the code-host credentials, and it never writes to the code host. It may run late, twice or on several hosts at once: every task is idempotent and the database settles who gets which row. A task that fails does not stop the others.

Exit codes: 0 when every task did its work, 1 when one failed or the command could not start. A worker's own exit code does not depend on this work. `hail tick` does everything whether or not it is due, and tells the workers so. The log says what was done: `tick.done`, `tick.failed` and `tick.skipped` for each task, `retention.table` for each table.

It does not clean the disk.

### Worker capabilities: which jobs run where

### What the worker can do today

`hail worker --mode loop|once|drain [--capabilities short|agent] [--config <file>] [--schema <name>]` composes the whole graph (secrets, database, job queue, GitHub code host behind the write guard, repository ownership lease, handlers) and runs it. It reads the connection string from `HAIL_DATABASE_URL` and needs `routing.instance_id` in the configuration. It never migrates: it refuses to start unless the database schema is exactly the one its build ships (every migration applied, none unknown, none edited), and the message says to run `hail migrate`. Exit code 0 means the worker ended as asked, including "nothing to do"; 1 means it could not start, ended on an error, or a job it ran ended failed.

A worker acts only on repositories whose ownership lease it holds. It does not start when the lease cannot be read. A job for a repository that another instance holds, or whose lease cannot be read at that moment, goes back to the queue with its attempt refunded (`ownership.not-now`); it is never consumed.

What it is not yet:

- **The whole loop has run live in tests alone,** against an invented server. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail has not been tried on a real host. A repository is in shadow mode unless it says `mode: live`: every write to the code host is then logged as `effect.would` and nothing is sent. [Go live in steps](#going-live-in-steps).
- **All state is in Postgres.** Jobs, threads, waits, effects, holds, retry budgets, the ownership lease, the audit log, command spend, opt-in times, limit grants, command consent, verdicts and step counts are kept in Postgres. Nothing is kept in memory between jobs.
- **A worker whose log cannot be written stops,** because nobody would hear what it goes on doing: the reader of its output is gone (`hail worker | head`), or the disk is full. It notices with the next line it writes. It then interrupts its agents, gives its jobs back without counting the attempt, and exits with code 1. `serve`, `poll`, `tick` and `gc` stop in the same way.
- **A worker that cannot write its log does not start agents without end** when a supervisor restarts it each time. If the output is broken from the start, it claims nothing. If it breaks during an agent run, the attempt stays free three times for the same pull request, commit and step. After that it counts like a temporary failure: the agent runs once more after a delay, and then the job stops with one notice. `bot:retry` then gives it one more run, and a new commit starts the count again.
- **An interruption by you or by a service manager is no failed attempt.** A second Ctrl+C or a second stop signal counts as a deferral, and the job ends with one notice when it passes `jobs.max_deferrals` (200) at one commit. A worker that is killed, for example because the grace period ran out, can write nothing any more: after three such ends of the same step at the same commit, the job is not started again and posts one notice.
- **A wait that runs out is taken up by the next worker run.** A pull request can wait for an answer, for example an external reviewer's. The worker looks for waits that ran out when it starts, about once a minute while it runs, and before a `--mode drain` run ends. A host that runs `hail worker` from a schedule therefore needs no other command for this, but nothing happens between two runs.
- **The code host must name each repository by an immutable id.** The ownership lease is keyed by that id, read at start, and never by the repository name, which can change hands. The worker refuses to start when the adapter cannot read ids or when not one served repository could be identified; a single repository that cannot be read is logged (`ownership.identity-unknown`), left alone, and tried again at the next lease renewal. **A name that now belongs to another repository is held** until you [confirm it](configuration.md#when-a-repository-name-changes-hands).
- **GitHub only.** A served repository on another forge kind is refused at start, and `mode: live` on one says so by itself.
- **No test has pushed a branch update or a settled conflict in live mode through a whole worker.** In shadow mode an update is merged and checked, and the log says what would have been pushed.
- **Reviews and fixes need `--capabilities agent`.** Such a worker measures a pull request, then reviews and fixes it within the `limits` section. In shadow mode a fix is made and checked, and the log says what would have been pushed.
- **The object cache is cleaned.** Measuring and the review share one bare copy per repository under `workspace.host_root`. It is recorded with an expiry that each use extends (`workspace.ttl`). A cleaning pass removes one that has expired, or that must go for `workspace.cache.max_size` or `workspace.max_disk`, and never one in use. Set `workspace.cache.enabled: false` to keep none.
- **Metrics are off until you choose an exporter.** A run-once worker needs `otlp`, because no scrape finds it. See [metrics.md](metrics.md).
- **Cleaning needs no timer.** A worker removes what its own jobs made when they end. What a crashed worker left goes when a worker runs on that host again, or with `hail gc` there ([cleanup.md](cleanup.md#running-it)). In a container that means the same container or volume; the files of a container that is gone went with it.
- A worker started with `--capabilities agent` needs `workspace.root` and `workspace.host_root` and reads every configured agent at start. It refuses to start, naming the agent, when an adapter file cannot be read or a setting cannot be honoured. A relative `adapter` path is relative to the configuration file.
- It makes its directories in those two and marks each as this installation's (`.hail-root`). It refuses to start when one belongs to another installation or is itself a link ([cleanup.md](cleanup.md)). After you made the database anew, the old directories belong to another installation too: [what to do then](cleanup.md#a-new-database-with-old-directories).
- It also checks at start that agents cannot write the host root (`workspace.root`, `workspace.host_root`) and refuses to start when the check fails, unless `workspace.accept_detection_only` is set.
- For a `live` repository it also refuses to start when an agent in use can read files outside its checkout ([what an agent can read](runners.md#what-an-agent-can-read-outside-its-checkout)).

### Going live in steps

Shadow mode shows what Hail decides, not what its writes do. Steps 1 and 2 were tried on a real host, on 2026-12-27 and 2026-12-28, with a real session of Grok, on a private repository made for that: reviews, pushed fixes, answers to review comments, and Hail's own checks. On 2026-12-27 a notice and the answer to an `off` were posted as well. Steps 3, 4 and 5 were not. Merging by Hail has not been tried on a real host. So go one step at a time, on one repository, and take the next step only when the last one held.

Before the first step:

- Run the repository in [shadow mode](try-shadow-mode.md) until you agree with the decisions. `hail decisions show` prints them.
- Protect the default branch at GitHub: required checks, and a pull request before merging. Hail's gate is not meant to be the only one. **Do not put Hail's App on the list of those who may bypass the rules.** Nothing at GitHub holds a merge back then.
- Give the App only what the next step needs. For step 1 that is `Contents: Read-only`, `Issues: Read and write` and `Pull requests: Read and write`: Hail can post then, but neither push nor merge, whatever the file says. GitHub has no smaller permission for comments on a pull request: this one would also allow approving, editing and closing it. Step 2 needs `Contents: Read and write`.
- Use `merge.strategy: squash`, `merge` or `rebase`, and `merge.mode: manual`, `direct` or `queue`. The others are refused at the start.
- Run the worker under an account of the operating system that nobody else uses and that holds no other sign-ins. A process that an agent leaves behind [can get away](cleanup.md#a-process-that-gets-away), and then it can read what that account can read.
- Read what your agents can read [outside their checkout](runners.md#what-an-agent-can-read-outside-its-checkout). On a public repository Hail starts no such agent in live mode, and no setting changes that.

| Step              | Settings                                                                       | Watch for                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Reviews        | `mode: live`, `fix.enabled: false`, `merge.mode: manual`, `sync.policy: never` | One review for each commit, and one answer to `off`. Each opted-in pull request has a job, a wait or a notice in `hail status`.        |
| 2. Fixes          | `fix.enabled: true`, the rest as before                                        | Only the finding is changed. A commit that a person pushes meanwhile stays.                                                            |
| 3. Merges         | `merge.mode: direct`, one pull request at a time                               | The merged commit is the reviewed one. A hold in the last minute stops it.                                                             |
| 4. Merge queue    | `merge.mode: queue`, where GitHub has one                                      | An entry leaves the queue after a hold.                                                                                                |
| 5. Branch updates | `sync.policy: merge-base`                                                      | A commit that a person pushes meanwhile stays. No test has pushed an update or a settled conflict in live mode through a whole worker. |

**Write all four settings of step 1.** Without them `mode: live` alone allows everything at once. The worker says at its start what it will write to each live repository: in step 1 the line must say `posts` and nothing else.

**The way back is one word.** Write `mode: shadow` into the file, or take `mode` out. A running worker sends nothing more after its next look at the file, and a job in between gives itself back. `mode: live` for a repository that was in shadow mode counts at the next start only. To stop every merge at once, without the file, use `hail kill-switch on`.

A pull request that was worked on in shadow mode is reviewed again in live mode, at its real head. A commit that only shadow mode made is never pushed.

Every job kind declares what it needs. A worker claims only what it can run, chosen with `--capabilities`. The default is `short`. If no worker runs with `--capabilities agent`, review and fix jobs stay in the queue, and after a while a running worker posts one message on the pull request ([a step that no worker starts](#a-step-that-no-worker-starts)). `hail config check` says so when a repository has such jobs, and a `short` worker prints a warning when it starts; when you run both kinds of worker, that warning is expected. A repository that uses only an external review needs one worker with `--capabilities agent` too: each change is measured with git before a reviewer is asked.

| Capability | Jobs                                                                                       | Needs                                                                                 | Time                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `short`    | Routing events, the merge gate, merging, notices, reconciliation                           | Postgres and the code host API. No file system, no agent CLI                          | Seconds; designed to fit a serverless limit (target under 60 s, hard design limit 10 min) |
| `agent`    | AI review, AI fix, conflict resolution, branch updates, measuring a change, security scans | A writable scratch directory, `git`, and the configured agent CLIs or model endpoints | Minutes, at most `agents.*.timeout` (2 h by default); longer than function limits         |

A repository that uses only an external review still needs one worker with `git` and a workspace: it measures each change before the reviewer is asked (`run.measure`). The request to the reviewer itself is a short job.

The merge gate is a short job, but the security scans it waits for (`run.scan`) need `git`, a workspace and the configured audit programs. A repository with a scan switched on therefore needs one `agent` worker; without it the gate ends in a notice that says so. See [the security gate](security-gate.md#how-a-head-is-scanned).

Where each can run:

| Platform                                                                               |        ingest         |          `short` worker           |                               `agent` worker                               |             tick              |
| -------------------------------------------------------------------------------------- | :-------------------: | :-------------------------------: | :------------------------------------------------------------------------: | :---------------------------: |
| VM (systemd)                                                                           |          yes          |                yes                |                                    yes                                     |              yes              |
| Long-running container (Compose, Kubernetes Deployment)                                |          yes          |                yes                |                                    yes                                     |   yes (as a scheduled job)    |
| Scheduled or on-demand container job (Kubernetes Job or CronJob, cloud container jobs) |          no           |  yes (`--mode drain` or `once`)   |            yes (`--mode once` or `drain`), with `--time-limit`             |              yes              |
| Function platform (AWS Lambda, Azure Functions)                                        | yes: wrappers shipped | by design; **no wrapper shipped** | no: needs a workspace, agent CLIs and more time than function limits allow | by design; no wrapper shipped |

### A host that ends the process after a time

Some hosts end a process when its time is up, whatever it is doing. Tell the worker how much time it has with `--time-limit <duration>`, for example `hail worker --mode drain --time-limit 6h`.

| Way of running                                                             | `--time-limit`                                                                                             |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| VM or another machine of your own                                          | Not needed.                                                                                                |
| Long-running container                                                     | Not needed, unless the platform replaces the container on a schedule.                                      |
| Container job (Kubernetes `activeDeadlineSeconds`, a cloud's job time-out) | Needed: the same time as the job's limit, or a little less.                                                |
| Function                                                                   | Needed, for a worker with `--capabilities short`. An agent job rarely fits in the time a function may run. |

How long a platform lets a process run is in its own documentation, and it changes: look it up, and set both values together.

- **It counts from the start of the process,** not from the first job, and works with every `--mode`.
- **A job is claimed only when it still fits.** Near the end the worker leaves long jobs in the queue (`worker.claim.closing` in the log), goes on with shorter ones, then gives its leases back and ends with exit code 0. A later worker takes what is left.
- **It refuses to start when a kind of job could never fit,** because such a job would wait for ever. The message says how much time is needed.

What Hail counts for one job, as if every command ran into its own `timeout`:

| Job    | Time                                                                                                                                                                                                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review | Two runs of the slowest agent of the `review` role: the review, and one to repair an unreadable answer                                                                                                                                                                                                     |
| Fix    | Two runs of the slowest agent of the `fix` role, `checks.setup` and `checks.commands`, `checks.setup` once more in the checkout of the agent, twice `checks.recheck_timeout` when there are commands (a failed one runs again, and then without the fix), and one claimed test with the fix and without it |
| Scan   | Every audit command twice: at the head and at the commit the branch started from                                                                                                                                                                                                                           |
| All    | 15 minutes on top for the checkout, measuring, posting and cleaning up. A job without a workspace counts as one minute. The start of the worker counts as one more minute                                                                                                                                  |

With the default `agents.*.timeout` of 2 hours a review needs 4 hours and 16 minutes. Lower the timeout if your agents are faster.

A fix job may go through more than one round: when `checks.commands` fail on the fixer's commits, it corrects them. The table counts one round. Before each correction the worker looks at the time again. If another round does not fit, it keeps the work, puts the job back (`fix.correction-put-off` in the log) and claims no more fix jobs. The next worker starts a new round from the pull request's head, without the output of the failed check. The rounds that ran stay counted, so `limits.fix` holds across workers. Give the worker time for two or three rounds if your checks often fail.

A job can still take longer: when a second agent takes over because the first one's allowance ran out, when more than one command fails in the same round, or when many claimed tests run into their time-out. If the host then ends the process, what the agent did in that job is lost, and its tokens are spent. The job's lease runs out and another worker starts it again. Such a claim counts: after three of them for one step at one commit, the next one ends the job with one notice (`claims-abandoned`).

Three notes on the agent worker:

- A runner that uses a **signed-in CLI session** (subscription authentication) needs that session's configuration directory on the worker. That is straightforward on a VM and possible in a container with a mounted volume or secret; it is a poor fit for anything that starts from a blank file system each time. A runner that uses an **API key** or a self-hosted model endpoint needs only environment variables and runs anywhere a container can.
- The workspace is ephemeral per job by default, so an `emptyDir`, a `tmpfs` or a scratch disk is enough. A worker cleans it by itself ([cleanup.md](cleanup.md#running-it)).
- Install **git 2.38 or later**. Merging the base branch and checking a change before a push use `git merge-tree --write-tree`, which older versions do not have. With an older git a worker that takes agent jobs does not start, and says which version it found. When `git --version` names no version, it starts with a warning. A `short` worker, `hail serve` and `hail tick` do not need git.

**Repositories with SHA-256 commit ids** (64 digits instead of 40) need no setting. The commit a job is about says which format the repository has, and Hail makes its mirror and its checkouts in that format. When a repository is replaced by one of the other format under the same name, the mirror is removed and made again. This was tried with real git against local repositories only, in both formats. It was not tried on any code host: not on GitHub, GitLab, Gitea, Forgejo, Bitbucket or Azure DevOps.

### A step that no worker starts

A step that needs an agent or a workspace waits in the queue until a worker takes it. When that takes too long, a running worker posts one message on the pull request, at most one per commit. The step stays queued and starts by itself later. When the message could not be posted, it is tried again after 6 hours, at most three times in all.

| What Hail sees                                                                 | The message comes after                                                                |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| No worker that can take the step is running                                    | 30 minutes (`jobs.notify_no_worker_after`)                                             |
| Such workers run, and none is free                                             | 2 hours (`jobs.notify_busy_after`)                                                     |
| Workers take the step and find the sign-in of its agent in use by other runs   | 2 hours (`jobs.notify_busy_after`)                                                     |
| Such workers come as scheduled `once` or `drain` runs, and none is running now | twice the time between the last two runs, and never less than `jobs.notify_busy_after` |
| The same, and only one run is known so far                                     | 26 hours, or `jobs.notify_busy_after` when that is longer                              |

For the operator the worker writes `step.waiting` to its log, first with the message and then at growing intervals of up to 6 hours, for as long as a step waits. Each worker does that for itself, and starts over after a restart. If no worker runs at all, there is neither a message nor a log line: watch the process itself.

Hail knows its workers by the sign of life that each `hail worker` renews about once a minute. A worker of a version before that has none and counts as not running, so upgrade all workers together.

### A host name that stays

Hail knows a machine by its host name. A container gets a new one each time it is made, unless you set it. **When the workspace is on a volume that outlives the container, give the container a fixed host name**: `hostname:` in Compose, a StatefulSet in Kubernetes. Otherwise the new container takes what the old one left for the property of another machine, and keeps it for a week ([cleanup.md](cleanup.md#a-host-that-is-gone)). With an `emptyDir` or a `tmpfs` it does not matter, because the files go with the container.

**Two workers that run at the same time on different machines must never have the same name.** A worker looks for the processes of its own name on its own machine, and takes them for ended when it does not find them. So do not scale a service with a fixed host name; give each copy its own.

### Several repositories

Repositories take turns. A free worker slot goes to the repository that was served longest ago, however many jobs another one has queued, and heavy work (agent runs, security scans, measuring) and short jobs take separate turns. This holds across all workers, because the last turn is stored in Postgres. Within one repository jobs run first in, first out, at most one per pull request.

An operator can put pull requests at the front of their own repository's queue with the runtime setting `queue.priority_threads`, a list of thread keys such as `octo-org/widgets#7`. It never takes another repository's turn, and every other turn of its own repository still goes to the job that waited longest. There is no command to set it yet.

### When a worker does not start

It says why on standard error, exits 1 and has claimed nothing. No message contains a credential, a host name or a user name; it names the setting.

| Message                                                                     | What to do                                                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `Hail needs Node ... or newer`                                              | Update Node.                                                                                            |
| `the configuration does not allow it`, then one line for each setting       | `hail config check` shows the same list, without a database or a credential.                            |
| `the workspace directories cannot be used:`, then one line for each problem | Create the directories, or correct `workspace.root` and `workspace.host_root`. Hail does not make them. |
| `forges.main.auth.token cannot be read: ...`                                | The text after the colon names the variable, the file or the declared secret that is missing.           |
| `the database refused the user or the password in HAIL_DATABASE_URL`        | Correct the variable. It is a URL: a special character in the password has to be percent-encoded.       |
| `no database answers at the host and port in HAIL_DATABASE_URL`             | Start Postgres, or correct the variable. In a container `localhost` is the container itself.            |
| `the database schema is not current`                                        | Run `hail migrate`, or the newer build that migrated it.                                                |

### Memory

On a host that runs agents, memory is usually what runs out first: each agent job is an agent process plus whatever the repository's checks start. Two settings keep a worker inside its host:

- `jobs.concurrency` is the most heavy jobs one worker runs at a time: agent runs, and the security scans and measuring, which clone the repository and may take minutes.
- `jobs.min_free_memory` (default `2GB`) must be free before a worker that already runs an agent starts another. An agent that started less than a minute ago has not taken its memory yet, so the same amount is set aside for it as well.

Below the minimum the worker logs `worker.claim.hold` once, leaves heavy jobs in the queue for itself later or for another host, and goes on running short jobs. A worker that runs no heavy job always takes one, so a small host is slow but never stuck.

Several workers of one installation, on one host or on many, use the same `routing.instance_id` and the same database. They share the [ownership of the repositories](coexistence.md), and one that ends or starts does not disturb the runs of the others. One exception, once: during the upgrade that applies migration `183`, a worker of the old version that ends still gives up the repositories for all, so a run in progress on another worker may be done again.

**Run one agent worker per host** and set its `jobs.concurrency` to what the host can carry. What a worker sets aside for agents that have just started is known to that worker only, so two workers on one host can both take a job against the same free memory. Containers whose memory limits together fit the host do not have this problem: each measures its own limit.

What counts as free: on Linux, the smaller of what the machine has available and what the container's or service's memory limit leaves (control groups version 1 or 2; file cache does not count as used). On macOS it is the free, inactive and speculative memory `vm_stat` reports, on Windows the available physical memory. The container case has been checked in a memory-limited Linux container with version 2; version 1 and macOS are tested against sample output only. `hail worker` applies it.

### Several workers with a file each

**Give every worker of an instance the same configuration.** Any of them may take the next job of a pull request, and it decides by its own file. Only what belongs to the host may differ: `workspace.root`, `workspace.host_root` and where an agent's `adapter` file is. Copy the file to all hosts before you restart the first worker.

A worker compares its settings at its start with those of every other running worker of the same instance. For each one that differs in the settings below, except the limits in the last row, it logs `worker.settings.differ.warn` with the id of that worker and the names of the settings, never a value. It works all the same. A worker that was killed counts as running for five minutes. After a change that you want, this shows at each start until you have restarted the others.

What goes wrong when these differ:

| Setting                                                      | When two files differ                                                                                                                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos`                                                      | The jobs of a repository that only one worker lists wait while that worker is away. When it is away for longer than one lease length after its lease ended, the others end them. |
| `mode`                                                       | A stop in one file stops one worker; the others go on. See [Stopping Hail for a repository](#stopping-hail-for-a-repository).                                                    |
| `consent` and `commands`                                     | One worker obeys a label or a command that the other does not know.                                                                                                              |
| `default_forge`                                              | The same repository gets two names, so its jobs and its records do not match.                                                                                                    |
| Budgets                                                      | The budget that counts is that of the worker that takes the job.                                                                                                                 |
| `jobs.max_heavy_jobs`, `queue.max_working`, `queue.max_sync` | The worker started last decides for all. See [Limits across workers](#limits-across-workers).                                                                                    |

### Limits across workers

`jobs.concurrency` limits one worker. Two more limits are counted in Postgres over every worker, so they hold however many workers run:

| Setting                             | Default | Why this default                                                                                                                                                      |
| ----------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs.max_heavy_jobs`               | `8`     | Agents share provider accounts, and every push they make starts a CI run. This is four workers at their default. Raise it when the accounts and the CI can take more. |
| `queue.max_working`, per repository | `4`     | The more pull requests of one repository are worked on at once, the more often one merge makes the others out of date.                                                |
| `queue.max_sync`, per repository    | `1`     | Bringing a branch up to date starts a CI run and nobody waits for it.                                                                                                 |

A pull request counts only while a heavy job of it is running, not while it is open and waiting. A job kept back by a limit stays in the queue in its place, spends no attempt, and causes no notice; short jobs are never limited. A worker that died still counts until its lease is reaped.

Every worker claims under the same limits. A worker stores the ones from its configuration in the database when it starts, and all workers read them from there before each claim. If the files of two workers differ, the worker started last decides, and it logs `worker.limits.replaced.warn`. Limits of repositories that only another instance lists are kept. After a change of these settings one restarted worker is enough.

When a worker has a free place and jobs are due but it may claim none, it logs `worker.claim.waiting`, so a queue that stands still does not look like an empty one. The line has the number of due jobs, how many each reason holds back, the repositories at their limit or not owned, and the longest wait. A job counts under every reason that applies to it:

| Field               | What holds the jobs back                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `overall_limit`     | `jobs.max_heavy_jobs`                                                                                     |
| `repository_limit`  | `queue.max_working` or `queue.max_sync` of the job's repository                                           |
| `not_owned`         | Another instance serves the repository, or this one does not hold its lease at the moment                 |
| `agents_paused`     | Jobs that were put back because an agent, the repository or everything is paused; see `hail breaker list` |
| `memory`            | `jobs.min_free_memory` on this host                                                                       |
| `worker_paused`     | The runtime setting `worker.max_jobs` or `worker.max_long_jobs` is `0`                                    |
| `excluded`          | This host cannot take the kind now, for example because its disk is full                                  |
| `unexplained`       | None of these, at two looks in a row. Please report it                                                    |
| `worker_limit`      | This worker's own places for heavy jobs are taken. Ordinary, so it gives no line alone                    |
| `pull_request_busy` | Another job of the same pull request is running. Ordinary as well                                         |

`reasons` lists the ones that gave cause for the line. A worker looks at most once a minute and repeats the line at growing intervals of up to 6 hours; a reason it has not named yet is logged at once. An empty queue gives no line.

A job of a repository that this instance does not hold is left out of the claim. It takes no turn, spends nothing and stays due for the instance that serves the repository. A job whose agents are paused is still claimed, because that is how the pull request is told. It is then put back until the pause is expected to end, or for half an hour when no end is known, and takes no turn meanwhile.

How many runs may share one vendor sign-in is a limit of its own ([`accounts`](configuration.md#accounts)). A runner that reports a usage or capacity limit is paused by its breaker (see [budgets](budgets.md)).

## Receiving webhooks

**For a trial you need none of this.** A worker in loop mode that polls is the simplest way to start: no public address, no webhook, no secret for one. See [The simplest set-up](#the-simplest-set-up). Webhooks are for reacting within seconds.

`hail serve [--host <address>] [--port <number>] [--config <file>] [--schema <name>]` receives deliveries, checks the signature over the raw bytes, and queues a job. It does nothing else; a worker does the work. It serves GitHub only in this build.

To set it up:

1. Put the webhook secret where the configuration names it (`forges.<id>.webhook.secret`), and the connection string in `HAIL_DATABASE_URL`. **It needs no credential for the code host,** no agent and no workspace. Do not give it any: this is the process that faces the network.
2. Run `hail migrate`, then `hail serve`. It listens on `127.0.0.1`, port 8080. In a container, use `--host 0.0.0.0`.
3. Put a reverse proxy with TLS in front of it. `hail serve` speaks plain HTTP.
4. On GitHub, set the webhook URL to `https://<your host>/webhook/<id>`, where `<id>` is the forge's key under `forges`. Choose the content type `application/json`, the same secret, and these events: issue comments, pull requests, pull request reviews, pushes, check suites and workflow runs.

What to know when running it:

- **A lost delivery stays lost.** GitHub does not send a failed delivery again by itself. Run at least two copies, or set `polling.enabled` for the same forge as well: a running worker then finds what was lost. A change that arrives both ways is queued once.
- **A repository you add to the file needs no restart of `hail serve`.** It looks a repository it does not know up in the file as it is then. While the file cannot be read or is not valid, a delivery for such a repository is answered with 503 and shows as failed on GitHub, where you can send it again. Everything else (a new code host, a secret, `default_forge`) is read at start only, and a configuration in `HAIL_CONFIG` cannot change while a process runs.
- **To stop Hail for a repository,** see [Stopping Hail for a repository](#stopping-hail-for-a-repository). `hail serve` needs no restart for that.
- **Everything else in the file is read by `hail worker` at start only,** also a new repository, and `live` for a repository that was in shadow mode when the worker started. Restart the workers first and then add the webhook: a worker that does not know a repository ends its jobs without doing anything, unless another one serves it.
- **What was missed before a repository was in the file** comes back only through polling. With `polling.enabled` for its forge a worker looks at the open pull requests by itself. Without polling, the next event of each pull request brings it in.
- **To change the secret,** set the new one as `webhook.secret` and the old one as `webhook.previous_secret`, and restart. Then change it on GitHub, and remove `previous_secret` at the next restart. Both are read at start only.
- **Limits.** A body may have 5 MiB, a request may take 30 seconds, and 128 connections may be open at once.
- **`GET /health`** answers 200 while the process runs. **`GET /ready`** answers 200 only while the database answers and no stop was requested.
- **A stop request** (an interrupt or terminate signal) ends it after the requests in flight, or after 10 seconds. It then exits with code 0.
- **It refuses to start** without the database, with a schema that is not current, or when a webhook secret is empty or cannot be read. The message names the setting.
- **The log** holds the forge, the delivery id, the kind of event and the repository. It never holds a body, a header or a secret.

## Stopping Hail for a repository

**Take the repository out of the file, or set it to `mode: off`.** No restart is needed. A running worker looks at the file before every job and before every write, and does nothing for that repository from then on. To stop one pull request, take the opt-in label off.

**With several workers, change every file first, and restart only then** (if you restart at all):

1. Change the file of **every** worker of the instance, on every machine. Each worker follows only the file it was started with. This holds for `off`, for `shadow` and for a repository that is taken out. A worker that has its configuration in the environment variable `HAIL_CONFIG` follows nothing while it runs: stop it, or restart it with the changed value.
2. Look at the logs. A worker that stopped while another worker or instance still served the repository says so once, as `repo.still-served.warn`, with the name of the repository. It says what was true at that moment, so it may also name one whose file you changed a little later.
3. When another instance is to take the repository over, restart or stop **all** workers of this one. They share the lease, and it ends with the last of them. A worker that runs on keeps its share, although it does nothing for the repository.

What happens then:

- **The jobs wait.** A running worker looks at each of them again every five minutes. When the repository is back in the file, they go on by themselves. They end after two weeks.
- **A worker that starts without the repository ends its jobs,** but only when nobody else serves it: no other instance and no other worker of its own ([ADR 0015](decisions/0015-a-repository-another-worker-still-serves.md)). A lease that ended counts for one more lease length (`routing.lease_ttl`), so a restart of the worker that serves the repository loses nothing.
- **Entries in a merge queue come out first.** A running worker takes the entries Hail made out of the queue, within about a minute, and drops the repository then ([ADR 0012](decisions/0012-ending-what-hail-started-before-a-repository-is-dropped.md)). It logs `merge.queue_leaving` with the pull request numbers and `merge.queue_left` for each one that is out. When one does not come out, it posts one notice on that pull request. A worker that starts after the change does the same, when its instance (`routing.instance_id`) held the repository last, no other instance holds it now and no other worker still serves it. Where it cannot, it logs `merge.queue_left_behind.warn` or `merge.queue_left_elsewhere` once, with the pull request numbers: look at those yourself. While no worker runs, nothing takes an entry out, and the queue can merge it. So with workers that run once and exit (`--mode once` or `drain`), set `mode: shadow` first and switch the repository off when the entries are gone.
- **An agent that is running at that moment is ended,** with everything it started, within about 10 seconds. Nothing is done with its answer. What it used is counted.
- `hail serve` and polling may still take events of the repository in. Those jobs wait too.
- **`mode: shadow` also counts at once.** A worker that started with `live` sends nothing more after its next look at the file, before the next job or write. A job that is running then goes back to the queue and starts over in shadow mode, and its agent is ended within about 10 seconds; one that began in shadow mode stays in it to its end. A commit that exists only in shadow mode is never taken for a pushed one: once the repository is live again, the pull request is reviewed at its real head. When you set the repository back to `live`, the same worker sends again, without a restart. A worker starts with a GitHub repository in `mode: live` and says at start what it will write there. A live repository on any other code host is refused, and the message says to set `mode: shadow`. A transient systemd unit ran a shadow poll; the units in `deploy/systemd` ran in an empty container with systemd only. A live worker has pushed fixes. Merging by Hail has not been tried on a real host. The live worker was not recorded as one of those unit files.

About the file itself:

- **Replace the file by renaming a finished one** (`mv hail.yaml.new hail.yaml`). A file that is read while it is being written can look valid and lack a repository. A text that removes or restricts a repository, or cannot be used, is therefore read again after half a second, and counts when it is still the same. When writing takes longer than that, the jobs of that repository wait for up to five minutes, and an agent that works for it just then is ended and runs again.
- **The file has to stay valid.** While it cannot be read or used (another `default_forge` needs a restart, for example), a worker goes on with what it read before, so that a typing mistake does not stop every repository. **It takes only the stops from such a file:** a repository that the file sets to `off` or `shadow`, or no longer names (under `repos`, or in an `owned_repos` list), stops at once, and stays so until the file can be used again. When a mode is written twice, the stricter one counts. When the file is not even YAML, or has no `repos`, nothing changes, because it may be half written: every repository is then **still served as before**. The worker says once, on standard error and as `config.reread-failed.warn`, what it took and that the rest is served as before; `hail config check` finds the mistake before that.

## Topology 1: one VM

Everything on one machine (or a few), supervised by systemd. Files: [`deploy/systemd/`](../deploy/systemd/).

```
code host --HTTPS--> reverse proxy --> hail-ingest.service ----+
                                                               v
                                                            Postgres
                                                               ^
hail-worker@short, hail-worker@agent (worker services) --------+
```

- `hail-ingest.service` runs `hail serve` behind a TLS-terminating reverse proxy.
- The template unit `hail-worker@.service` is started once per capability, as `hail-worker@short` and `hail-worker@agent`; each runs `hail worker --mode loop --capabilities <name>`. `hail-worker@agent` alone is enough: it takes short jobs as well. The queue guarantees one job in flight per pull request however many workers run.
- Workers still do the [scheduled work](#scheduled-work-hail-tick) and the cleaning, so there is no timer for `hail tick` or `hail gc`. Two timers are separate from the worker: `hail-backup.timer` dumps the database nightly, and `hail-watch.timer` runs `hail doctor --quick` and can alert.
- Settings live in `/etc/hail/hail.env` (mode 0600). The `hail` user owns only `/var/lib/hail`, which is scratch, and the backup directory you name.
- Native Windows is a supported worker host. `hail doctor`, `hail report` and `hail --version` run there. The units here are Linux only, and a Windows service definition is not shipped yet. `backup.mjs` also runs on Windows (mode 600 is best-effort). `watch.mjs` refuses on Windows, because it cannot check that the alert file is owned by root.

### Backup and watch

These units are Linux only (they say so in the file) and have never been installed.

`hail-backup.service` and `hail-backup.timer` run `deploy/systemd/backup.mjs` once a night at low I/O priority. Copy that script to `/usr/local/lib/hail/backup.mjs`. It removes leftover Hail partial files before checking space, then makes a custom-format `.dump`, checks it with `pg_restore --list`, fsyncs it, renames it and fsyncs the directory on Linux. Before dumping it requires free space for the newest finished dump plus its 20% margin (at least 64 MiB) plus the retained free-space floor in `HAIL_BACKUP_MIN_FREE_DISK` (default 2 GB; set this to no less than `workspace.min_free_disk`). Existing `.sql` files are left alone. The one-hour `HAIL_BACKUP_TIMEOUT_MS` default kills a hung dump process group; a value from 1000 ms to 24 hours can override it. The file is mode 600. A killed run leaves a `.partial`; Hail removes its own partial files on the next run. `HAIL_BACKUP_KEEP` is how many finished dumps to keep (default 14; a missing or nonsense value refuses the run). `HAIL_BACKUP_DIR` is required. The unit allows writes only under `/var/backups/hail`; a different directory needs a drop-in. Node 22 or newer: if `/usr/bin/node` is older, a drop-in sets the path.

The same service can run `deploy/systemd/backup-copy.mjs` after a successful dump. When its Azure settings are filled in, it seals the dump to a public certificate before uploading it, and records the dump name, copy time and sign-in certificate expiry locally. Hail cannot read or manage the Azure copy. Doctor checks the record in full and quick runs; this path has been tested only with an invented server, never Azure.

First set the standard `PG*` libpq environment variables for the target database; keep the password in `PGPASSWORD` or a protected password file, not in the command arguments. Restore into an existing empty database with `pg_restore --exit-on-error --no-owner --dbname "$PGDATABASE" /var/backups/hail/hail-YYYYMMDDTHHMMSSZ.dump`.

Stop every process of Hail before you restore, and start them again afterwards. A backup does not know what Hail did after it. Hail notices at its next start that its tables are in another database or on another server, logs `database.restored.warn`, and for 90 days reads the code host before each write that it has no record of. So a comment, a label, a pull request or a merge is not made twice. Where the record of a push is missing, Hail stops for that pull request or issue and says there what a person can do. It cannot notice this in two cases: the backup is from a version of Hail that did not note its server yet, or you restore into the same database on the same server. Read the open pull requests and issues yourself then before you start Hail again. What a restore does lose: counted rounds and budgets since the backup, answers of agents, which may be paid again, and answers to commands. A request to an outside reviewer whose text carries no marker can be sent once more. A server that does not let Hail read `pg_control_system()` gets the reading for good.

`hail doctor` checks the timestamp in the newest finished `hail-*.dump` name when `HAIL_BACKUP_DIR` is set; no finished dump, a future timestamp or one older than 26 hours is a problem, including with `--quick`. Existing `.sql` files are not counted. With no backup directory, the full doctor run warns and the quick run omits that check. When a second-copy target is set, `backup-copy` checks its local record, dump age, copy time and sign-in certificate; without a target it warns only in a full run.

Run the backup once by hand and confirm a finished `.dump` before enabling the watcher. The watcher runs on the machine it watches; a total machine outage cannot be reported by it. `hail-watch.service` and `hail-watch.timer` run `deploy/systemd/watch.mjs` every five minutes. Webhook-only event silence is not diagnosed by `hail doctor --quick`. Polling health is also omitted: scheduled task rows record a start, not success, and a quiet poll creates no delivery row. `HAIL_SIGN_OF_LIFE_COMMAND` can name a second root-owned JSON argument file; its command runs after alerts and state saving when doctor returned readable JSON. It is off by default. Alert and sign-of-life commands use the same ownership, permissions, timeout and environment rules. The watcher reads `hail doctor --quick --json`, alerts per problem and repository after two consecutive looks (immediately for `database` and `config`), repeats an open problem daily and reports recovery only when that exact check is explicitly `ok` or `warning`. When the doctor times out or its answer cannot be read, known problems stay as they are, and after two such looks that is reported as a problem of its own. State is mode 600; each successful message is recorded even when another message fails, and failed messages are retried at the next look. When its state file cannot be read or written, the watcher cannot count looks, so it reports a problem at every look. The optional sign of life is not sent while an alert could not be delivered or the alert command cannot be used, so its silence tells you about that too.

## Topology 2: containers

One image, one container per role. Files: [`Dockerfile`](../Dockerfile), [`deploy/compose/`](../deploy/compose/docker-compose.yml), [`deploy/kubernetes/`](../deploy/kubernetes/README.md).

The image is multi-stage, runs as the non-root `node` user (uid 1000), uses `tini` as PID 1 so signals are forwarded and child processes are reaped, has its base image pinned by digest, and contains no secret. Pass the full 40 or 64 digit `HAIL_BUILD_COMMIT` build argument; append `+changed` when the source tree is dirty. Compose defaults it to empty (reported as `unknown`); set it in the environment for a versioned image, and Compose commands such as `down`, `logs` and `ps` work without it. Its entry point is `hail`, so the container command is the role:

```sh
HAIL_BUILD_COMMIT="$(git rev-parse HEAD)$(test -z "$(git status --porcelain)" || printf +changed)" docker build --build-arg HAIL_BUILD_COMMIT -t hail .
docker run --rm hail --version
```

- **Health check.** The image's `HEALTHCHECK` probes the URL in `HAIL_HEALTHCHECK_URL` and is healthy only on a 2xx answer. Set it on ingest containers (for example `http://127.0.0.1:8080/health`). When it is unset, as on workers and one-shot jobs that have no listener, the check only proves that the runtime starts. It never reads a local file. Kubernetes ignores the image health check; the manifests use HTTP probes instead.
- **Read-only root.** The container runs with a read-only root file system. Agent workers mount scratch space at `/var/lib/hail` and `/tmp`.
- **Agent CLIs are not in the image.** Build your own image `FROM` the Hail image and install the CLIs your configuration names.
- **Compose** runs Postgres, a one-shot `migrate`, `ingest`, `worker-short` and `worker-agent`.
- **Kubernetes** uses a Deployment and Service for ingest, a Deployment for the agent worker, a CronJob for the short worker in drain mode and a Job for migrations.

## Topology 3: serverless ingest, container workers

The webhook endpoint is a function; workers run as containers or on a VM. This suits installations that do not want an always-on public endpoint. Files: [`deploy/aws-lambda/`](../deploy/aws-lambda/README.md), [`deploy/azure-functions/`](../deploy/azure-functions/README.md).

```
code host --HTTPS--> function (ingest wrapper) --insert--> Postgres <--claim-- container or VM workers
```

Ingest can be a function because it is stateless and exposed as a framework-free function:

```ts
handleWebhook(request: { method; path; headers; rawBody: Uint8Array }): Promise<{ status; headers; body }>
```

The `node:http` server is one adapter around it; the wrappers in [`src/deploy`](../src/deploy/README.md) are two more. Each wrapper maps the platform's event to that request, calls the function once and maps the answer back. It decides nothing, keeps no state, and hands over the request bytes exactly as received, because the signature is verified over them.

| Platform                                         | Wrapper                                                         | Event shape                                        |
| ------------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------- |
| AWS Lambda function URL, or API Gateway HTTP API | `createLambdaHandler` in `src/deploy/awsLambda.ts`              | Payload format version 2.0, text and base64 bodies |
| Azure Functions HTTP trigger                     | `createAzureFunctionsHandler` in `src/deploy/azureFunctions.ts` | Node.js v4 programming model `HttpRequest`         |

Each wrapper's README lists exactly what was checked against the vendor's documentation, on which date, and what was not verified. Neither has been deployed to a live account.

Things this topology leaves to you: network reachability from the function to Postgres and connection pooling for many short-lived function instances.

### Installations without inbound webhooks

Where the code host cannot reach any endpoint, polling ingest lists recently updated pull requests and produces the same jobs. In that case there is no ingest role to deploy. Set `forges.<id>.polling.enabled` and a running worker polls every `polling.interval`. Without one, run `hail tick` or `hail poll --once` from an external timer (cron, a systemd timer, a scheduled container). `hail poll --once` makes one pass over every served repository on such a forge and exits. It only reads the code host, and running it late, twice or on two hosts at once queues each change once. It also puts jobs whose worker went silent for `jobs.lease` back in the queue, as every running worker does. It exits 1 when a repository could not be read. `polling.interval` is not used by it, because the timer sets the interval. Nothing uses `polling.lookback`: the stored cursor says how far back to look. Polling github.com with a GitHub App ran for about two days, from 2026-12-26 to 2026-12-28, in shadow mode on private repositories, as a transient systemd unit under a Linux user of its own, with a Postgres 17 container bound to 127.0.0.1. It stopped cleanly on SIGINT. That run was `hail worker`. `hail poll --once` was not that run. Webhooks from github.com have not been tried.

## Configuration without a file

Function platforms and many container platforms have no convenient place for a configuration file, so Hail accepts its whole configuration from the environment: the content of `hail.config.yaml` inline (plain YAML or base64) in `HAIL_CONFIG`, or a path in `HAIL_CONFIG_FILE`, next to `HAIL_DATABASE_URL`. Setting both `HAIL_CONFIG` and `HAIL_CONFIG_FILE` is an error (`set either HAIL_CONFIG or HAIL_CONFIG_FILE, not both`). On a VM a file path works as well. A secret in that text is a name (`${secret:NAME}`, `${env:NAME}` or `file:/absolute/path`), never the value.

Whatever the platform: secrets come from the platform's secret store at run time, are never baked into an image or a deployment package, and are never logged.

## Upgrades

Hail does not reload code in place. Run the migration step, start workers of the new version, and let the old ones finish their current job and exit (a stop signal lets a worker complete or release its job; the unit and the agent manifest allow 130 minutes, more than the 2 hour default of `agents.*.timeout`). Ingest instances can be replaced at any time.

While both versions run, a job of a kind that only the new one knows waits for a new worker; the old ones leave it alone. A waiting job of a kind that the new version no longer has is ended by the new one, and one that an old worker is running is left to it.

The `hail-worker@agent` systemd run_as drop-in ran in a container with systemd, not on a real host; it is installed separately from the base unit and opens writes only to the agent home and configured workspace root (see `deploy/systemd/hail-worker-run-as.conf`).
