# Try Hail in shadow mode

Hail lets AI agents review your pull requests, fix what they find, and decide whether to merge. In **shadow mode** it does all of that and writes nothing to GitHub: no comment, no push, no merge. You read on your own machine what it would have done.

This page takes you from nothing to the first result, on one machine. Allow about an hour.

> [!WARNING]
> **You would be among the first.** Hail is pre-alpha. The steps on this page have been followed on Linux with a simulated GitHub. Polling github.com with a GitHub App has also run in shadow mode, from 2026-12-26 to 2026-12-28. Webhooks from github.com have not been tried. Hail has read pull requests of a real repository on GitHub in shadow mode, reviewed and fixed them with real sessions of Claude Code and Codex, and sent nothing. The write calls of the GitHub adapter were tried on 2026-12-26 by a developer script on a private repository made for that. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail has not been tried on a real host. Use a repository where a surprise does no harm.

**Before you start, know this:**

- **It costs real tokens.** The agents really run. [What it costs](#what-it-costs-and-what-limits-it) says what limits that.
- **Your code goes to the companies behind your agents,** as when you use those agents yourself.
- **Hail runs your project's install and test commands on this machine,** on the code of the pull request. Give it only pull requests from people you trust.
- **Agents and test commands can read other files of your user.** They run as the same user as Hail. Codex has read any such file when that was tried, and your test commands can always. **Safer: run Hail as a user of its own,** or in a virtual machine, without your files, SSH keys or `gh` sign-in. On the install that was tried, `grok login`, `codex login` and Claude's sign-in were done by a person in a terminal as that user (`sudo -iu <user>`), with a link or code opened in a browser on another machine. Hail does not run those commands.
- **They can read Hail's own key, too,** the one from step 4 with which Hail signs in to GitHub. **Today there is no place for the key that an agent cannot read:** no file, variable or command, and not with a user of its own for Hail either. What Hail can read, its agents can read, because they run as the same user. In this trial that does little harm, because the key can only read, and only the one repository, and Hail takes only pull requests of the people you list. So never give the app more rights or more repositories than step 4 says, and delete it after the trial.

## 1. What you need

- A machine with Linux that stays on, with 4 GB of free memory and 10 GB of free disk. The commands here are for a Linux shell. macOS and Windows have not been tried on a real host.
- `git`, Docker, and Node.js 22.14 or newer. Check with `node --version`.
- What your project needs to run its tests.
- An agent command line, installed and signed in. The configuration below uses Claude Code (`claude`) and Codex (`codex`). You have only one of those, or only Grok? See [the table in step 5](#5-write-the-configuration). Grok is not a bundled adapter; [docs/runners.md](runners.md#an-example-for-a-cli-that-is-not-bundled-grok) has its file.
- A GitHub repository that you administer. If it belongs to an organisation, an owner of the organisation has to help with [step 4](#4-give-hail-read-access-to-the-repository), unless you are one. Its commit ids are 40 digits, as nearly all are. A repository whose ids are 64 digits (SHA-256) can be checked out on this machine. Nobody has tried that against GitHub.

## 2. Get Hail

There is no package to install yet. Build it from the source:

```sh
cd ~
git clone https://github.com/skmeridian/project-hail.git
cd project-hail
corepack enable
pnpm install
pnpm build
```

Then make a directory for the trial, and a short name for the command:

```sh
mkdir -p ~/hail-trial/work ~/hail-trial/host
cd ~/hail-trial
hail() { node ~/project-hail/dist/cli/main.js "$@"; }
hail --version
```

The short name lasts as long as the terminal is open. Type the `hail()` line again in every new terminal.

## 3. Start a database

Hail keeps everything it knows in Postgres (17 or newer). Start one that only this machine can reach. Replace `your-password` in both places by a password without special characters:

```sh
docker run -d --name hail-db -p 127.0.0.1:54330:5432 \
  -e POSTGRES_PASSWORD=your-password -e POSTGRES_DB=hail postgres:17
export HAIL_DATABASE_URL=postgres://postgres:your-password@127.0.0.1:54330/hail
hail migrate
```

`hail migrate` creates the tables. If it says `ECONNREFUSED`, the database is still starting: wait a few seconds and repeat it. Type the `export` line again in every new terminal, too.

## 4. Give Hail read access to the repository

You do this with a GitHub App of your own. It can only read, so Hail could not write even if it tried. It also lets Hail clone a private repository.

The app must belong to the account that owns the repository. GitHub lets a private app, which this one is, be installed only there.

1. On GitHub, click your picture and open the settings of that account:
   - **The repository is under your own name:** choose **Settings**.
   - **It belongs to an organisation:** choose **Your organizations**, then **Settings** beside the organisation. Only an owner of the organisation can do this, or somebody whom an owner made a manager of its GitHub Apps. If you are neither, ask an owner to do points 1 to 6 and to give you the App ID and the private key over a safe channel.

   Then open **Developer settings > GitHub Apps > New GitHub App**, at the bottom of the left side.

2. Choose a name, for example `my-hail-trial`. Enter any address as the homepage. Under **Webhook**, switch **Active** off.
3. Under **Repository permissions**, set these to **Read-only**, and nothing else: **Actions, Checks, Commit statuses, Contents, Issues, Pull requests**. GitHub adds **Metadata** by itself.
4. Leave **Where can this GitHub App be installed?** on **Only on this account**, and create the app. Note the **App ID** on its page.
5. Under **Private keys**, generate one. Keep it apart from the directory in which the agents work: run `mkdir -m 700 ~/hail-trial-key`, move the downloaded file to `~/hail-trial-key/app-key.pem`, and run `chmod 600 ~/hail-trial-key/app-key.pem`. That guards against an accident, not against an agent that looks for it.
6. Choose **Install App**, and install it on **only** the repository of the trial.

Use an app rather than a personal access token. A fine-grained token cannot read the results of checks in a private repository, because GitHub offers no such permission for it. A classic token that can read a private repository can also write to it, and Hail then refuses to clone with it (the log says `credential.withheld`).

### Find the numbers

Hail knows accounts by number, because a name can be changed and taken by somebody else. Open these addresses in a browser and note the `id`:

| You need     | Open                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Your own id  | `https://api.github.com/users/YOUR-LOGIN`                                                                                          |
| The app's id | `https://api.github.com/users/MY-HAIL-TRIAL%5Bbot%5D` (the app's name in small letters, with `-` for each space, then `%5Bbot%5D`) |

The second one is `bot_id`. It is not the App ID. The address has the same form for an app of an organisation: the name of the organisation is not part of it. **Never enter your own id as `bot_id`:** Hail would take you for itself and ignore your label and your comments.

You also need the exact name of a check that must be green before a merge, and who reports it. With the [GitHub command line](https://cli.github.com):

```sh
gh api repos/OWNER/REPO/commits/COMMIT/check-runs --jq '.check_runs[] | {name, source: "app:\(.app.id)"}'
```

`COMMIT` is one that has the check (a commit of a pull request, or the tip of the default branch when the check runs there). The number in `app:…` is the app that published the check, the `app.id` that command prints. It is not the App ID from step 4, which goes only in `forges.main.auth.app_id`. For a check from GitHub Actions the source is `app:<that id>:workflow:<the workflow path>`, for example `app:ID:workflow:.github/workflows/ci.yml`. Without the workflow path Hail keeps no source id for an Actions check, and a required check matches the name and the source together, so the decision never reaches `would-merge` on it. The `4242` in the example's `source` below is that check app, a second placeholder, not your Hail App ID.

## 5. Write the configuration

Save this as `~/hail-trial/hail.config.yaml` and change every line marked `CHANGE`. The same file is [`examples/try-shadow-mode.yaml`](../examples/try-shadow-mode.yaml).

```yaml
# Project Hail: a first trial on one machine. Hail reviews, fixes and decides,
# and writes nothing to GitHub: no comment, no push, no merge.
#
# Change every line marked CHANGE. docs/try-shadow-mode.md explains each one.
# All values here are invented placeholders. No secret belongs in this file.

version: 1

routing:
  # Any name. Keep it the same from start to start.
  instance_id: my-hail-trial

secrets:
  app_key: file:/home/you/hail-trial-key/app-key.pem # CHANGE: absolute path

forges:
  main:
    kind: github
    bot_id: "4000" # CHANGE: the id of your app's bot account. Never your own id.
    auth:
      type: app
      app_id: 4242 # CHANGE: the App ID on your app's page
      private_key: ${secret:app_key}
    # Hail asks GitHub for changes. Nothing has to reach your machine.
    webhook: { enabled: false }
    polling: { enabled: true, interval: 1m }

workspace:
  # Two empty directories, next to each other and used for nothing else.
  root: /home/you/hail-trial/work # CHANGE: absolute path
  host_root: /home/you/hail-trial/host # CHANGE: absolute path

agents:
  # Two agents, so that no agent judges its own fix. Both must be signed in.
  checker:
    type: cli
    adapter: claude-code
    auth: { mode: subscription }
    timeout: 20m
  writer:
    type: cli
    adapter: codex
    auth: { mode: subscription }
    timeout: 20m

# Shadow mode uses real tokens. One review or one fix is one agent run.
budgets:
  limits:
    - { scope: thread, window: per_pr, unit: agent_runs, limit: 6 }
    - { scope: global, window: per_day, unit: agent_runs, limit: 20 }

# One agent at a time.
jobs: { concurrency: 1 }

defaults:
  trust:
    # You: only pull requests written by these people are touched, and only
    # their label and their commands count.
    maintainers:
      - { id: "1001", login: alice } # CHANGE: your id and your login
  roles:
    review: { agents: [checker] }
    # The fixer must be locked into its own directory.
    fix: { agents: [writer], min_enforcement: sandboxed }
  merge:
    # Lets Hail say "would-merge". In shadow mode it merges nothing.
    mode: direct
  checks:
    # Hail runs these on your machine, to test a fix. CHANGE: your project's commands.
    setup:
      - { name: install, run: [npm, ci] }
    commands:
      - { name: test, run: [npm, test] }
    # Without a required check Hail never says "would-merge". CHANGE: name and source.
    required:
      - { name: test, source: "app:4242:workflow:.github/workflows/ci.yml" }

repos:
  octo-org/widgets: # CHANGE: owner/name of your repository
    mode: shadow
```

If your set-up differs:

| Case                                  | Change                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You have only Codex                   | Set `adapter: codex` for `checker` too. Codex meets `min_enforcement: sandboxed`, so leave that line.                                                                                                                                                                                                                                                                            |
| You have only Claude Code, with fixes | Set `adapter: claude-code` for `writer` too, remove `min_enforcement: sandboxed`, and add `accept_detection_only: true` under `workspace`. The fixer is then held to its directory by its instructions only: Hail notices a change elsewhere, but does not stop it.                                                                                                              |
| You have only Grok                    | Not bundled. Copy [`examples/adapters/grok.yaml`](../examples/adapters/grok.yaml) to `~/hail-trial/grok.yaml` and set `adapter: grok.yaml`. The lines for a fixer, and for reviews only, are in [docs/runners.md](runners.md#an-example-for-a-cli-that-is-not-bundled-grok).                                                                                                     |
| Your project has no checks on GitHub  | Replace the `required` list with `allow_no_checks: true`.                                                                                                                                                                                                                                                                                                                        |
| Your project needs no install step    | Remove `setup`.                                                                                                                                                                                                                                                                                                                                                                  |
| You want reviews only, and no fixes   | Add `fix: { enabled: false }` under `defaults`. `hail config check --here` still looks up a program for every agent named on `roles.fix`, and does not look at `fix.enabled`. Leave that role, with `min_enforcement: sandboxed` and an installed program on each agent it names, or remove the `roles.fix` entry and any agent only it used. An empty `agents` list is refused. |

**Another bot already works on this repository?** Then Hail needs a label and command words of its own, and has to know the other bot. [Beside another bot](coexistence.md#beside-another-bot) has the lines to add.

Create a label named exactly `bot` in the repository. Then let Hail check the file, and ask GitHub about it:

```sh
hail config check --online
```

It must say `configuration is valid` at the top and `nothing found that keeps Hail from working` near the end. Otherwise it lists what is wrong: a wrong App ID or repository name, a missing label, a number that is no account. It only reads.

Read a warning about the rules of the branch, because Hail judges them in shadow mode too:

- **"The gate refuses every merge into the default branch":** every decision will be `would-not-merge`. The warning says which rule it is.
- **"In shadow mode this stays an open condition":** the branch has classic branch protection, and an app that can only read cannot find out whether a rule limits who may push. The best decision is then `would-merge-if`. That is expected with the app of step 4, and nothing is wrong with your setup.

## 6. Start Hail

First say where your agents keep their sign-in. Hail starts every agent with an empty home directory, so without these lines an agent is not signed in. These are the normal places; if yours are elsewhere, name those:

```sh
export CLAUDE_CONFIG_DIR=~/.claude
export CODEX_HOME=~/.codex
```

For the Grok example, also export `GROK_HOME` to the directory that `grok login` uses. Hail starts the agent with an empty home and passes that variable through only when it is set. `hail config check --here` only warns that it is unset. [docs/runners.md](runners.md#an-example-for-a-cli-that-is-not-bundled-grok) has the rest.

Let Hail look at this machine, in the same terminal:

```sh
hail config check --here
```

It says when a directory is missing, or when it does not find an agent or its sign-in.

Then one command is the whole installation. Run it in the same terminal, in `~/hail-trial`, and leave the terminal open:

```sh
hail worker --mode loop --capabilities agent | tee -ia hail.log
```

Keep the `-i`: without it, Ctrl+C ends `tee` as well, and Hail then interrupts the agent instead of waiting for it.

It writes one line for everything it does. Good signs in the first minute are `ownership.claimed` (it found your repository) and `poll.repo.done` (it read the pull requests).

If it stops at once, its last lines say why:

| It says                                                              | Do this                                                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `HAIL_DATABASE_URL is not set`                                       | Type the `export` line of step 3 again.                                                           |
| `no database answers at the host and port in HAIL_DATABASE_URL`      | Start the database: `docker start hail-db`.                                                       |
| `the database refused the user or the password in HAIL_DATABASE_URL` | Type the `export` line of step 3 again, with the password you chose.                              |
| `migration(s) are not applied`                                       | Run `hail migrate`.                                                                               |
| `the workspace directories cannot be used:`                          | Create the two directories of step 2, or correct their paths in the file.                         |
| `cannot be read:` after the name of a setting                        | The text after it says what is missing. For `private_key` it is mostly the path of `app-key.pem`. |
| `no served repository could be identified`                           | Check the App ID, the name of the repository, and that the app is installed on it.                |

## 7. Give it a pull request

Hail touches nothing until you say so, for each pull request.

1. Choose a small, open pull request that **you** wrote, from a branch in the same repository. Hail ignores forks, and authors who are not listed under `maintainers`.
2. Add the label while Hail is running. A label already there is picked up after start when the pull request changed within the last 24 hours (`reconcile.lookback`), and not during the first 2 minutes after that change (`reconcile.settle`). A label added or removed while Hail is running is seen on the next poll. Those two durations are the defaults.

Within two minutes the log shows `agent.start`. A review and a fix take as long as your agents need, often several minutes each.

## 8. Read the result

In a second terminal (with the `hail()` line and the `export` line):

```sh
cd ~/hail-trial
hail decisions
```

```text
octo-org/widgets#12  3f2a91c0b7de  pushed head              would-merge                 2031-03-04 07:50 UTC
octo-org/widgets#10  c07d5518e2ab  stored fix 66ab09d1f3c4  would-merge-if (not a yes)  open: checks-green: not-available-for-an-unpushed-commit  2031-03-04 07:05 UTC
```

| It says           | Meaning                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `would-merge`     | Hail would have merged this commit.                                                                                                                                                                                                                                                                                           |
| `would-merge-if`  | Nothing speaks against it, but something is open. After a fix this is the best possible answer: the fix is stored on your machine and not pushed, so GitHub never tested it. On a branch with classic protection it is the best answer for every commit, because the app of step 4 can only read (`push-permission-unknown`). |
| `would-not-merge` | The reason follows, for example a hold, a limit or a red check.                                                                                                                                                                                                                                                               |
| `undecided`       | Something could not be read, or a step failed. The log says what.                                                                                                                                                                                                                                                             |
| `no decision yet` | It is still at work; the line says what comes next.                                                                                                                                                                                                                                                                           |

If it says that a rule of the branch could not be read, the line in the log names the permission that is missing. Compare with step 4. If all of them are set, the branch has a rule that Hail cannot judge yet, and a person has to decide there.

If nothing goes on, or a step failed, look at the last agent run:

```sh
grep '"agent.done"' hail.log | tail -1
```

| It says                             | Do this                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"failure":"auth"`, `Not logged in` | The agent is not signed in, and Hail starts it no more. Sign in with the agent's own program. If the two `export` lines of step 6 were missing, stop Hail, type them and start it again. Then run `hail breaker list` in the second terminal, and `hail breaker clear runner:checker` with the name it shows. The pull request goes on by itself. |
| `spawn claude ENOENT`               | Hail does not find the program. Correct that, then comment `bot:retry` on the pull request.                                                                                                                                                                                                                                                       |

To read what Hail found, what it fixed and what it would have written on GitHub, name the pull request:

```sh
hail decisions show octo-org/widgets#10
```

```text
octo-org/widgets#10, commit c07d5518e2ab
Hail would merge this once these are true (it is not a yes yet): [would-merge-if]
- the checks of the commit pass (cannot be known, because the fix was not pushed) [checks-green: not-available-for-an-unpushed-commit]
This is about the fix 66ab09d1f3c4, which Hail stored and did not push. Decided 2031-03-04 07:05 UTC.

Every line that begins with "  | " is text of an AI agent or of a comment, not a
statement of Hail. Long lines are folded, and nothing is cut.

1. REVIEW of c07d5518e2ab, the pushed commit by checker, 2031-03-04 06:41 UTC: changes requested, 1 finding
  | The cache is new and works, but it never forgets an entry.
  finding 1 of 1, BLOCKER
  | F1  src/cache.ts:41
  | The cache grows without a limit
  | Every request adds an entry and nothing removes one.

2. FIX 66ab09d1f3c4, stored and not pushed, 2031-03-04 06:52 UTC: 1 file changed since the pushed commit
  | +12 -4     src/cache.ts
  To read it: hail decisions show octo-org/widgets#10 --fix fix.patch

3. REVIEW of 66ab09d1f3c4, the stored fix by checker, 2031-03-04 06:58 UTC: passed, 0 findings

WHAT HAIL WOULD HAVE POSTED on the pull request. Nothing was posted.

The review, 2031-03-04 06:41 UTC
  | (the whole comment)
```

`--fix fix.patch` writes the fix to a new file and says first whether it may hold a secret. It changes nothing else. An AI agent wrote the fix and nobody has reviewed it, so read it before you apply it. The fix stays available until 14 days after the pull request was closed.

[Shadow mode](coexistence.md#shadow-mode) explains every field, and how to compare Hail with what you did yourself.

To tell Hail something, comment on the pull request, after the label is there and at the beginning of a line:

- `bot:hold-merge` stops the merge of this pull request, and further fixes. It counts whenever you wrote it, also before the label was there. `bot:unhold` lifts it.
- `bot:retry` asks for another try, for example after a limit or a used-up budget.
- Removing the label takes the pull request away from Hail.

## What it costs, and what limits it

**Shadow mode saves no tokens.** Every review and every fix is a full run of your agent, on your subscription or your API account. One pull request usually takes two to six runs: a review, and for each round of findings a fix and another review.

These limits are in the configuration above:

- **Only pull requests with the label.** This is the strongest one. Start with one.
- **6 agent runs per pull request and 20 per day** (`budgets`). A day ends at midnight UTC. After that, pull requests stop with `budget-exhausted`.
- **20 minutes per run** (`timeout`), and one agent at a time (`concurrency`).
- **The size of a pull request.** One above [the limit](limits.md) is not reviewed.

Set a limit at your agent's provider as well. It is the only one that still holds if Hail has a fault.

## Stop everything

| You want                             | Do this                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Stop Hail                            | Press Ctrl+C in its terminal. It takes nothing new and waits for the agent that is running. Press Ctrl+C again to end that agent too. The work goes back into the queue and goes on at the next start. |
| Keep Hail away from one pull request | Remove the label you set for Hail (`bot` in this guide). An agent that is running ends its run; its result is not used.                                                                                |
| Stop agents, and with them the cost  | Stop Hail. There is no other switch for this.                                                                                                                                                          |

`hail kill-switch on` stops **merges only**. Reviews and fixes go on, and go on costing tokens. In shadow mode there is nothing to merge, so it is not the switch you want.

### After a crash or a hard kill

If the machine crashed, or you ended Hail with `kill -9`, start it again as in step 6. Nothing is lost.

- A pull request that was being worked on **stands still for about five minutes** and then goes on. Hail first has to be sure that the old process is gone. The interrupted agent run is repeated, and costs tokens again.
- **The agent that was running can live on without Hail, and costs tokens.** As soon as Hail runs again it ends that agent, at the latest about a minute after the pull request goes on. If Hail does not run again, nobody ends it: look for `claude` or `codex` among your processes.

## Remove Hail again

1. Stop Hail (Ctrl+C) and wait until it has ended.
2. Delete the database: `docker rm -f -v hail-db`.
3. Delete the files: `rm -rf ~/hail-trial ~/hail-trial-key ~/project-hail`.
4. On GitHub, uninstall and delete the app: in the settings where you made it, **Developer settings > GitHub Apps**, your app, **Advanced**.
5. Delete the label you set for Hail (`bot` in this guide). **Not if another bot uses the same label:** then only take it off the pull requests that you gave to Hail.

Hail wrote nothing else to GitHub, and it installs nothing in your system.

## Where to go next

This page is the short trial: one terminal, then you can delete it. [Install Hail](setup.md) is the permanent install, for a person or an agent who leaves Hail running as a service that can go live.

- [What is confirmed to work, and what is not](status.md).
- [Recommendations](recommendations.md): sizes, rounds and budgets that work well.
- [Deployment](deployment.md): several machines, containers, webhooks.
- [Configuration](configuration.md): every setting.

When you agree with what Hail decided, read [going live in steps](deployment.md#going-live-in-steps) before you change the mode. If a step here did not work, please [open an issue](https://github.com/skmeridian/project-hail/issues) and say which. Do not paste your log into it without reading it first.
