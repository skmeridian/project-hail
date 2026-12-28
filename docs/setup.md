# Install Hail

This page installs Hail so that it keeps running, on GitHub, and can be turned live. It is for a person who runs it for a team, and for an AI agent that does the install for them.

[Try Hail in shadow mode](try-shadow-mode.md) is the short trial: one terminal, about an hour, Hail writes nothing, and you delete it afterwards. Stay on that page when you only want to see a decision. Use this page when the machine should keep running.

Hail is pre-alpha and source-available under the PolyForm Small Business license. [status.md](status.md) is the record of what has been tried. Read it before you trust a step. Polling github.com with a GitHub App ran for about two days, from 2026-12-26 to 2026-12-28, in shadow mode on private repositories, as a transient systemd unit under a Linux user of its own, with a Postgres 17 container bound to 127.0.0.1. It stopped cleanly on SIGINT. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail, webhooks from github.com, Windows, macOS and API-key mode have not been tried on a real host. The units in `deploy/systemd` were not used and are untested. `grok login`, `codex login` and Claude's sign-in were done by a person in a terminal as the service user (`sudo -iu <user>`), with a link or code opened in a browser on another machine. Hail does not run those commands. The whole loop, including a merge, has run live only in tests, against an invented server.

The names in the examples are invented: `octo-org/widgets`, `alice`, `bob`, `hail-bot[bot]`, `other-bot[bot]`. Use your own, and do not publish the real ones.

Every secret goes in a file of mode `600`. No command line in this page contains a password, a token or a private key, so a shell history stays clean.

## 0. Before you start

Read this block once. It is the whole list of hosts, sizes, accounts and clicks. The steps after it are the install. A person does the clicks in one sitting, then an agent can do the rest of a shadow install. Going live later asks for more clicks only when you widen the App's permissions then, instead of now.

### Hosts

| Host                 | What you use this page for                                                    |
| -------------------- | ----------------------------------------------------------------------------- |
| Linux with systemd   | The steps below. Node.js 22.14 or newer, git 2.38 or newer, Postgres 17.      |
| Windows, macOS, WSL2 | Not tried on a real host. [Windows, macOS and WSL2](#windows-macos-and-wsl2). |

### Memory, disk and CPU

The defaults, and what they do, are in [Memory and disk](#memory-and-disk). Hail has no CPU setting.

**Gap.** No CPU floor and no CPU cap. The smallest change is a CPU line in the worker unit, the same kind of commented operator choice as `MemoryMax`, or a `jobs` setting. Neither exists.

### Accounts and rights

| Account                       | Rights                                                                                   | Used for                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| A person with `sudo`          | Create the user, the directories and the units                                           | The install                                   |
| Linux user `hail`             | System user, shell `/bin/bash` for the sign-in. Owns `/var/lib/hail`. Reads `/etc/hail`. | The worker, the ingest process and the agents |
| GitHub account                | Owner, or a manager of that account's GitHub Apps                                        | The App, the install, the label, branch rules |
| Postgres role `hail`          | Owner of database `hail`. Not a superuser.                                               | The worker                                    |
| Postgres role `hail_reader`   | No login. Views only.                                                                    | `hail status` for an assistant                |
| People in `trust.maintainers` | Numeric id and login. They may opt in, command and approve.                              | The allowlist                                 |
| The App's bot account         | Not an administrator. Not on a ruleset bypass list.                                      | What GitHub lets the App do                   |

### What only a person can do

Do all of these before the service starts. An agent cannot click them, and it must not invent a flag for them.

1. Create the GitHub App, set the permissions (the shadow column, unless you accept the wider rights now), download the private key, and install the App on the chosen repositories only.
2. Create the opt-in label on each repository.
3. Protect the default branch: required checks, and a pull request required before merging. Do not make the bot an administrator. Do not put the App on a ruleset bypass list.
4. Sign in to Claude Code, Codex or Grok when the vendor's command opens a browser. The commands Hail knows are in [step 4](#4-sign-the-agents-in). Hail never runs them.
5. Read the numeric ids in [step 5](#5-the-github-app) if no signed-in `gh` is available to the agent.

Live steps 2 and 3 ask you to widen Contents, and sometimes Checks or Actions, in the browser. Set those writes in this sitting if you do not want a second one. GitHub then allows them while the file still forbids them. Uninstalling the App is the last browser step, in [step 13](#13-remove-hail).

A sign-in that expires later is another sitting. This repository does not say how long one lasts. That is a gap, in [step 4](#4-sign-the-agents-in).

Fill this in before you install. An agent can fill the rows a command can answer. A person fills the rows that need a browser.

| Fact                                                                                                  | Your value |
| ----------------------------------------------------------------------------------------------------- | ---------- |
| Machine, from the hosts table, and who may administer it                                              |            |
| Commit of Hail you will run (a full git commit id)                                                    |            |
| GitHub account that owns the repositories                                                             |            |
| Who may create a GitHub App there (owner, or a manager of its GitHub Apps)                            |            |
| Repositories Hail will serve, each as `owner/name`                                                    |            |
| One practice repository, empty of real work                                                           |            |
| People Hail may act for: numeric id and login, one line each                                          |            |
| Other bot on those repositories, if one already comments or merges: numeric user id and login         |            |
| Agent programs you will run: Claude Code, Codex, Grok, and how each is paid (subscription or API key) |            |
| Check that must be green, its name, and the app id that reports it                                    |            |
| Postgres: a new container on this machine, or an existing server                                      |            |

### What costs money or tokens

Hail's own program is free to run. Each agent run spends tokens, or money when the agent bills an API key. One review is one agent run, and one fix is another. Shadow mode spends the same tokens as live mode and writes nothing. A pull request that was reviewed in shadow mode is reviewed again after you set `mode: live`, at its real head.

The example configuration caps this with two budgets: 6 agent runs on one pull request, and 40 agent runs in a day. Those numbers are a starting point, not a price Hail computed. A subscription bills the signed-in account. An API key bills that key's account. Hail cannot see sessions you start yourself with the same sign-in.

GitHub Apps are free. The machine, the disk and Postgres are yours to pay for.

### What a person does in a browser

The sitting is the numbered list above. These steps need a GitHub account that may create and install a GitHub App on the chosen account. For an organisation that is an owner, or someone an owner made a manager of its GitHub Apps. Classic branch protection does not apply to administrators by default ([forges/github.md](forges/github.md)).

### What an agent can do alone

With `sudo` on the machine, an agent can install the tools, build Hail, write the mode `600` files, start Postgres, run `hail migrate`, install the systemd units and start them. It cannot click through GitHub, and it must not invent a headless sign-in flag. The sign-in that was tried is in [step 4](#4-sign-the-agents-in).

## 1. The machine

Hail needs:

| Tool                               | Version                                              | How to see it                          |
| ---------------------------------- | ---------------------------------------------------- | -------------------------------------- |
| Linux with systemd                 | current enough to run the units in `deploy/systemd/` | `systemctl --version` prints a version |
| git                                | 2.38 or newer                                        | `git --version`                        |
| Node.js                            | 22.14 or newer                                       | `node --version`                       |
| corepack                           | ships with that Node                                 | `corepack --version`                   |
| Docker, or an existing Postgres 17 | the image pinned below                               | `docker --version`                     |
| The agent CLIs you configured      | Claude Code, Codex, Grok, on `PATH`                  | each program's `--version`             |

If Hail starts on an older Node it prints `Hail needs Node X or newer, and this is Node Y` and exits. If git is older than 2.38 a worker prints `git X.Y is too old: install 2.38 or later. Merging the base branch and checking a change before a push fail with it`. SHA-256 repositories need less from git (2.29). A checkout of a SHA-256 repository works on the machine. Nobody has tried one against GitHub.

`pnpm` is not installed by Hail. After Node is on `PATH`, `corepack prepare` in [step 2](#2-build-hail) installs the version this checkout pins (`pnpm@10.34.10`).

### Memory and disk

Hail does not compute a machine size. These are the defaults it enforces when you leave them unset:

| Setting                    | Default | What it does                                                                                                                  |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `jobs.concurrency`         | 2       | Agent jobs at once. The example sets 2.                                                                                       |
| `jobs.min_free_memory`     | 2GB     | Below this, a worker that already runs one heavy job does not start another. The first still starts. Short jobs are not held. |
| `workspace.max_disk`       | 20GB    | Most disk the work root may use.                                                                                              |
| `workspace.cache.max_size` | 5GB     | Shared git object cache.                                                                                                      |
| `workspace.min_free_disk`  | 2GB     | Below this, no agent job is claimed.                                                                                          |

The short trial asks for 4 GB of free memory and 10 GB of free disk, with `jobs.concurrency: 1`. This install starts at 2. Leave more than `workspace.max_disk` plus `workspace.cache.max_size` plus `workspace.min_free_disk` free, and more than `jobs.min_free_memory` free. A second agent job needs more memory than one. Hail does not say how much. Memory runs out before disk does when several agents work at once. Lower `jobs.concurrency` when it does.

Hail reads the cgroup memory limit and the machine, and uses the smaller. A systemd `MemoryMax` is an operator choice. The unit ships with that line commented out, so Hail sees the whole machine until you set one.

### A user of its own

Hail and the agents run as the same Linux user. The agents can read every file that user can read, including the GitHub App private key. There is no setting that hides the key, and no per-job user. Give the user nothing else: no personal sign-in, no other bot's token.

```sh
sudo useradd --system --create-home --home-dir /var/lib/hail --shell /bin/bash hail
```

`/bin/bash` is there so a person can open a login shell for the sign-in in [step 4](#4-sign-the-agents-in). The worker unit does not open one for a job.

The user owns `/var/lib/hail` only. Settings and the private key stay in `/etc/hail`, readable by the user, not owned as a home for other work.

### Directories

```sh
sudo install -d -o root -g hail -m 750 /etc/hail
sudo install -d -o hail -g hail -m 700 /var/lib/hail/work /var/lib/hail/host
sudo install -d -o hail -g hail -m 700 /var/lib/hail/signin/claude /var/lib/hail/signin/codex /var/lib/hail/signin/grok
```

| Path                          | Mode | Owner     | What it is                                                                         |
| ----------------------------- | ---- | --------- | ---------------------------------------------------------------------------------- |
| `/etc/hail`                   | 750  | root:hail | Configuration. The user can read it and cannot list it for anyone else.            |
| `/var/lib/hail/work`          | 700  | hail:hail | `workspace.root`. Checkouts. Scratch.                                              |
| `/var/lib/hail/host`          | 700  | hail:hail | `workspace.host_root`. Cache, seals, transcripts. Agents must not write here.      |
| `/var/lib/hail/signin/claude` | 700  | hail:hail | `CLAUDE_CONFIG_DIR`                                                                |
| `/var/lib/hail/signin/codex`  | 700  | hail:hail | `CODEX_HOME`. Codex renews its sign-in file here, so the directory stays writable. |
| `/var/lib/hail/signin/grok`   | 700  | hail:hail | `GROK_HOME`. Grok renews its sign-in file here too.                                |

`work` and `host` stay next to each other and are used for nothing else. Do not put the private key under either one.

**It worked** when `sudo -u hail test -w /var/lib/hail/work -a -w /var/lib/hail/host` prints nothing and exits 0.

**If it did not:** `namei -l /var/lib/hail/work` shows the first directory the user cannot walk. Fix that directory's mode. A home of `/var/lib/hail` that is mode `755` is fine. A home of mode `700` owned by root is not.

### Who runs what, and where each secret is

The worker, `hail serve` and every agent run as user `hail`. There is no per-job user. systemd reads `/etc/hail/hail.env` as root, then the process drops to `hail`. An agent child does not receive the worker's environment: the child's environment is an allowlist, and every name that starts with `HAIL_` is refused, as are `DATABASE_URL`, `PGPASSWORD`, `PGPASSFILE` and `PGSERVICEFILE`. The agent's own sign-in variable is passed only when the configuration asks for it.

| Secret                           | File                         | Mode and owner  | Who can read it                                  | How to replace it                                                                                                                                                                                                                                               |
| -------------------------------- | ---------------------------- | --------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database password                | `/etc/hail/db-password`      | `600` root      | root                                             | Write a new file the same way. Set the role's password from it with `ALTER ROLE hail PASSWORD` in a mode `600` SQL file, run like the create, and do not print it. Rewrite `database-url`, `postgres.env` and `hail.env`. Restart the container and the worker. |
| Database URL                     | `/etc/hail/database-url`     | `600` root      | root                                             | Rewrite it from the password file. It is copied into `hail.env` as `HAIL_DATABASE_URL`.                                                                                                                                                                         |
| Operator environment             | `/etc/hail/hail.env`         | `600` root      | root, and the worker after systemd reads it      | Edit the file. Restart the worker. Do not put sign-in directories here.                                                                                                                                                                                         |
| GitHub App private key           | `/etc/hail/app-key.pem`      | `640` root:hail | root and user `hail`                             | Generate a new key on the App's page, replace the file, keep the mode. Restart the worker.                                                                                                                                                                      |
| Webhook secret, when you use one | `/etc/hail/hail.env`         | `600` root      | root, and the ingest process                     | Put the new value in `webhook.secret` and the old one in `webhook.previous_secret`, restart, change GitHub, then remove `previous_secret` at the next restart.                                                                                                  |
| Claude token                     | `/etc/hail/hail.env`         | `600` root      | root, and the worker. Passed to that agent only. | Run `claude setup-token` again and replace the line.                                                                                                                                                                                                            |
| Codex sign-in                    | `/var/lib/hail/signin/codex` | `700` hail      | user `hail`                                      | Run `codex login` again in that directory.                                                                                                                                                                                                                      |
| Grok sign-in                     | `/var/lib/hail/signin/grok`  | `700` hail      | user `hail`                                      | Run `grok login` again in that directory.                                                                                                                                                                                                                       |
| Read-only status URL             | a mode `600` file you choose | `600` root      | whoever you give the file to                     | Write a new password for that login role and replace the URL. The service keeps the operator URL.                                                                                                                                                               |

The App key is readable by the user the agents run as. That is the honest result, not a failed check:

```sh
sudo -u hail test -r /etc/hail/app-key.pem
```

**It worked** at showing the problem when this exits 0 and prints nothing. User `hail` can read the key, and every agent is that user. Codex's sandbox does not limit reading: it was seen to read a file outside the checkout, including the CLI's own sign-in. Grok's write profile read a file outside the checkout with its own file tool. Claude Code's read tools refused such a file once, on Linux, version 2.1.358, and its write profile can still copy a file into a commit message with `git commit -F`. [runners.md](runners.md) and [threat-model.md](threat-model.md) say the same thing: an agent is an ordinary child of the worker's user, minus the credentials the host strips from the environment. The host's checks on what it posts and pushes are the only thing after that.

The password file is not that case:

```sh
sudo -u hail test -r /etc/hail/db-password
```

**It worked** when this exits 1 and prints nothing. The same for `/etc/hail/database-url`, `/etc/hail/hail.env` and `/etc/hail/postgres.env`. The agent is not handed `HAIL_DATABASE_URL`. Hail has not tried whether a process of user `hail` can still read the worker's process environment. Treat that as open until you have tried it on your host.

Another user's files: Hail runs no command that proves an agent cannot read them. `ProtectHome=yes` on the unit hides `/home` from the service and its children. That line has never been booted. A worker you start from a shell does not get it. On Windows, Node cannot tell who may read a file, and the start check warns instead of refusing.

**What to do.** Give user `hail` nothing else: no personal sign-in, no other bot's token, no copy of your home. Keep the key out of `workspace.root` and `workspace.host_root`. For a private repository, a live worker refuses an agent that reads outside the checkout until you set `accept_agents_read_worker_files` for that repository and role, and it still refuses while the worker's user can read another program's sign-in in its home. A public repository cannot be accepted that way. Claude's read-only profile is the one marked `no` on Linux from 2.1.358. Codex and Grok's write profile are `yes`.

**Gap.** Hail does not run the agent as another user, or in a container, without the App key. That is the isolation [runners.md](runners.md) names, and it is not built. The smallest change is a per-job user that cannot read `/etc/hail/app-key.pem` and cannot open the worker's process. Until then, do not put a secret the agent must not see in a file user `hail` can read.

## 2. Build Hail

There is no package to install. Build from this repository at a commit you choose, and keep the whole tree: `hail migrate` reads `migrations/` next to `dist/`, and a worker reads `prompts/` the same way. A copied `dist/cli/main.js` alone is not enough.

Put Node on `PATH` for root and for the `hail` user. The program starts with `#!/usr/bin/env node`.

```sh
sudo git clone https://github.com/skmeridian/project-hail.git /opt/hail
sudo git -C /opt/hail checkout COMMIT
sudo corepack enable
sudo corepack prepare pnpm@10.34.10 --activate
sudo pnpm --dir /opt/hail install --frozen-lockfile
sudo pnpm --dir /opt/hail build
sudo chmod 755 /opt/hail/dist/cli/main.js
sudo ln -sfn /opt/hail/dist/cli/main.js /usr/local/bin/hail
```

Replace `COMMIT` with the commit id from the table in step 0. `chmod` matters because the file is run by its shebang. The same `/usr/local/bin/hail` is what the systemd units start. Do not point the service at another build.

**It worked:**

```sh
hail --version
```

The line is `hail` and the version from `/opt/hail/package.json`. This repository's version is `0.0.0`.

```sh
sudo -u hail env PATH=/usr/local/bin:/usr/bin:/bin hail --version
```

The same line. If this fails, the service will fail the same way.

**If it did not:**

| What you see                             | What to do                                                 |
| ---------------------------------------- | ---------------------------------------------------------- |
| `Hail needs Node …`                      | Install Node 22.14 or newer and put its `bin` on `PATH`.   |
| `corepack: command not found`            | That Node has no corepack. Use a Node build that ships it. |
| `pnpm install` cannot find the lockfile  | You are not in `/opt/hail`, or the checkout is incomplete. |
| `hail: command not found` as user `hail` | `/usr/local/bin` is missing from that command's `PATH`.    |

The agent CLIs go on the same `PATH` the service uses (`/usr/local/bin:/usr/bin:/bin`). A CLI installed only under some other home is invisible once the service starts, because the unit sets `ProtectHome=yes`.

## 3. Postgres

Hail keeps its state in Postgres 17. The image this checkout pins is:

```text
postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57
```

That digest is the one in `docker-compose.yml` and `deploy/compose/docker-compose.yml`.

### A container on this machine

The password is a file. Nothing types it.

```sh
sudo install -m 600 /dev/null /etc/hail/db-password
sudo sh -c 'openssl rand -hex 24 > /etc/hail/db-password'
sudo install -m 600 /dev/null /etc/hail/postgres.env
sudo sh -c 'printf "POSTGRES_PASSWORD=%s\nPOSTGRES_DB=postgres\n" "$(cat /etc/hail/db-password)" > /etc/hail/postgres.env'
```

`/etc/hail/db-password` and `/etc/hail/postgres.env` are mode `600`, owner root. `openssl rand -hex` writes hex, so the password needs no escaping in a URL.

If something else already listens on `127.0.0.1:5432`, use host port `54330` in the `-p` line and in the URL below. The trial uses `54330` for that reason.

```sh
sudo docker run -d --name hail-db --restart unless-stopped -p 127.0.0.1:5432:5432 -v hail-pg:/var/lib/postgresql/data --env-file /etc/hail/postgres.env postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57
```

The port is bound to `127.0.0.1` only. `--restart unless-stopped` brings it back on boot. The volume `hail-pg` keeps the data.

Hail gets its own role, not the superuser. This writes a SQL file from the password file and does not print the password:

```sh
sudo install -m 600 /dev/null /etc/hail/db-init.sql
sudo python3 -c 'from pathlib import Path; pw = Path("/etc/hail/db-password").read_text().strip(); Path("/etc/hail/db-init.sql").write_text("CREATE ROLE hail LOGIN PASSWORD \'" + pw + "\';\nCREATE DATABASE hail OWNER hail;\n")'
```

Wait until the server accepts connections, then:

```sh
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d postgres -f - < /etc/hail/db-init.sql
sudo rm -f /etc/hail/db-init.sql
```

The URL file, still without printing it:

```sh
sudo install -m 600 /dev/null /etc/hail/database-url
sudo python3 -c 'from pathlib import Path; pw = Path("/etc/hail/db-password").read_text().strip(); Path("/etc/hail/database-url").write_text("postgres://hail:" + pw + "@127.0.0.1:5432/hail\n")'
```

This page uses `docker exec` as user `postgres` with no password on the command line. That works when the server trusts connections on its local socket. Hail does not test that trust. If `psql` asks for a password, the image is not trusting the socket: put a mode `600` [password file](https://www.postgresql.org/docs/17/libpq-pgpass.html) where that `psql` looks, and do not use `PGPASSWORD=` on the command line.

**It worked:** `sudo docker exec hail-db psql -U postgres -d hail -c '\conninfo'` prints a line that names database `hail`. `sudo docker ps --filter name=hail-db` shows `Up` and a restart policy of `unless-stopped`.

**If it did not:**

| What you see                                                                   | What to do                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `port is already allocated`                                                    | Bind `127.0.0.1:54330:5432` instead, and write that port into `/etc/hail/database-url`.                                                    |
| `the database refused the user or the password in HAIL_DATABASE_URL, 28P01`    | The URL file and the role disagree. Write the SQL again from `/etc/hail/db-password` and create the role again only if it was not created. |
| `no database answers at the host and port in HAIL_DATABASE_URL`                | The container is still starting, or the port in the URL is wrong. `sudo docker logs hail-db` shows the server log.                         |
| `the database named in HAIL_DATABASE_URL does not exist on that server, 3D000` | The `CREATE DATABASE` did not run. Run the SQL file again.                                                                                 |

### An existing Postgres 17

Skip the container. Create the role and the database `hail` from a SQL file of mode `600`, the same statements as above. Listen on localhost, or on a private address the Hail machine can reach and nothing else can. Put one line `postgres://hail:PASSWORD@HOST:PORT/hail` into `/etc/hail/database-url`, mode `600`. Percent-encode any character in the password that is not a letter or a digit. Hex from `openssl rand -hex` needs no encoding.

### The environment file

`/etc/hail/hail.env` is mode `600`, owner root. systemd reads it as root before the process drops to user `hail`. Write it from the URL file:

```sh
sudo install -m 600 /dev/null /etc/hail/hail.env
sudo python3 -c 'from pathlib import Path; url = Path("/etc/hail/database-url").read_text().strip(); Path("/etc/hail/hail.env").write_text("HAIL_DATABASE_URL=" + url + "\nHAIL_CONFIG_FILE=/etc/hail/hail.config.yaml\n")'
```

Leave sign-in variables out of this file. The worker unit sets them. An empty `CLAUDE_CONFIG_DIR=` in this file would wipe the unit's value. Add `HAIL_WEBHOOK_SECRET=` only when the configuration names `${env:HAIL_WEBHOOK_SECRET}`, and put the secret in the file with an editor, not on a command line. Setting both `HAIL_CONFIG` and `HAIL_CONFIG_FILE` is an error: `set either HAIL_CONFIG or HAIL_CONFIG_FILE, not both`.

`HAIL_DATABASE_URL` is the operator connection. It can change everything. `hail status` prefers `HAIL_READ_DATABASE_URL` when that is set.

### Migrate

```sh
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail migrate'
```

The dot source stays inside `sh -c`, so the URL is not echoed as the command you typed.

**It worked:** one `applied <file>` line per new migration, then `migrations: N applied, M already in place`, and exit 0. Run it again: `migrations: 0 applied, M already in place`.

**If it did not:** `hail: HAIL_DATABASE_URL is not set` means the file was not read. `hail: migrate refused:` means this build and the database disagree; the message says whether to run the newer build or to restore a migration file. `hail: migrate failed (…)` uses the sentences in the table above.

A worker refuses to start until the schema matches this build. The message begins `the database schema is not current:`.

### The read-only account

`deploy/postgres/reader.sql` creates the role `hail_reader` (no login) and the schema `hail_read`. Views hold repository names, commits, times, counts and codes. They do not hold a payload, an error, a patch, a prompt, a comment, a finding or a person's name. Run it as an administrator after every `hail migrate`:

```sh
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail -f - < /opt/hail/deploy/postgres/reader.sql
```

On an existing server, run the same file with `psql` as an administrator of database `hail`.

Then one login for the people and assistants who ask `hail status`. Write the password into a mode `600` SQL file the same way as the Hail role, with this statement and your own role name:

```sql
CREATE ROLE status_alice LOGIN PASSWORD 'hex-from-a-file' IN ROLE hail_reader;
```

Put that account's URL in a mode `600` file. When an assistant runs `hail status`, its environment has `HAIL_READ_DATABASE_URL` set from that file, and it does not have `HAIL_DATABASE_URL`. The service itself keeps the operator URL.

If a later `hail migrate` is refused because views hold columns, run `DROP SCHEMA hail_read CASCADE` as an administrator, run `hail migrate`, then run `reader.sql` again.

### Backup and restore

There is no `hail` backup command. Use Postgres. Shadow decisions store repository content, so the dump is as private as the repositories.

```sh
sudo sh -c 'umask 077; docker exec hail-db pg_dump -U postgres -d hail -Fc > /var/backups/hail.dump'
```

Restore replaces the database contents. Stop the workers first ([step 10](#10-every-day)).

```sh
sudo docker exec -i hail-db pg_restore -U postgres -d hail --clean --if-exists < /var/backups/hail.dump
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail migrate'
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail -f - < /opt/hail/deploy/postgres/reader.sql
```

**It worked** when `pg_dump` exits 0 and the dump file is mode `600` and not empty.

**If it did not:** `pg_dump` exits non-zero and writes the reason on standard error. A dump of a starting server is incomplete: wait until `\conninfo` works and dump again.

Hail has no schedule for this. Nothing in the repository runs `pg_dump` for you. Take a dump before every `hail migrate` of a new build, and as often as you can afford to lose the rows written since the last one. A dump is the whole database: queue, effect ledger, shadow commits and their patches, transcripts are not in it (those are files under `workspace.host_root`). Shadow decisions hold repository content, so the dump is as private as the repositories.

**What a restore loses.** Anything written after the dump. The directories `work` and `host` are scratch and are not in the dump; an in-flight agent run is not reconstructed. Sign-in files are not in the dump. Finished rows also disappear on their own, without a restore, when they are older than the defaults: deliveries 14 days, jobs and agent runs 30 days, effects 90 days, shadow commits 7 days, shadow patches 14 days after the pull request closed, preserved work 30 days, a closed pull request's records 180 days. `hail gc` is what deletes them. [cleanup.md](cleanup.md) is the list.

**Try the restore on an empty machine before you need it.** Use [Moving to another machine](#moving-to-another-machine): a new user, empty `work` and `host`, the dump, `/etc/hail` and the sign-in directories, the same commit, `hail migrate`, `reader.sql`, the same `routing.instance_id`. Do not point it at the repositories until you have read the next paragraphs. Stop it after `hail status` can read the restored database.

**A restored older database can repeat old actions on GitHub.** The effect table in Postgres is the record that a side effect happened. A comment marker on the pull request is not that record: a marker anyone can type proves nothing by itself, and the read-back of comments runs only to settle a row that was left `attempted`. A row that is simply absent, because the dump was taken before the write or because retention deleted it, is treated as not done, and the write is sent again. That covers a comment, a review and a label. A merge is different in one case: before the call, Hail reads the pull request, and one the code host already shows as merged or closed is not merged again. A push whose row is absent is attempted again; the host still refuses a history rewrite and a force push. Nothing else stops the repeat.

**Gap.** There is no second record on GitHub that suppresses a write whose effect row is gone. The smallest change is to do, when the row is absent, the same read the probe already does for an `attempted` row: if the bot's own account already made that post, record the effect and do not post it again. Until that exists, restore a dump only when you accept the repeats, or keep the workers stopped until you have compared `hail decisions` with what GitHub already shows and removed the opt-in from pull requests you do not want touched.

## 4. Sign the agents in

The agents run as user `hail`, with a throwaway home for each job. A subscription is visible to them only when the service sets the variable the adapter names. An API key is a variable in `/etc/hail/hail.env`, mode `600`, and only when that agent's `auth.mode` is `api-key`. In subscription mode Hail strips the API key variables, so a CLI cannot bill an API account by accident.

Sign in once, in a directory only Hail uses. Do not copy your own home into it. Hail cannot count the sessions you start with the same account.

| Agent       | Adapter id    | Sign-in variable    | API key variables                             | Sign-in command Hail knows                                                                       | Renews a file                                        |
| ----------- | ------------- | ------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Claude Code | `claude-code` | `CLAUDE_CONFIG_DIR` | `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` | `claude auth login`, and `claude setup-token` which prints a token for `CLAUDE_CODE_OAUTH_TOKEN` | no                                                   |
| Codex       | `codex`       | `CODEX_HOME`        | `OPENAI_API_KEY` or `CODEX_API_KEY`           | `codex login`                                                                                    | yes, so runs that share one sign-in go one at a time |
| Grok        | a file, below | `GROK_HOME`         | `XAI_API_KEY`                                 | `grok login`                                                                                     | yes, same rule                                       |

The sign-in that was tried is a login shell as the service user. A person runs it. Hail does not. The vendor opens a link or a code, and the person opens that in a browser on another machine.

```sh
sudo -iu hail
```

Inside that shell, point each CLI at Hail's directory and sign in. The files then land under `/var/lib/hail/signin`, not in a home you use yourself:

```sh
export CLAUDE_CONFIG_DIR=/var/lib/hail/signin/claude
export CODEX_HOME=/var/lib/hail/signin/codex
export GROK_HOME=/var/lib/hail/signin/grok
claude setup-token
codex login
grok login
```

Add one line `CLAUDE_CODE_OAUTH_TOKEN=` to `/etc/hail/hail.env`. The value comes from `claude setup-token`, pasted into the file, not into the shell. Codex and Grok write their own files. Those directories must stay writable by `hail`. For `auth.mode: api-key`, add the key variable to `/etc/hail/hail.env` and set `auth.api_key_env` to that name. Leave the subscription variables unset for that agent.

Grok is not a bundled adapter. Copy the illustration and point the configuration at the copy. The path is relative to the configuration file:

```sh
sudo cp /opt/hail/examples/adapters/grok.yaml /etc/hail/grok.yaml
sudo chown root:hail /etc/hail/grok.yaml
sudo chmod 640 /etc/hail/grok.yaml
```

The file's own header says what was tried: Grok 1.0.116 on Linux, subscription, on 2026-12-25, and later live pushes whose version was not recorded. A refused command can end the run. Read [runners.md](runners.md) before you put Grok on the fix role.

The worker unit sets:

```text
CLAUDE_CONFIG_DIR=/var/lib/hail/signin/claude
CODEX_HOME=/var/lib/hail/signin/codex
GROK_HOME=/var/lib/hail/signin/grok
```

**It worked** when [step 7](#7-check-the-configuration) is run with those variables set and the sign-in warning is absent. `hail config check --here` does not ask the vendor whether the session is still valid. It only checks that the variable is set and that the program is on `PATH`.

**If it did not:** the warning names `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`. Export it for the check, and keep the unit's `Environment=` lines. A program that is not found is a `PATH` problem: install it under `/usr/local/bin` or `/usr/bin`.

### When a sign-in ends

This repository does not say how long a sign-in lasts. `hail config check --here` does not ask the vendor whether the session is still valid.

When a run ends because the sign-in is dead, Hail classifies it `auth` only if the CLI's own line matches a pattern in the adapter, and only when the process exited by itself. The patterns include, for Claude Code, lines such as `not logged in`, `oauth token expired` and `your claude.ai login expired`, and for Codex, `not logged in`, `token expired` and `please run codex login`. Those words were not all seen in a live session. Codex was seen to say it was not logged in. Claude's and Codex's used-up-allowance wording was not tried. Grok's is not in the example, so a used-up allowance there is an ordinary failed run and the agent is not paused.

What a person then sees, when the class is `auth` or `usage-exhausted` and every agent for the step is paused:

- One notice on the pull request. The title is `Waiting: agent paused`. The body says `This pull request waits: every agent that could take the next step is paused until a person resumes one.` A signed-out runner is `it is signed out or its key was refused`, and the action names the command: `Sign checker in again: run \`claude auth login\` on the machine where Hail runs it, as the same user and with the same sign-in directory.`When the adapter names a token command, it adds`If Hail is given this sign-in as a token, make a new one with \`claude setup-token\` instead.`
- An allowance is `its usage allowance ran out`, and the action is `Fix the cause, or wait until the allowance is back.` No bundled adapter reads a reset time. A usage pause probes again by itself. An `auth` pause does not: it has no end until you sign in and run `hail breaker clear runner:<id>`. The reply to a clear that worked is `cleared …: N waiting job(s) due now`.
- The log event is the breaker's. `hail breaker list` shows the pause. A misspelled clear prints `hail: nothing is paused at …; see \`hail breaker list\``.

A budget Hail itself counted (the example's 6 runs on one pull request, or 40 in a day) is a different stop. The notice says the budget is used up and how much was spent. That one was not a vendor allowance.

**Gap.** Hail cannot tell you the sign-in has expired until a run fails, and it cannot say when the allowance returns. The smallest change is a lifetime, or a reset time, on the adapter, read from a line the CLI actually prints, tried once and recorded. Until then, a failed run and the notice above are the signal.

## 5. The GitHub App

A person does this in the browser. Use an App. A fine-grained personal access token cannot read check runs on a private repository, because GitHub has no such permission. A classic token that can read a private repository can also write, and Hail refuses it as `read_token`. The log then says `credential.withheld`.

The App belongs to the account that owns the repositories.

1. Open the settings of that account. For your own user: **Settings**. For an organisation: **Your organizations**, then **Settings** beside it. You need to be an owner, or a manager of its GitHub Apps.
2. Open **Developer settings**, then **GitHub Apps**, then **New GitHub App**.
3. Set a name, for example `hail-bot`. Set any homepage address.
4. Under **Webhook**, leave **Active** off for the install in this page. Polling is enough, and nothing has to reach your machine. The webhook path is at the end of this step.
5. Set **Repository permissions** from the table below. Leave every other permission at **No access**. GitHub adds **Metadata: Read-only** itself.
6. Under **Where can this GitHub App be installed?**, choose **Only on this account**. Create the App.
7. On the App's page, copy the **App ID**. That number is `forges.main.auth.app_id`. It is not `bot_id`.
8. Under **Private keys**, generate one key. Move the downloaded file to `/etc/hail/app-key.pem`. Then:

```sh
sudo chown root:hail /etc/hail/app-key.pem
sudo chmod 640 /etc/hail/app-key.pem
```

The `hail` user can read the key. Every agent runs as that user, so every agent can read the key. Mode `640` only stops other users. Do not store the key under `workspace.root` or `workspace.host_root`.

9. Open **Install App**. Install it on the chosen repositories only. Do not install it on all repositories.

### Permissions

Start with the shadow column. Widen a permission only at the live step that needs it. GitHub applies the App's permissions, not the file. A file that says `mode: live` still cannot merge while Contents is read-only.

| Permission      | Shadow                   | Live step 1, posts | When a later step needs more                              | Why Hail asks                                                                                       | Worst the write permission allows                                      |
| --------------- | ------------------------ | ------------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Metadata        | Read-only, added for you | Read-only          | Read-only                                                 | Repository, default branch, rules                                                                   | No write                                                               |
| Actions         | Read-only                | Read-only          | Write only if you set `allow_ci_reruns: true`             | Which workflow produced a check                                                                     | Re-running workflows, and more than re-running. Leave it read-only.    |
| Checks          | Read-only                | Read-only          | Write only if you set `checks.publish.enabled: true`      | Required checks                                                                                     | Publishing a check in Hail's name                                      |
| Commit statuses | Read-only                | Read-only          | Read-only                                                 | Statuses on a commit                                                                                | The write column has no Hail use                                       |
| Contents        | Read-only                | Read-only          | Read and write at live step 2 (fixes) and step 3 (merges) | Clone, read a file, see branch rules                                                                | Merge a pull request, and delete a branch                              |
| Issues          | Read-only                | Read and write     | Read and write                                            | Comments and labels                                                                                 | Post a comment, add or remove a label, create a label                  |
| Pull requests   | Read-only                | Read and write     | Read and write                                            | Read the pull request. Posting a comment needs write, and GitHub has no smaller permission for that | Create, update, close, approve, and enqueue or dequeue the merge queue |

Write access to **Contents** lets the App merge a pull request and delete a branch. Write access to **Pull requests** lets the App enqueue and dequeue the merge queue, and also approve, edit and close a pull request. With both, a worker whose file allows it can merge. Two things stand in front of that, and both have to hold:

- Hail's settings. The example starts with `mode: shadow`, `fix.enabled: false`, `merge.mode: manual` and `sync.policy: never`. `hail kill-switch on` stops merges and does not stop reviews, fixes or tokens.
- GitHub's rules on the default branch. The rule that holds the merge back is: required checks, a pull request required before merging, the bot account is not an administrator, and the App is not on a ruleset bypass list. Classic branch protection does not apply to administrators by default. If the App can bypass the rules, nothing at GitHub holds the merge back.

`forges.main.auth.installation_id` has no effect. Leave it out. Hail looks the installation up itself, with `GET /repos/{owner}/{repo}/installation`, then `POST /app/installations/{id}/access_tokens`. One App can be installed on many repositories. Each token is limited to one repository.

### The ids

Hail knows accounts by number. A login can be renamed.

| Value                 | Where it goes                | Where to read it                                                                                                                                                           |
| --------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App ID                | `forges.main.auth.app_id`    | The App's page, **App ID**                                                                                                                                                 |
| Bot account id        | `forges.main.bot_id`, quoted | `https://api.github.com/users/NAME%5Bbot%5D` with the App's name in lower case and spaces turned into `-`. The `id` field. The organisation is not part of that URL.       |
| A person's id         | `trust.maintainers`          | `https://api.github.com/users/LOGIN`, the `id` field                                                                                                                       |
| Another bot's user id | `foreign_bots`               | `https://api.github.com/users/NAME%5Bbot%5D`, the `id` field. The App ID is a different number.                                                                            |
| Check app id          | `checks.required[].source`   | The command below. For GitHub Actions the source is `app:<that id>:workflow:<path>`. The slug Hail treats as Actions is `github-actions`. This id is not your Hail App ID. |

```sh
gh api repos/OWNER/REPO/commits/COMMIT/check-runs --jq '.check_runs[] | {name, source: "app:\(.app.id)"}'
```

`COMMIT` is a commit that has the check. Without the workflow path, an Actions check has no source id that a required check can match, and the gate never reaches `would-merge` on it.

Never put your own id in `bot_id`. Hail would treat you as itself and ignore your label and your comments.

### Labels

On each repository Hail serves, create a label whose name matches `consent.label`. The example uses `hail`. Create `bot` only if you leave the default label. Hail compares the name exactly, including letter case.

`hail config check --online` reports `the repository has no label "hail"` when it is missing, and that is a problem: nobody can opt a pull request in.

### Webhooks, or polling

The example sets `polling.enabled: true` and `webhook.enabled: false`. A worker in loop mode polls every `polling.interval` (the default is `2m`). It needs no public address.

To receive events within seconds, a person turns the webhook on:

1. Put a secret in `/etc/hail/hail.env` as `HAIL_WEBHOOK_SECRET=`, with an editor.
2. In the configuration, set `webhook.enabled: true` and `webhook.secret: ${env:HAIL_WEBHOOK_SECRET}`.
3. On the App, set the webhook URL to `https://HOST/webhook/main` (`main` is the forge id in the example), content type **application/json**, and the same secret.
4. Subscribe to `issue_comment`, `pull_request`, `pull_request_review`, `push`, `check_suite` and `workflow_run`.
5. Start `hail-ingest.service` ([step 8](#8-run-it-as-a-service)). Something in front of it must terminate TLS. `hail serve` speaks plain HTTP and listens on `127.0.0.1:8080` unless you pass `--host` and `--port`.

Keep polling on as well. A delivery missed before a repository was in the file comes back only through polling.

## 6. The configuration

Save this as `/etc/hail/hail.config.yaml`, mode `640`, owner `root:hail`. Change every line marked `CHANGE`. The invented values load as they are, which is how the repository checks this page. They will not talk to your GitHub until you change them.

The file starts in shadow, with merging off: `fix.enabled: false`, `merge.mode: manual`, `sync.policy: never`. Step 1 of going live sets `mode: live` and leaves those three. `mode: live` with the defaults (`fix.enabled: true`, `merge.mode: direct`, `sync.policy: merge-base`) allows posts, fixes, branch updates and merges together.

```yaml
# Permanent install. Starts in shadow and merges nothing.
# Change every line marked CHANGE. Invented values only.

version: 1

routing:
  instance_id: hail-main # CHANGE: any name. Keep it forever for this database.

secrets:
  app_key: file:/etc/hail/app-key.pem

forges:
  main:
    kind: github
    bot_id: "4000" # CHANGE: the bot account id. Quoted. Never your own id.
    auth:
      type: app
      app_id: 4242 # CHANGE: the App ID.
      private_key: ${secret:app_key}
    webhook: { enabled: false }
    polling: { enabled: true, interval: 2m }
    # Delete foreign_bots when Hail is the only bot on this GitHub account.
    foreign_bots:
      - { id: "5151", login: "other-bot[bot]" } # CHANGE: that bot's user id.

workspace:
  root: /var/lib/hail/work
  host_root: /var/lib/hail/host

agents:
  checker:
    type: cli
    adapter: claude-code
    auth: { mode: subscription }
    model: change-me-claude # CHANGE: a model id your CLI accepts. Hail has none built in.
    effort: medium
    timeout: 20m
  writer:
    type: cli
    adapter: codex
    auth: { mode: subscription }
    model: change-me-codex # CHANGE
    effort: medium
    timeout: 20m
  # Not on a role. Grok's write profile reads outside the checkout. A live
  # worker refuses that on a public repository. On a private one you would
  # list the role in accept_agents_read_worker_files. Read runners.md first.
  grok:
    type: cli
    adapter: grok.yaml
    auth: { mode: subscription }
    model: change-me-grok # CHANGE
    effort: medium
    timeout: 20m

budgets:
  limits:
    - { scope: thread, window: per_pr, unit: agent_runs, limit: 6 }
    - { scope: global, window: per_day, unit: agent_runs, limit: 40 }

jobs:
  concurrency: 2

defaults:
  trust:
    maintainers:
      - { id: "1001", login: alice } # CHANGE: id and login of each person.
  roles:
    review:
      agents: [checker]
      model: change-me-claude # CHANGE: same kind of id as the agent, per role.
      effort: high
    fix:
      agents: [writer]
      model: change-me-codex # CHANGE
      effort: medium
      min_enforcement: sandboxed
  review:
    distinct_from_fixer: prefer
  fix:
    enabled: false # CHANGE to true at live step 2.
  merge:
    mode: manual # CHANGE to direct at live step 3, or queue at step 4.
    strategy: squash
  sync:
    policy: never # CHANGE to merge-base at live step 5.
  consent:
    mode: label
    label: hail
    on: hail:on
    off: hail:off
  commands:
    fix: hail:fix
    review: hail:review
    retry: hail:retry
    extend: hail:extend
    approve: hail:approve
    waive: hail:waive
    hold: hail:hold-merge
    unhold: hail:unhold
    clear_review: hail:clear-review
    accept_base_loss: hail:accept-base-loss
    require_evidence: hail:require-evidence
  checks:
    setup:
      - { name: install, run: [npm, ci] } # CHANGE: how this repository installs.
    commands:
      - { name: test, run: [npm, test] } # CHANGE: how this repository tests.
    required:
      # CHANGE the name, the app id and the workflow path. The app id is the
      # one that reports the check, not the Hail App ID.
      - { name: test, source: "app:9001:workflow:.github/workflows/ci.yml" }

repos:
  octo-org/widgets: # CHANGE: owner/name. Add the practice repository first.
    mode: shadow # CHANGE to live only in step 9, on one repository at a time.
```

`commands.waive` is accepted and has no effect in this build. Beside another bot the check does not warn about a renamed command word. `bot:hold` in a comment and `bot:hold-merge` in a comment or the description still hold Hail while `commands.default_hold_words` is true, which is the default. What lifts a hold is `hail:unhold`.

Two bots that are both allowed to write must never be live on the same pull request. Hail does not notice the other bot's work and refuse. You keep them apart. [Step 16](#16-two-bots-on-one-pull-request) is that rule. When Hail is the only bot, delete `foreign_bots`. You can keep the `hail:` words. If you delete the `commands` block as well, the words go back to `bot:fix`, `bot:review`, `bot:retry`, `bot:extend`, `bot:approve`, `bot:waive`, `bot:hold-merge`, `bot:unhold`, `bot:clear-review`, `bot:accept-base-loss` and `bot:require-evidence`, and the label default is `bot`.

A repository with no `mode` is in shadow mode. Hail writes only where the file says `mode: live`. The example sets `shadow` on the line marked `CHANGE`.

`timeout: 20m` ends a run that prints forever sooner than the default `2h`. The unit's stop timeout is 130 minutes, which covers the default. If you raise `timeout` above 2 hours, raise `TimeoutStopSec` in the worker unit by the same amount.

`min_enforcement: sandboxed` on the fix role matches Codex. Claude's write profile is `prompt-only`. Do not put `checker` on `roles.fix` unless you set `workspace.accept_detection_only: true` and accept that Hail notices a write outside the checkout afterwards. The worker refuses to start otherwise.

Model ids are yours. Hail does not ship one. `effort` is `low`, `medium`, `high` or `max`.

**It worked** when step 7 prints `configuration is valid` and exits 0.

**If it did not:** `configuration is NOT valid` lists each key. Unknown keys are rejected. A secret written as a raw value, instead of `${secret:NAME}` or `file:/absolute/path`, is rejected when it looks like a secret.

## 7. Check the configuration

`--online` and `--here` can be combined. `--online` needs the network and the App key. `--here` needs the directories, the CLIs and the sign-in variables. Neither needs the database.

```sh
sudo -u hail env PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/hail CLAUDE_CONFIG_DIR=/var/lib/hail/signin/claude CODEX_HOME=/var/lib/hail/signin/codex GROK_HOME=/var/lib/hail/signin/grok hail config check --online --here /etc/hail/hail.config.yaml
```

Exit 0 means the file loads and nothing in it keeps `hail worker` from starting. Exit 1 means it does not, or `--online` found a problem that would keep Hail from working. A bad flag exits 2. `--strict` also exits 1 when there is a warning.

The first line is one of:

| Line                         | Meaning                                                             |
| ---------------------------- | ------------------------------------------------------------------- |
| `configuration is valid`     | It loads, and a worker can start.                                   |
| `configuration loads`        | It loads, and a worker refuses to start. The next section says why. |
| `configuration is NOT valid` | It does not load.                                                   |

Then `problems`, `hail worker does not start with it`, `warnings` and `notes`, only when there is something to say. Then `stages:`, `agents of <slug>:` and lines of `path = value`. Secret-like values print as `(set, not shown)`.

`--online` adds a block whose first line is `asked the code hosts: nothing found that keeps Hail from working`, or `asked the code hosts: Hail could not work like this`. It only reads. It uses the configured credentials. It cannot see which write permissions the App lacks, so a read-only App still passes while you are in shadow.

`--here` adds `looked at this machine: nothing found that keeps Hail from working`, or `Hail could not work like this`. It starts nothing and writes nothing.

### Warnings that are normal

These are warnings, so exit 0 without `--strict`. Read them anyway.

| When                                                                    | The text                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--here`, and a sign-in variable is unset                               | `CLAUDE_CONFIG_DIR is not set here. An agent starts with an empty home directory, so without it the agent is probably not signed in` (or `CODEX_HOME`, or `GROK_HOME`)                                                                                                                                                                                                                                                                                              |
| `--here`, after you have set `mode: live`                               | `for a live repository, the start of a worker also asks the code host whether it is public, and an agent for its version. That was not asked here`                                                                                                                                                                                                                                                                                                                  |
| `--online`, Contents is still read-only                                 | `The code host says that Hail may not push to this branch, and it does not show that Hail's credential may write contents at all. A credential that may only read can push nowhere, so this does not tell whether a rule restricts who may push here. In shadow mode this stays an open condition: Hail says at best that it would merge once that is known. In live mode it would refuse every merge into the default branch until its account may write contents` |
| `--online`, and a branch rule cannot be evaluated                       | Begins `The gate refuses every merge into the default branch.`                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--here`, and `PATH` contains `workspace.root` or `workspace.host_root` | `an entry of PATH lies in this directory, which holds the files of pull requests. Take it out of PATH: programs are looked up there`                                                                                                                                                                                                                                                                                                                                |

A missing label is a problem, not a warning. Fix it before you start the service.

A note is not a failure. While `foreign_bots` is set and a word is still a default, the note names that word and points at [coexistence.md](coexistence.md). The example renames the words, so that note stays quiet.

**If it did not:** the `problems` section names the setting. `cannot read file "/etc/hail/hail.config.yaml"` means the user cannot read it (`640` `root:hail`). `its program "claude" was not found here` means `PATH`. A private key the process cannot read is reported when a worker starts: `hail: worker cannot start: secret 'app_key': the file is not readable`, or `the file does not exist`.

## 8. Run it as a service

The units live in `/opt/hail/deploy/systemd/`. A test checks that every command they start exists, with its flags. Treat the first boot of these files as their first test.

`hail-worker@.service` runs `hail worker --mode loop --capabilities %i` as user `hail`. Start `agent`. That capability also takes short jobs. A `short` instance prints `hail: WARNING: this worker takes no agent jobs.` and leaves reviews waiting. One agent worker is enough.

The unit sets `HOME=/var/lib/hail`, `PATH=/usr/local/bin:/usr/bin:/bin`, the three sign-in directories, `WorkingDirectory=/var/lib/hail`, `UMask=0077`, `ProtectSystem=strict`, `ProtectHome=yes`, `ReadWritePaths=/var/lib/hail` and `StateDirectory=hail`. `ProtectSystem=strict` makes the rest of the filesystem read-only. The sign-in directories are under `/var/lib/hail`, so Codex and Grok can renew their files. `MemoryMax` is commented out on purpose. Uncomment it with `systemctl edit hail-worker@agent` if you want a ceiling. `8G` is a starting point to edit, not a number Hail chose. `MemorySwapMax=0` beside it keeps the ceiling from spilling into swap. Without `MemoryMax`, Hail sees the whole machine.

`TimeoutStopSec=130min` is longer than the default agent timeout of 2 hours, so a stop lets the job finish or be released. `Restart=always` and `RestartSec=5` restart a process that exits on its own. `systemctl stop` sends a signal and does not restart it. Exit 0 is a clean end (stopped, drained, once, idle). Exit 1 means a job failed, and the unit starts again.

`hail-ingest.service` is optional. It runs `hail serve`. The process stops accepting and finishes requests within 10 seconds. The unit's `TimeoutStopSec=15` is a margin around that, not a Hail setting. Ingest keeps nothing on disk.

Logs go to stdout and stderr as JSON lines. journald stores them and rotates them. `observability.logs.sinks` and `observability.logs.level` have no effect in this build. Do not set a file sink and then look for the file. Metrics are off until you set `observability.metrics.exporter: prometheus` (host `127.0.0.1`, port `9464`, path `/metrics`). The example rules in `deploy/observability/prometheus/alerts.yml` are named `HailQueueNotDraining`, `HailLeaseNotRenewed`, `HailJobFailureRatioHigh`, `HailMergeQueueNotLeft`, `HailNoticeNotPosted`, `HailBreakerOpen`, `HailBudgetNearlyExhausted`, `HailBudgetExhausted`, `HailForgeErrorsHigh`, `HailForgeRateLimitLow`, `HailSecretFound`, `HailDiskLow`, `HailResourcesNotReleased` and `HailMetricSamplesRefused`. Their thresholds are guesses. No alert has been seen firing.

```sh
sudo cp /opt/hail/deploy/systemd/hail-worker@.service /opt/hail/deploy/systemd/hail-ingest.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hail-worker@agent
```

Enable `hail-ingest.service` only after the webhook is configured.

**It worked:**

```sh
systemctl is-active hail-worker@agent
```

prints `active`. Then:

```sh
sudo journalctl -u hail-worker@agent -n 50 --no-pager
```

shows `worker.starting`. The first time this instance takes a repository's lease it also logs `ownership.claimed`. A later start that still holds the lease does not log that again. In shadow mode there is no `worker.live` line. After you go live, `worker.live` matches the sentence on stderr: `octo-org/widgets: Hail writes there (posts)` and nothing else, at step 1.

**If it did not:**

| What you see                               | What to do                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `status=203/EXEC`                          | `/usr/local/bin/hail` is missing, or `node` is not on the unit's `PATH`.                                                        |
| `Hail needs Node …`                        | The unit's `PATH` found an old Node.                                                                                            |
| `the database schema is not current`       | Run `hail migrate` as in step 3.                                                                                                |
| `the workspace directories cannot be used` | Step 1's directories are missing or not writable by `hail`.                                                                     |
| `git 2.x is too old`                       | Install git 2.38 or newer on the unit's `PATH`.                                                                                 |
| The process restarts every few seconds     | `sudo journalctl -u hail-worker@agent -n 20 --no-pager` shows the line. Fix that cause. `Restart=always` is doing what it says. |

On boot, `enable` is what brings the unit back. The Postgres container comes back through `--restart unless-stopped`. Start order is not hard: the unit has `After=network-online.target` and no dependency on the database. A worker that starts first exits, and systemd starts it again after `RestartSec=5`.

**A running job when the machine stops or the unit restarts.** The first stop signal logs `worker.stop-requested` with `"count":1` and lets the job in flight finish. systemd waits up to `TimeoutStopSec` (130 minutes) before it kills the process group. A second signal logs `"count":2` and aborts the agent. If the process is killed, the job's lease (`jobs.lease`, 5 minutes) is what frees it: the worker that comes back claims it again. The agent work that was only in the killed process is gone. An effect row left `attempted` is settled by reading GitHub, not by sending the write again blind. Rows already in Postgres stay.

**Events missed while the machine was off.** Polling lists every open pull request on every poll, with no time bound. A pull request the cursor still calls open, and that closed while Hail was down, is read on its own. Comments and reviews on a pull request that is still open are read when its update time moved, and an opted-in one is read completely again after an hour even when that time did not move. A pull request that was opened and closed while Hail was down, and that was never in the cursor, is not listed. Reconcile looks back `reconcile.lookback` (24 hours) over pull requests Hail already knows. Webhook deliveries are not stored while ingest is down; with polling left on, the worker finds the open pull requests when it returns. GitHub does not send a failed delivery again by itself.

**It worked**, and this has never been done on a host: reboot the machine. After it, `systemctl is-active hail-worker@agent` prints `active`, `sudo docker ps --filter name=hail-db` shows `Up`, and the log shows `worker.starting`. If the database was slower than the worker, you also see the worker exit and start again, then stay up.

**Gap.** Nothing has booted these units, so the order is not proven. The smallest change that would make the order hard is a service that starts the database and a `Requires=` and `After=` from the worker unit to it. Those lines are not in the unit. The smallest change that proves the current retry is to boot once and record it in [status.md](status.md).

## 9. The first pull request, then live

Use the practice repository, still in shadow. A person opens a pull request and adds the label `hail`.

Within one poll interval (`2m` in the example) the log shows `poll.repo.done` for that repository. Then `agent.start` and `agent.done`. A write that shadow held back is `effect.would`. Nothing appears on GitHub.

Read the decision:

```sh
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail decisions --repo octo-org/widgets'
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail decisions show octo-org/widgets#1'
```

`hail decisions show octo-org/widgets#1 --fix /tmp/fix.patch` writes a patch and applies nothing. The command says what the secret scan found, and that nobody has reviewed the patch.

`hail status` prints who must act. With only `HAIL_DATABASE_URL` set it also prints `this used HAIL_DATABASE_URL, which can change everything. For an AI assistant set HAIL_READ_DATABASE_URL instead (deploy/postgres/reader.sql)`.

Agree with several decisions before any live step. Shadow decisions do not carry over. Each opted-in pull request is reviewed again at its real head, and that spends tokens again.

### Live, one step at a time

Do this on the practice repository first. Steps 1 and 2, answers to review comments, and Hail's own checks were tried on 2026-12-27 and 2026-12-28. Steps 3, 4 and 5 were not. Protect the default branch first (step 0). Widen the App's permissions only as the table in step 5 says.

Write all four settings of a step. `mode: live` alone allows posts, fixes, branch updates and merges.

| Step              | Change                                                                                                          | Before the next step                                                                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Reviews        | `mode: live`. Leave `fix.enabled: false`, `merge.mode: manual`, `sync.policy: never`. Contents stays read-only. | Restart is not required for a repository that was already live. A repository that was shadow becomes live at the next start of the worker. The start line says `posts` and nothing else. One review per commit. `off` gets one answer. `hail status` shows a job, a wait or a notice for each opted-in pull request. |
| 2. Fixes          | `fix.enabled: true`, and Contents read and write.                                                               | Only the finding changes. A commit a person pushes meanwhile stays.                                                                                                                                                                                                                                                  |
| 3. Merges         | `merge.mode: direct`, on one pull request.                                                                      | The merged commit is the reviewed one. A hold in the last minute stops it.                                                                                                                                                                                                                                           |
| 4. Queue          | `merge.mode: queue`, where GitHub has a merge queue.                                                            | An entry leaves the queue after a hold.                                                                                                                                                                                                                                                                              |
| 5. Branch updates | `sync.policy: merge-base`.                                                                                      | A commit a person pushes meanwhile stays. No test has pushed an update or a settled conflict in live mode through a whole worker.                                                                                                                                                                                    |

Replace the file by renaming a finished one over it (`mv`). A worker re-reads the file. `mode: shadow` takes effect without a restart: it sends nothing more after the next look. `mode: live` for a repository that was shadow takes effect at the next start.

`hail kill-switch on` stops every merge at once and does not stop reviews or fixes. The reply is `kill switch on: nothing is merged`. `hail kill-switch status` prints the same line, and the time it last changed.

### Which stage is active, and the way back

The file is what you asked for. The process never becomes more permissive than it was when it started: it uses the stricter of the two. `shadow` and `off` take effect without a restart. `live` takes effect without a restart only when this process already started that repository as live and you set it back. A repository that was `shadow` at start becomes live only when you start the worker again.

| Stage                     | Setting                                                                                          | How you see it                                                                                                                                  | Way back                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Shadow                    | `mode: shadow` on that repository                                                                | No `worker.live` line for it. Writes log `effect.would`. `hail config check` prints the `mode` value.                                           | Stay here.                                                                            |
| Practice repository, live | `mode: live` on the practice repository only. The real one stays `shadow` or is not in `repos`.  | After the start that first has it live, stderr and `worker.live` say `octo-org/widgets: Hail writes there (posts)` and nothing else, at step 1. | `mode: shadow` or `mode: off`. No restart. The next look sends nothing more.          |
| Real repository, live     | The same settings, on the real repository, after the practice one has done the step you will use | The same start line, with that repository's name. `hail status` shows a job, a wait or a notice for each opted-in pull request.                 | `mode: shadow` or `mode: off` on that repository. The practice one can stay as it is. |

`hail config check` reads the file, not the mode the running process started with. After you set a shadow repository to live, the file says live and the process still withholds writes until you restart it. The log event `repo.mode-changed` is the other direction: a job saw the file become stricter.

### A stop that works at once, and what stays on the pull request

| Stop                                                   | When it takes effect                                                                                                            | What GitHub still shows                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `mode: shadow` or `mode: off`, file replaced with `mv` | The next look, before the next write. No restart. An agent then running is ended within about 10 seconds. Its answer is unused. | Comments, reviews, labels and commits already posted stay. Hail does not delete them.                                           |
| Remove the opt-in label                                | The next side effect. A running agent is ended and its result is unused.                                                        | The same. The label is gone.                                                                                                    |
| `hail kill-switch on`                                  | The next merge decision. Reviews and fixes continue. The reply is `kill switch on: nothing is merged`.                          | An entry Hail already put in the merge queue is taken out when the worker next looks at it, if a worker is running.             |
| `sudo systemctl stop hail-worker@agent`                | The first signal lets the job finish, up to 130 minutes. A second one aborts the agent.                                         | Nothing new is posted after the process is gone. A queue entry is not removed while no worker runs, and the queue can merge it. |

`mode: off` or removing the repository makes the jobs wait, and they end after two weeks. While a worker runs, Hail's own merge-queue entries are taken out before the repository is dropped. The log says `merge.queue_leaving` and then `merge.queue_left`. One that does not come out gets one notice. While no worker runs, nothing takes an entry out, and the queue can merge it. `mode: shadow` sends nothing more and does not drop the repository. The usual wait between looks at a queued entry is 5 minutes.

When the practice repository has done the step you intend to use, add the real repository to `repos`, in shadow, and walk the same steps.

## 10. Every day

### One check of the whole install

Run these after the first opted-in pull request on the practice repository. Each one is also the check for its own step, collected here.

| Step                 | Command                                                                                 | When all is well                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User and directories | `sudo -u hail test -w /var/lib/hail/work -a -w /var/lib/hail/host`                      | Prints nothing, exits 0                                                                                                                                                                 |
| Build                | `sudo -u hail env PATH=/usr/local/bin:/usr/bin:/bin hail --version`                     | `hail 0.0.0`                                                                                                                                                                            |
| Database             | `sudo docker exec hail-db psql -U postgres -d hail -c '\conninfo'`                      | A line that names database `hail`                                                                                                                                                       |
| Configuration        | the `hail config check --online --here` command in [step 7](#7-check-the-configuration) | First line `configuration is valid`, then `asked the code hosts: nothing found that keeps Hail from working`, then `looked at this machine: nothing found that keeps Hail from working` |
| Service              | `systemctl is-active hail-worker@agent`                                                 | `active`                                                                                                                                                                                |
| Worker log           | `sudo journalctl -u hail-worker@agent -n 50 --no-pager`                                 | A line with `worker.starting`                                                                                                                                                           |
| Events from GitHub   | the same journal, after one poll interval                                               | `"event":"poll.repo.done"` and `"repo"` naming the practice repository. Then `agent.start`. In shadow, `effect.would`.                                                                  |
| One pull request     | `hail status octo-org/widgets#1` with the environment file sourced as below             | A job, a wait or a notice                                                                                                                                                               |

The `poll.repo.done` line is what the code logs when a poll finishes. A webhook delivery, if you turned that on, is `"event":"webhook.accepted"` on the ingest unit, with `repo`, `kind` and `delivery`.

```sh
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail status'
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail decisions'
```

`hail status` exits 0 whatever the answer, 1 when the database cannot be read, and 2 when a pull request is named badly (`hail: name the pull request as <owner>/<name>#<number>, or add --repo`). It changes nothing and asks no code host. `hail status octo-org/widgets#1` is one pull request. `hail status --json` is for scripts.

`hail decisions` defaults to the last 30 days and 100 lines. `--repo`, `--since 7d`, `--outcome would-merge` and `--missing` filter it. Outcomes are `would-merge`, `would-merge-if`, `would-not-merge` and `undecided`. It exits 0 whatever the decisions are.

An assistant uses the read-only URL and the skill `skills/hail-status`. [ask-hail.md](ask-hail.md) says where to copy it. Codex's sandbox needs a network path to Postgres for that.

### Pause, stop one pull request, stop everything

| You want              | Command or edit                                                                 | What continues                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| See pauses            | `hail breaker list`                                                             | Prints `nothing is paused`, or one line per pause.                                                                    |
| End one pause         | `hail breaker clear runner:<id>` or `repo:<slug>` or `thread:<key>` or `global` | `cleared …: N waiting job(s) due now`. A miss prints `hail: nothing is paused at …; see \`hail breaker list\``.       |
| Stop merges only      | `hail kill-switch on`                                                           | Reviews, fixes and tokens continue. `hail kill-switch status` reports it. `hail kill-switch off` allows merges again. |
| Stop one pull request | Remove the opt-in label                                                         | A running agent is ended and its result is unused.                                                                    |
| Stop one repository   | `mode: off`, or delete it from `repos`                                          | No restart. Jobs wait, and end after two weeks.                                                                       |
| Stop the process      | `sudo systemctl stop hail-worker@agent`                                         | It does not come back until you start it. A second interrupt while it is stopping aborts the agent.                   |

`hail kill-switch on` and `hail breaker clear` take `--by <name>` for the audit row. The name is stored and not printed.

While workers run, you do not need `hail tick`. A loop worker polls, takes back jobs of dead workers and cleans the disk. `hail gc` does one cleaning pass on the machine you run it on. `hail gc --dry-run` changes nothing. The report is on stdout. Exit 0 means everything could be read and every removal worked or was left for later.

### What to alert on

journald is the log. These event names are worth a person:

| Event                                  | Why                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `job.failed`                           | A job failed.                                                                              |
| `gc.failed`                            | A cleanup could not finish.                                                                |
| `disk.blocked`                         | Agent jobs are not claimed because of disk. `disk.recovered` means they are claimed again. |
| `notice.failed`                        | A notice was not posted.                                                                   |
| `credential.withheld`                  | A clone had no read-only credential. On a private repository the review does not start.    |
| `worker.claim.waiting`                 | Jobs are waiting and something holds them.                                                 |
| `config.reread-failed.warn`            | The file could not be used. Stops in it still apply. The rest stays as it was.             |
| `worker.settings.differ.warn`          | Two workers of one instance disagree.                                                      |
| `assignment.paused`, `assignment.halt` | A role has no agent that can run.                                                          |
| `step.waiting`                         | A step has no free worker.                                                                 |

`effect.would` is normal in shadow and means a write was held back. On a live repository it means the write did not go out.

The Prometheus rules above are the same ideas as gauges. They have not been seen firing. None of them fires when the process is gone, because a dead process exports nothing. Start with the log events.

### Something outside Hail must notice that it is down

Hail has no alert sender and no test-alert command. `GET /health` on `hail serve` answers 200 with `"status":"ok"` while that process is up. The `database` field is `"unknown"`, `"up"` or `"down"`. `checkedAt` is `null` until the first probe, then an ISO time. `GET /ready` answers 200 with `"status":"ready"` only when `database` is `"up"` and the process is not stopping. While it is stopping the answer is 503, `"status":"unavailable"`, `"reason":"draining"`. Before the first probe the reason is `"starting"`. When the probe failed the reason is `"database_down"`. Those routes exist only when ingest is running. The worker, which is the process that does the work, does not serve them.

The watch that does not depend on Hail is the service manager:

```sh
systemctl is-active hail-worker@agent
```

**It worked** when this prints `active`. A stopped unit prints `inactive`. That is the test: `sudo systemctl stop hail-worker@agent`, confirm the watcher you already use sees `inactive`, then `sudo systemctl start hail-worker@agent` and confirm `active`. Nothing in this repository has run that test. If you enabled metrics (`observability.metrics.exporter: prometheus`, host `127.0.0.1`, port `9464`, path `/metrics`), a scrape that fails is also outside Hail. `deploy/observability/prometheus/alerts.yml` has no rule for a missing target.

**Gap.** Nothing shipped notices you when Hail is down. The smallest change is a rule in that alerts file for the scrape target being down, and a watcher you run outside Hail for `systemctl is-active`. A command inside `hail` cannot send the alert after the process has died.

## 11. A new version

Pick the new commit. Build it in place:

```sh
sudo git -C /opt/hail fetch
sudo git -C /opt/hail checkout COMMIT
sudo pnpm --dir /opt/hail install --frozen-lockfile
sudo pnpm --dir /opt/hail build
sudo chmod 755 /opt/hail/dist/cli/main.js
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail migrate'
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail -f - < /opt/hail/deploy/postgres/reader.sql
sudo systemctl restart hail-worker@agent
```

`git fetch` needs the network. `hail migrate` of a build older than the database prints `hail: migrate refused:` and tells you to run the newer build. A database that is behind prints `N migration(s) are not applied; run hail migrate first` when a worker starts.

A restart waits up to `TimeoutStopSec` (130 minutes) so a running job can finish. To go back, check out the previous commit, build, and run that build. If its migrate refuses because the database is ahead, stay on the newer build. Do not edit a migration file.

`/usr/local/bin/hail` is a symlink into `/opt/hail`, so the service and your shell pick up the new build together.

**Which version is running.** `hail --version` prints `hail` and the version from `package.json`. This repository's version is `0.0.0`, on every commit. The commit is the version that matters:

```sh
git -C /opt/hail rev-parse HEAD
```

**It worked** when that prints the commit you checked out, and `sudo -u hail env PATH=/usr/local/bin:/usr/bin:/bin hail --version` prints `hail 0.0.0`. `systemctl status hail-worker@agent` shows the unit is active. The worker's own settings record carries the same package version, not the commit.

**Back by one version, including a database change.** There is no downward migration. `hail migrate` of a build older than the database refuses and tells you to run the newer build. To run the previous commit after the new one has migrated:

1. Before the new `hail migrate`, take the dump in [step 3](#backup-and-restore).
2. Stop the worker.
3. Check out the previous commit, build, and `chmod` as above.
4. Restore that dump, then run `hail migrate` of the old build. It should print `migrations: 0 applied, M already in place` when the dump already had that build's schema.
5. Start the worker. `git -C /opt/hail rev-parse HEAD` is the old commit.

If you migrated without that dump, stay on the newer build. Do not edit a migration file. Restoring the older dump is the restore case above: actions the newer database had already confirmed can be sent again.

**Gap.** `hail --version` does not name the commit. The smallest change is to print the commit on that line. Until then, `git rev-parse` is the check. A down migration is not the smallest way back: the dump taken before `hail migrate` is.

## 12. When something goes wrong

| What you see                                                                | A likely cause                                                                     | Command                                                                                                                    |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `hail: HAIL_DATABASE_URL is not set`                                        | The environment file was not read.                                                 | `sudo systemctl show hail-worker@agent -p EnvironmentFiles`                                                                |
| `the database refused the user or the password in HAIL_DATABASE_URL, 28P01` | URL and role disagree.                                                             | Rewrite `/etc/hail/database-url` from `/etc/hail/db-password`. Do not print it.                                            |
| `no database answers at the host and port in HAIL_DATABASE_URL`             | Postgres is down or the port is wrong.                                             | `sudo docker ps --filter name=hail-db`                                                                                     |
| `the database schema is not current`                                        | Migrate did not run for this build.                                                | `hail migrate`, then `reader.sql`                                                                                          |
| `configuration is NOT valid`                                                | A key is wrong or unknown.                                                         | `hail config check /etc/hail/hail.config.yaml`                                                                             |
| `its program "…" was not found here`                                        | The CLI is not on the service `PATH`.                                              | Install it under `/usr/local/bin`.                                                                                         |
| `is not set here. An agent starts with an empty home`                       | Sign-in variable missing.                                                          | Step 4, and the unit's `Environment=` lines.                                                                               |
| `credential.withheld`                                                       | No read-only clone credential.                                                     | Use the App. A classic token is refused on a private repository.                                                           |
| `the repository has no label "hail"`                                        | The label was not created.                                                         | Create it, exact spelling.                                                                                                 |
| `worker.claim.waiting` and no `agent.start`                                 | No agent worker, or a breaker, or disk.                                            | `systemctl is-active hail-worker@agent`, `hail breaker list`                                                               |
| `disk.blocked`                                                              | The work root or the free-space floor.                                             | `df -h /var/lib/hail`, then `hail gc --dry-run`                                                                            |
| Reviews in the log, nothing on GitHub                                       | `mode: shadow`, or the worker was not restarted after `mode: live`.                | `hail config check` and the `mode` line. Look for `effect.would`.                                                          |
| `octo-org/widgets: Hail writes there (posts, fixes, merges)`                | Live was turned on without the other three settings.                               | Set `fix.enabled: false`, `merge.mode: manual`, `sync.policy: never`, or `hail kill-switch on` if a merge must stop now.   |
| `is live, and only a GitHub repository can be`                              | `mode: live` on a forge that is not GitHub.                                        | Set `mode: shadow`.                                                                                                        |
| A merge happened and you did not expect it                                  | Contents write plus a file that allows merges, or the App can bypass branch rules. | `hail kill-switch on`. Remove Contents write until step 3. Check the bypass list and that the bot is not an administrator. |
| `status=203/EXEC`                                                           | The symlink or Node is missing.                                                    | Step 2, then `sudo systemctl restart hail-worker@agent`.                                                                   |
| Two Hail installs touch one repository                                      | They do not share a database, so the lease cannot see both.                        | One database per fleet, one `instance_id` per install.                                                                     |

`hail runs` lists agent runs on this host. `hail log` prints one run's log. Both read local state and the database. Prefer `journalctl -u hail-worker@agent` for the service log.

### Where the logs are, and one pull request

The service log is journald: JSON lines on the worker's stdout. Each line has `ts`, `level`, `event`, then the fields. A job's lines also have `job_id`, `kind`, `thread_key` and `attempt`. On the default forge the thread key is `octo-org/widgets#1`. `observability.logs.sinks` has no effect in this build, so there is no log file from that setting. An agent run also writes a transcript under `workspace.host_root`. `hail log` prints that file. Transcripts are kept for `cleanup.transcripts.max_age` (3 days), each up to 20MB, and 1GB together.

Follow one pull request from the event to the result:

```sh
sudo journalctl -u hail-worker@agent --no-pager -o cat
```

Look, in order, for `"event":"poll.repo.done"` with `"repo":"octo-org/widgets"` (or `"event":"webhook.accepted"` with that `repo`, `kind` and `delivery`, when ingest is what received it), then a line whose `thread_key` is `octo-org/widgets#1`, then `agent.start` and `agent.done`, then `effect.would` in shadow or the posted result in live.

```sh
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail status octo-org/widgets#1'
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail runs octo-org/widgets#1'
sudo sh -c 'set -a; . /etc/hail/hail.env; set +a; hail log octo-org/widgets#1'
```

`hail log --follow octo-org/widgets#1` keeps printing until the run ends. The first line of a real transcript matches a run log; a file that does not is not printed. The command says `no agent run for …` when there is none, and `the log is on the host …` when the file is on another machine.

**It worked** when `poll.repo.done` names the repository after you opt a pull request in, and `hail status octo-org/widgets#1` names a job, a wait or a notice.

### Report it

The repository is public: <https://github.com/skmeridian/project-hail/issues>

Do not put in an issue the name of a private repository, a person, a piece of code, an address, a key, a token, or a log you have not read. `effect.would` and a transcript can contain source. Read every line you paste. Replace names with the invented ones (`octo-org/widgets`, `alice`).

The logger removes secret-shaped text and replaces a whole value whose field name looks like a secret. It does not remove repository names, logins or thread keys. There is no command that rewrites a report. You do that by hand: copy event names, and replace every slug, login and host name before you paste. Do not paste `hail log` output. It is the agent's transcript.

```text
Hail version: (the line from `hail --version`)
Commit: (the commit you checked out)
Setup: Linux, Postgres 17 container or existing server, systemd or a terminal, shadow or live step N
What I expected:
What happened:
Log events: (names only, such as job.failed, after you have read the lines)
```

## 13. Remove Hail

On the machine:

```sh
sudo systemctl disable --now hail-worker@agent hail-ingest.service
sudo rm /etc/systemd/system/hail-worker@.service /etc/systemd/system/hail-ingest.service
sudo systemctl daemon-reload
sudo docker rm -f hail-db
sudo docker volume rm hail-pg
sudo rm -rf /var/lib/hail /etc/hail /opt/hail
sudo rm -f /usr/local/bin/hail
sudo userdel hail
```

`docker rm -f` does not delete the volume. `docker volume rm hail-pg` does. Skip the volume command if you used an existing Postgres and drop that database yourself.

On GitHub, a person does the rest. Uninstalling the App removes its installation and its webhook. Then delete the App: **Developer settings > GitHub Apps**, the app, **Advanced**. Deleting the App is what removes the webhook configuration. Delete the label `hail` only when no other bot uses that name. If one does, take the label off the pull requests you opted in and leave the label.

Comments, reviews and commits Hail already posted stay on the pull requests. Hail has no command that deletes them. A person deletes comments on GitHub when they must go.

These commands name only Hail's unit files, the container `hail-db`, the volume `hail-pg`, `/var/lib/hail`, `/etc/hail`, `/opt/hail`, the symlink `/usr/local/bin/hail` and the user `hail`. They do not stop another service. Read [Several workers](#several-workers) before you run them on a machine that runs anything else.

**It worked** when `systemctl is-active hail-worker@agent` prints `inactive` or `unknown`, `command -v hail` prints nothing, and the App is gone from the account's GitHub Apps list.

Hail does not install a package. Removing `/opt/hail` and `/usr/local/bin/hail` removes the program.

## 16. Two bots on one pull request

`hail-bot[bot]` and `other-bot[bot]` must never both write on the same pull request. Hail does not recognise that the other bot is in the middle of that pull request, and it does not refuse.

`foreign_bots` is not that refusal. It stops Hail treating the other account as a person, and `hail config check` notes a command word that is still a default while `foreign_bots` is set. The example gives Hail its own words. Both bots can still be live.

The procedure this repository does have is [Moving a repository to Hail](coexistence.md#moving-a-repository-to-hail):

1. Name the old accounts in `foreign_bots`. Give Hail its own label and command words.
2. Set `mode: shadow`. Leave the old system in charge. Compare `effect.would` with what the old system did.
3. Drain. Stop the old system from starting new work and let what it has in flight finish. That page says there is no lease between Hail and a foreign bot, so this step is the operator's.
4. Take the repository out of the old system's configuration, then set `mode: live`.
5. The way back is `mode: shadow` or `mode: off` in the file. [A stop that works at once](#a-stop-that-works-at-once-and-what-stays-on-the-pull-request) says what stays on the pull request.

**Gap.** Hail will act on a pull request the other bot is also acting on. The smallest change that already exists is step 3: only one of them live. A check inside Hail that refuses while the other bot's work is in flight does not exist.

Two installs of Hail that do not share a database cannot see each other's lease either. One database per fleet. The table in [step 12](#12-when-something-goes-wrong) names that case.

## Gaps

Each gap is marked **Gap.** next to the step it belongs to. None of those changes is in this tree.

## What this page could not confirm from Hail's source

These are outside the program. They are ordinary commands, and Hail's tests do not run them:

- `useradd`, `userdel`, `install`, `systemctl`, `journalctl`, and journald's own rotation.
- `docker run`, `docker exec`, `pg_dump`, `pg_restore`, and trust on the Postgres image's local socket.
- `openssl rand`, `python3` writing a mode `600` file, `gh api`.
- `ALTER ROLE hail PASSWORD` in the secrets table. That statement is operator SQL. It is not in this repository, and it was not run.

## Moving to another machine

1. `pg_dump` as in step 3. Copy the dump, `/etc/hail` (mode `600` files stay `600`) and `/var/lib/hail/signin`. Leave `work` and `host` behind. They are scratch.
2. Install Hail at the same commit, create the user and the empty directories, restore the database, run `hail migrate` and `reader.sql`.
3. Keep `routing.instance_id` the same. It is the lease's name in that database.
4. Start the worker. Empty `work` and `host` are marked for this database on start.

If a directory still has another installation's marker, the worker names `workspace.root` or `workspace.host_root` and says it belongs to another Hail installation (another database). Empty both directories and start again, after you are sure no other install uses them. [cleanup.md](cleanup.md) describes that case.

Sign in again if you did not copy `signin`. The unit's variables have to point at the directories you copied.

## Several workers

Use this when more than one Hail worker runs, or when the machine already runs CI or an older bot's service. Hail does not look for that service and does not change its unit, user, database, port or files. The commands on this page name only Hail's. Live mode has not been run beside another bot. Two instances have not been run against a real code host.

### Separate names

| Piece      | Hail uses                                                                                     | When the old service already has it                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Linux user | `hail`, from step 1, shell `/bin/bash` for the sign-in                                        | Leave the old user in place. Do not `userdel` it.                                                                          |
| Database   | database `hail`, role `hail`, not a superuser                                                 | On a server you already run, create database `hail` only. Do not point `HAIL_DATABASE_URL` at the old database.            |
| Container  | name `hail-db`, volume `hail-pg`, published on `127.0.0.1:5432`                               | If that port is taken, step 3 binds `127.0.0.1:54330` instead. Do not `docker rm` a container whose name is not `hail-db`. |
| Webhook    | `hail serve` listens on `127.0.0.1:8080` unless you pass `--host` and `--port`                | Pick a free port. A port that is not a number from 0 to 65535 prints `hail: --port needs a number from 0 to 65535`.        |
| Metrics    | `127.0.0.1:9464`, path `/metrics`, off until `observability.metrics.exporter` is `prometheus` | Change `observability.metrics.port` when 9464 is taken. Metrics are not served on the webhook port.                        |
| Folders    | `/etc/hail`, `/var/lib/hail`, `/opt/hail`, symlink `/usr/local/bin/hail`                      | Keep the old service's files out of these. Removal deletes these paths only.                                               |
| Units      | `hail-worker@agent`, `hail-ingest.service`                                                    | Do not `systemctl stop`, `disable` or `edit` the old unit.                                                                 |

### Limits, and what happens when memory or disk runs low

Hail's caps apply to Hail. They do not cap CI and they do not cap the old service.

| Limit                         | Default                                   | What it bounds                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Heavy jobs on this worker     | `jobs.concurrency` 2                      | This process. Agent runs, security scans, measuring a change.                                                                                                                                                                            |
| Heavy jobs of this database   | `jobs.max_heavy_jobs` 8                   | Every Hail worker that shares the database. Adding a worker does not raise it.                                                                                                                                                           |
| Short jobs on this worker     | `jobs.short_concurrency` 4                | Routing, the gate, merge, notices. The memory floor does not hold them.                                                                                                                                                                  |
| Pull requests with heavy work | `queue.max_working` 4                     | One repository, across workers. A pull request that is only waiting does not count.                                                                                                                                                      |
| Background jobs               | `queue.max_sync` 1                        | Bringing branches up to date, and reconciling, at the same time.                                                                                                                                                                         |
| Memory floor                  | `jobs.min_free_memory` 2GB                | A further heavy job, while this worker already runs one. The first still starts.                                                                                                                                                         |
| Memory ceiling                | none until you set it                     | `# MemoryMax=8G` is commented in the unit. Uncomment it with `systemctl edit hail-worker@agent`. `8G` is a starting point to edit. It has never been applied on a host. Hail then uses the smaller of that cgroup limit and the machine. |
| CPU                           | none                                      | The unit has no CPU line.                                                                                                                                                                                                                |
| Disk                          | work root 20GB, cache 5GB, free floor 2GB | Hail's directories. Another service's directories are outside `workspace.max_disk`.                                                                                                                                                      |

Two Hail workers on one host each apply the memory gate to their own running count and to one reading of free memory. Each can start one heavy job before either holds. The cap they share is `jobs.max_heavy_jobs`.

**When memory is low.** The log line is `worker.claim.hold`, once, with `reason` `low-memory`, `memory-unreadable` or `gate-error`, and `long_in_flight`. When the hold lifts, the line is `worker.claim.resume` with `was`. Short jobs are still claimed. The first heavy job is still claimed. Hail does not stop CI and does not stop the old service.

**When disk is low.** Before a claim that needs a checkout, free space is read on the work root and the host root. One answer is kept for 10 seconds. The root with less free space is the one that counts. When either root cannot be read, the answer is no. Below `workspace.min_free_disk`, over `workspace.max_disk`, or unreadable, no agent job is claimed. The log is `disk.blocked` once, with `reason` `min-free-disk`, `max-disk` or `disk-unreadable`, then `disk.recovered` when it clears. Short jobs continue. A host over `workspace.max_disk` takes agent jobs again only after a cleaning pass measures it under the limit. The job stays in the queue. It is not failed.

**What grows, and when it is cleaned.** A loop worker with the workspace capability cleans when it starts (`cleanup.on_worker_start`, default true) and every 15 minutes after that. `hail gc` is one pass on the machine you run it on. `hail gc --dry-run` changes nothing. A job removes its own checkout when it ends. [cleanup.md](cleanup.md) is the full list.

| What grows                                                                    | When it goes                                                                                                                                                                                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout, `workspace.mode` `ephemeral`                                        | When the job ends. A killed worker leaves it for the janitor.                                                                                                                                     |
| Checkout, `per-thread`                                                        | After `workspace.ttl` (24h).                                                                                                                                                                      |
| A file under the work root that the ledger does not know                      | After `cleanup.orphan_grace` (1h).                                                                                                                                                                |
| Git object cache                                                              | Capped at `workspace.cache.max_size` (5GB). Idle expiry is the janitor default of 30 days: the configuration has no idle key, and `toJanitorPolicy` keeps that default.                           |
| Transcripts under `workspace.host_root`                                       | `cleanup.transcripts`: 3 days, 20MB for one file, 1GB together.                                                                                                                                   |
| Finished database rows                                                        | The ages in [Backup and restore](#backup-and-restore), and also usage 400 days and audit 365 days. A queued job, a claimed job, a running agent run and a live resource stay, whatever their age. |
| Grok session records, and empty `sandbox-blocked.<pid>` files, in `GROK_HOME` | Not cleaned. [runners.md](runners.md) records that.                                                                                                                                               |
| The service log                                                               | Stdout. This build does not rotate a log file. journald's own rotation was not confirmed.                                                                                                         |

**Gap.** Low memory does not hold the first heavy job, and Hail does not set a limit on CI or on the old service. Holding the first heavy job would be a change to the memory gate: today it returns no hold when that worker runs no agent.

**Gap.** The janitor does not delete Grok's session records or the empty `sandbox-blocked.<pid>` files. The smallest change is a cleaning pass that deletes those files under `GROK_HOME`. Until then they grow for as long as that directory is the sign-in directory.

### Installing and removing leave the old service's unit alone

Step 2 runs `sudo corepack enable` and puts Node and git on a path the unit uses (`/usr/local/bin:/usr/bin:/bin`). If the old service starts `node` or `git` from those same directories, a newer binary there is what it starts. This page has no separate prefix for them. Install Hail's copies only where the old service does not start them, or leave the copies it starts where they are. That has not been tried beside a real second service.

`sudo systemctl daemon-reload` is in step 8 and step 13. Those commands do not name the old unit. What `daemon-reload` does to a unit this page does not name was not tried. Do not add `systemctl stop` or `systemctl edit` for that unit.

Removal in [step 13](#13-remove-hail) deletes the unit files `hail-worker@.service` and `hail-ingest.service`, the container `hail-db`, the volume `hail-pg`, `/var/lib/hail`, `/etc/hail`, `/opt/hail`, `/usr/local/bin/hail` and the user `hail`. It does not name another container, volume, user, unit or directory. When Hail uses a Postgres you already run, skip `docker volume rm` and drop database `hail` yourself. Do not drop the old database.

**It worked** at leaving the old service alone when, after the install and again after the removal, that service's own status command still prints what it printed before. This page does not name that command. Nothing in this repository has run Hail beside another service.

## Windows, macOS and WSL2

The hosts table points here. Nothing in this section has been tried as an install on a real host. A sentence about Windows or macOS itself, rather than about Hail's code, is marked **not checked against the vendor's documentation**. The WSL2 settings are Microsoft's and are linked from [WSL2 with Ubuntu](#wsl2-with-ubuntu). This page states no procedure for Windows or macOS.

### macOS

macOS has not been tried on a real host, and no CI job runs there. The memory reading uses `vm_stat`, checked against sample output only, and no service file is shipped. The agent CLIs were not tried on macOS.

### Windows, the worker, directly

**Not tried as an install.** CI job `test-windows` runs on `windows-latest` with Node 24. It runs `pnpm test`: the unit tests, real `git` and real child processes. It does not run the Postgres tests and it does not run the build. The workflow file says `windows-latest`. It does not say Windows 11. **Not checked against the vendor's documentation:** what `windows-latest` is.

What that job and the code show the worker can do:

- Spawn a child, and kill the process tree. The Windows cases use job objects and run only on that CI job (`test/runners/process/windowsJob.test.ts`). **Not tried:** any of this as a service.
- Read available physical memory. That is the Windows reading named in [deployment.md](deployment.md). The reading that was checked inside a memory-limited container is the Linux one.
- On a live repository, refuse to start when an agent's `reads_outside` is `yes` or `unknown`, unless the repository is private and `accept_agents_read_worker_files` is set for that repository and role. On Windows, another program's sign-in in the worker's home is a warning. Node cannot tell who may read a file there ([runners.md](runners.md)).

Which agents can be locked to the checkout:

| Agent                     | `reads_outside` on Windows                                                                                       | Tried on Windows                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `claude-code`, read-only  | `no` on Linux from 2.1.358 only. Elsewhere, including Windows, that is `unknown`, and `unknown` counts as `yes`. | No                                                                                                              |
| `claude-code`, write      | `yes`                                                                                                            | No                                                                                                              |
| `codex`, both profiles    | `yes`                                                                                                            | No                                                                                                              |
| Grok example, write       | `yes`. The read profile is `unknown`.                                                                            | No                                                                                                              |
| Direct runner, file tools | `no` without `tools.commands`. `unknown` when a command is allowed.                                              | File tools against a temporary directory, in unit tests. No request has been sent to a model. Not as a service. |

No agent that posts a review has been shown locked to its checkout on Windows. A live worker refuses those `yes` and `unknown` profiles on a public repository. On a private repository the accept setting lets the worker start, and the other-program sign-in check warns.

A service or a scheduled task: [hot-reload.md](hot-reload.md) says Node programs are not Windows services by themselves, and to run `hail supervise` through a wrapper of your choice or a scheduled task that starts at boot. That section is prose. **Nobody has tried it.** This repository ships no service definition and no task definition. This page does not give the wrapper's commands. The same page says that a wrapper which kills the process tree leaves the jobs claimable when their leases expire, and loses the agent work in progress. **Not tried.**

**Gap.** No Windows service and no scheduled task is shipped, and no review agent has `reads_outside: no` on Windows. The smallest change is a service definition in the repository, tried once on Windows 11 and recorded in [status.md](status.md), and a `reads_outside` try on Windows for each agent you intend to lock in. Until then, Windows in the hosts table means the CI job above.

### WSL2 with Ubuntu

**Nobody has run Hail in WSL2 yet.** The units in `deploy/systemd` assume systemd. Those files are untested on a VM and inside WSL. The settings below are Microsoft's, from [wsl-config](https://learn.microsoft.com/windows/wsl/wsl-config) and [systemd](https://learn.microsoft.com/windows/wsl/systemd). Hail does not write them.

`/etc/wsl.conf` is inside the distribution. `[boot]` `systemd=true` is WSL 2 only. `[automount]` `enabled=false` keeps the Windows drives from being mounted under `/mnt`. `[interop]` `enabled=false` and `appendWindowsPath=false` keep Linux processes from starting Windows programs. Together with a user of its own, user `hail` from step 1, that keeps agents away from the Windows user's files. After a change, from Windows, run `wsl --shutdown`.

`%UserProfile%\.wslconfig` is the VM file. Under `[wsl2]`, `memory=` defaults to half of the machine's memory, and `processors=`, `swap=` and `vmIdleTimeout=` are set there. `vmIdleTimeout` is milliseconds, default `60000`. A negative value means the VM runs until shut down. Under `[general]`, `instanceIdleTimeout` defaults to `15000` milliseconds. `-1` means a distribution is not shut down when idle. Microsoft says that systemd services do not keep an instance alive, so both are needed. The start at boot is still the scheduled task. After a change to this file, from Windows, run `wsl --shutdown` as well.

Files belong in the Linux file system, not under `/mnt/c`. The paths on this page are `/etc/hail`, `/var/lib/hail` and `/opt/hail`.

A distribution belongs to one Windows user, and systemd services alone do not keep it running or start it. Microsoft documents no official way to start it at boot. Community guides use a scheduled task of that Windows user, "Run whether user is logged on or not", trigger "At startup", which runs `wsl.exe -d <distribution> --exec sleep infinity` (or a similar command that never ends). Some people report failures. Prove it by a restart without signing in. The check, from another machine, is whether Hail is alive: where that machine can read this database, `hail status` prints `worker(s) running` when a worker is. Windows updates restart the machine, so the same check applies after one. A Linux machine or VM is the simpler choice.

**Gap.** No disk cap for the WSL VM is given here. Hail sets no VM disk limit. The floors in [Memory and disk](#memory-and-disk) apply to Hail inside the distribution. When the restart check has been done, record it in [status.md](status.md).

### Statements that need the vendor's documentation

None of these was opened while this page was written. None is a Hail command:

1. What GitHub-hosted `windows-latest` is, and whether it is Windows 11.
2. How to register a Windows service or a scheduled task, and how its stop timeout and its process-tree kill behave. [hot-reload.md](hot-reload.md) states the outcome it intends, and that section was never tried.

Windows job objects, and the warning that Node cannot tell who may read a file, are Hail's code and its tests. The security model those rely on was not re-read from the vendor while this page was written.
