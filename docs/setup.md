# Install Hail

This guide installs one Hail worker on Ubuntu 24.04, directly or in WSL2, with GitHub polling and shadow mode. Follow it in order. Hail is pre-alpha and source-available under the PolyForm Small Business License. See [status](status.md) for what has been tried. The systemd units in `deploy/systemd` have not been tried on a real host.

Examples use invented names such as `octo-org/widgets`, `alice` and `bob`. Replace them with your own values. Never put a password, token or private key on a command line. Type secrets into the named files with an editor. Keep those files out of shell history and terminal output.

## 1. What to have ready

Collect these items in one sitting. The GitHub steps need a person with permission to create and install a GitHub App. Keep a practice repository for the first live step.

| Item             | Have ready                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host             | Ubuntu 24.04 with systemd, directly or as a WSL2 distribution. In WSL, the distribution name used below is exactly `Ubuntu`.                                      |
| GitHub           | An account that owns the repositories or manages its GitHub Apps; repository names; numeric IDs and logins of trusted maintainers; one empty practice repository. |
| Agents           | The CLI programs to use and their subscription or API-key sign-in method. A person must complete browser-based sign-in as `hail-agent`.                           |
| Postgres         | Docker on this host. This guide runs the pinned Postgres 17 image locally.                                                                                        |
| GitHub settings  | The branch protection/check policy and the opt-in label name. The example uses label `hail`.                                                                      |
| App              | The App's exact permissions, event subscriptions, private key, and install selection listed in step 7.                                                            |
| Repository setup | Create the opt-in label and require pull requests and checks on the default branch.                                                                               |
| SSH              | A public key for the person who will complete agent sign-in, and a way to reach the host over SSH.                                                                |
| Capacity         | Free disk for Hail's workspace and cache. If the machine has 10 GB of memory or less, set `jobs.concurrency: 1`.                                                  |

Hail refuses to start in WSL while it can reach Windows drives or programs. In WSL2, write this to `/etc/wsl.conf` inside Ubuntu (all settings are described in [Microsoft's documentation](https://learn.microsoft.com/windows/wsl/wsl-config)):

```ini
[boot]
systemd=true

[automount]
enabled=false

[interop]
enabled=false
appendWindowsPath=false
```

Then run `wsl --terminate Ubuntu` in Windows and open Ubuntu again. Ubuntu stops when nothing keeps it running and does not start before a person signs in to Windows; how to keep it running is up to the machine.

## 2. Machine

Hail needs Git 2.38 or newer, Node.js 22.14 or newer with Corepack at `/usr/bin/node`, Docker for the database, and the Postgres 17 client programs for the backup. Ubuntu 24.04 has an older Node.js and an older Postgres client, so these two come from their makers' package sources.

```sh
sudo apt-get update
sudo apt-get upgrade -y
sudo apt-get install -y ca-certificates curl gnupg git sudo openssh-server openssl docker.io postgresql-common
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y nodejs postgresql-client-17
sudo systemctl enable --now docker
```

Install the agent CLIs that you chose with their makers' instructions, for all users of the machine: `/usr/local/bin` or `/usr/bin` must hold the program, and not somebody's home directory. Hail does not install them.

```sh
uname -a
systemctl --version
git --version
node --version
corepack --version
docker --version
pg_dump --version
cat /proc/sys/fs/protected_hardlinks
```

**It worked when** this is Ubuntu with systemd, Git reports 2.38 or newer, Node reports 22.14 or newer, `pg_dump` reports 17, and the last line is `1`. If `uname` reports WSL, also check that Windows mounts and interop are disabled as above.

## 3. Users and folders

Use `hail` for the worker and `hail-agent` for every agent and command that runs pull request code. They share `hailwork`. The agent account has no password login; a person signs in with an SSH key to complete vendor sign-in. Do not put the GitHub App key or operator files in either workspace folder.

```sh
sudo groupadd --system hailwork
sudo useradd --system --user-group --create-home --home-dir /home/hail --shell /bin/bash hail
sudo useradd --system --create-home --home-dir /home/hail-agent --gid hailwork --shell /bin/bash hail-agent
sudo usermod -aG hailwork hail
sudo chmod 0700 /home/hail /home/hail-agent
sudo install -d -o root -g hail -m 0750 /etc/hail
sudo install -d -o hail -g hail -m 0755 /var/lib/hail
sudo install -d -o hail -g hailwork -m 2750 /var/lib/hail/work
sudo install -d -o hail -g hail -m 0700 /var/lib/hail/host
sudo install -d -o root -g root -m 0755 /var/lib/hail-signin
sudo install -d -o hail-agent -g hailwork -m 0700 /var/lib/hail-signin/claude /var/lib/hail-signin/codex
```

The agent account can walk through the work folder and not write in it: Hail opens only the folders that a job needs.

Set up public-key-only SSH access to `hail-agent`. Put the person's public key in a file on the host, then install it and set the SSH rule:

```sh
sudo install -d -m 0755 -o root -g root /etc/ssh/authorized_keys
sudo install -m 0644 -o root -g root /path/to/key.pub /etc/ssh/authorized_keys/hail-agent
sudoedit /etc/ssh/sshd_config.d/hail-agent.conf
```

The file with the key is outside the agent's home, so an agent cannot add a key of its own. Write this into the opened file:

```text
Match User hail-agent
  AuthorizedKeysFile /etc/ssh/authorized_keys/hail-agent
  AuthenticationMethods publickey
  PasswordAuthentication no
```

```sh
sudo install -d -m 0755 /run/sshd
sudo sshd -t
sudo systemctl restart ssh
```

The account uses `/bin/bash` for this human sign-in; the worker does not open a login shell for jobs.

**It worked when** `id hail`, `id hail-agent`, and `getent group hailwork` show both accounts in `hailwork`, `sudo -u hail test -w /var/lib/hail/work -a -w /var/lib/hail/host` exits 0, and `sudo -u hail-agent test -w /var/lib/hail/work` exits 1.

## 4. Postgres

The passwords are made on the machine and written straight into files that only root can read. Nothing prints them.

```sh
sudo sh -c 'umask 077; openssl rand -hex 32 > /etc/hail/db-password; printf "POSTGRES_PASSWORD=%s\nPOSTGRES_DB=postgres\n" "$(openssl rand -hex 32)" > /etc/hail/postgres.env'
```

```sh
sudo docker run -d --name hail-db --restart unless-stopped -p 127.0.0.1:5432:5432 -v hail-pg:/var/lib/postgresql/data --env-file /etc/hail/postgres.env postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57
until sudo docker exec hail-db pg_isready -h 127.0.0.1 -U postgres -d postgres; do sleep 1; done
sudo sh -c 'printf "CREATE ROLE hail LOGIN PASSWORD \047%s\047;\nCREATE DATABASE hail OWNER hail;\n" "$(cat /etc/hail/db-password)" | docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d postgres'
```

**It worked when** `sudo docker exec hail-db psql -U postgres -d hail -c '\conninfo'` names database `hail`, and `sudo docker ps --filter name=hail-db` says `Up`.

## 5. Build Hail

The built tree must stay at `/opt/hail`; the systemd unit runs that build.

```sh
sudo git clone https://github.com/skmeridian/project-hail.git /opt/hail
sudo corepack enable
sudo sh -c 'cd /opt/hail && corepack pnpm install --frozen-lockfile && corepack pnpm build'
sudo chmod 755 /opt/hail/dist/cli/main.js
sudo ln -sfn /opt/hail/dist/cli/main.js /usr/local/bin/hail
hail --version
```

A command of `hail` needs the settings of the service and has to run as its user. This helper does both, so that no password is on a command line:

```sh
sudo install -m 0755 /dev/stdin /usr/local/sbin/hail-admin <<'EOF'
#!/bin/sh
exec systemd-run --pipe --wait --quiet --collect --uid=hail \
  --property=EnvironmentFile=/etc/hail/hail.env -- /usr/local/bin/hail "$@"
EOF
```

**It worked when** `hail --version` prints the package version and commit identifier. The version command does not need the database.

## 6. Sign in the agents

Install the agent CLIs that you will use for all users of the machine. With npm, for the two that the configuration below names:

```sh
sudo npm install -g @anthropic-ai/claude-code @openai/codex
```

Sign in over SSH as `hail-agent`. Hail's SSH account is only for the person doing vendor authentication. Agent processes run as `hail-agent` and cannot read the App key under `/etc/hail`.

```sh
ssh hail-agent@HOST
```

Set the matching directory and run only the sign-in command for the selected CLI. Do not run commands for CLIs you will not configure. The commands below are for the bundled Claude and Codex adapters; use [runners](runners.md) before configuring another adapter.

```sh
export CLAUDE_CONFIG_DIR=/var/lib/hail-signin/claude
export CODEX_HOME=/var/lib/hail-signin/codex
claude auth login
codex login
exit
```

The command names and environment variables for bundled adapters are in [runners.md](runners.md#bundled-adapters). If the CLI or sign-in method is not specified there, see the vendor's documentation. For API-key authentication, type the key into `/etc/hail/hail.env` later; do not put it in a command or a sign-in file. Replace `HOST` with the host's address. Run only the sign-in command for the CLI you selected.

**It worked when** the CLI's sign-in flow reports success and the files remain under `/var/lib/hail-signin` owned by `hail-agent`.

## 7. GitHub App

Create an App on the account that owns the repositories. Leave webhook activation off; this install uses polling. Install it only on the practice and intended repositories. Create label `hail` on each repository. Protect the default branch with a pull request requirement and required checks. Do not make the App an administrator or add it to a ruleset bypass list.

Give the App these repository permissions; every other permission is **No access**:

| Permission      | Shadow install                 |
| --------------- | ------------------------------ |
| Metadata        | Read-only (GitHub requires it) |
| Contents        | Read-only                      |
| Pull requests   | Read-only                      |
| Issues          | Read-only                      |
| Checks          | Read-only                      |
| Commit statuses | Read-only                      |
| Actions         | Read-only                      |

Subscribe to these events: `issue_comment`, `issues`, `pull_request`, `pull_request_review`, `push`, `check_suite`, `workflow_run`. Hail polling is the path used here; webhook delivery is not configured.

Download the private key and save it in a protected editor buffer. Prepare the destination, edit it, then set the ownership and mode. Create the environment file from this checkout's template:

```sh
sudo install -o hail -g hail -m 0600 /dev/null /etc/hail/app-key.pem
sudoedit /etc/hail/app-key.pem
sudo install -o root -g root -m 0600 /opt/hail/deploy/systemd/hail.env.example /etc/hail/hail.env
sudo sh -c 'sed -i "s#^HAIL_DATABASE_URL=.*#HAIL_DATABASE_URL=postgres://hail:$(cat /etc/hail/db-password)@127.0.0.1:5432/hail#" /etc/hail/hail.env'
sudoedit /etc/hail/hail.env
```

The second command fills in the address of the database. In the editor keep `HAIL_CONFIG_FILE=/etc/hail/hail.config.yaml` and add the lines for the agents that you signed in: `CLAUDE_CONFIG_DIR=/var/lib/hail-signin/claude` and `CODEX_HOME=/var/lib/hail-signin/codex`. Type any API key there with the needed variable name. Never display either file.

**It worked when** the App installation shows only the selected repositories and its permissions match the table, and `sudo stat -c '%a %U:%G' /etc/hail/app-key.pem /etc/hail/hail.env` reports `600 hail:hail` and `600 root:root`. Exact operation-to-permission mapping and event intake details are in [GitHub](forges/github.md).

## 8. Configuration

Save this configuration as `/etc/hail/hail.config.yaml`, then replace every `CHANGE` value. It is a complete shadow configuration for one GitHub repository.

```sh
sudo install -o root -g hail -m 0640 /dev/null /etc/hail/hail.config.yaml
sudoedit /etc/hail/hail.config.yaml
```

Enter the following, changing the marked values:

```yaml
# Permanent install. Starts in shadow and merges nothing.
# Change every line marked CHANGE. Invented values only.

version: 1

routing:
  instance_id: hail-main # CHANGE: keep this name for this database.

secrets:
  app_key: file:/etc/hail/app-key.pem

forges:
  main:
    kind: github
    bot_id: "4000" # CHANGE: GitHub App bot account ID.
    auth:
      type: app
      app_id: 4242 # CHANGE: GitHub App ID.
      private_key: ${secret:app_key}
    webhook: { enabled: false }
    polling: { enabled: true, interval: 2m }

workspace:
  root: /var/lib/hail/work
  host_root: /var/lib/hail/host
  run_as:
    user: hail-agent
    via: sudo

agents:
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

budgets:
  limits:
    - { scope: thread, window: per_pr, unit: agent_runs, limit: 6 }
    - { scope: global, window: per_day, unit: agent_runs, limit: 40 }

jobs:
  concurrency: 1 # CHANGE to 2 only when this host has more than 10 GB of memory.

defaults:
  trust:
    maintainers:
      - { id: "1001", login: alice } # CHANGE: add each trusted person's numeric ID and login.
  roles:
    review: { agents: [checker] }
    fix: { agents: [writer], min_enforcement: sandboxed }
  review:
    distinct_from_fixer: prefer
  fix:
    enabled: false
  merge:
    mode: manual
    strategy: squash
  sync:
    policy: never
  consent:
    mode: label
    label: hail
  checks:
    setup:
      - { name: install, run: [npm, ci] } # CHANGE: install command for this repository.
    commands:
      - { name: test, run: [npm, test] } # CHANGE: test command for this repository.
    required:
      - { name: test, source: "app:9001:workflow:.github/workflows/ci.yml" } # CHANGE: required check source.

repos:
  octo-org/widgets: { forge: main, mode: shadow } # CHANGE: owner/name.
```

```sh
sudo chown root:hail /etc/hail/hail.config.yaml
sudo chmod 0640 /etc/hail/hail.config.yaml
```

The App key is named only by a `file:` secret reference; agents run as `hail-agent`, which cannot read `/etc/hail/app-key.pem`. No secret goes in YAML.

**It worked when** the YAML names one repository, the configured GitHub App, the `hail-agent` run_as user, and shadow mode. Full key meanings are in [configuration](configuration.md).

## 9. Sudo rule and systemd drop-in

Install only this sudo rule. The paths are for this build; keep `/opt/hail` and `/usr/bin/node` as shown.

```sh
sudo install -m 0440 /dev/stdin /etc/sudoers.d/hail-agent <<'EOF'
hail ALL=(hail-agent) NOPASSWD: /usr/bin/node /opt/hail/dist/runners/process/runAsLauncher.js
EOF
sudo visudo -cf /etc/sudoers.d/hail-agent
sudo install -d -o root -g root -m 0755 /etc/systemd/system/hail-worker@agent.service.d
sudo install -m 0644 /opt/hail/deploy/systemd/hail-worker-run-as.conf /etc/systemd/system/hail-worker@agent.service.d/run-as.conf
```

Edit `run-as.conf` so that its `ReadWritePaths` line is `ReadWritePaths=/home/hail-agent /var/lib/hail /var/lib/hail-signin`. The service does not start when a folder named there is missing. Keep `InaccessiblePaths=-/run/user`. Apply this drop-in only to `hail-worker@agent`, never to a short worker. Its other hardening exceptions are required for the launcher; see [runners: running as another user](runners.md#running-as-another-user).

**It worked when** `sudo visudo -cf /etc/sudoers.d/hail-agent` reports the file parsed OK.

## 10. Checks

Migrate the database and run the full installation check:

```sh
sudo hail-admin migrate
sudo hail-admin doctor
```

`hail doctor` checks the database, config, repository access, agent programs and sign-ins, workspace, disk, worker state and backups. `hail doctor --quick` checks config, database, worker, backup when configured, disk, memory, workspace usability, and agent and write settings. It skips forge access, CLI version and sign-in probes, event checks, file-secret checks, janitor, and notice checks. A start check can report missing `workspace.run_as`, directories, sudo permission, a readable protected file, `protected_hardlinks`, database authentication, or WSL Windows access. Fix every problem before starting the worker. In shadow mode some run_as isolation problems are warnings; do not treat those as a successful safe setup.

**It worked when** migration exits 0 and the only problem line of `hail doctor` is `worker`, because no worker has started yet. Warnings about events, the janitor and the backup go away after steps 11 and 12.

## 11. Services

Install the worker template from this build and start the agent-capability worker.

```sh
sudo install -m 0644 /opt/hail/deploy/systemd/hail-worker@.service /etc/systemd/system/hail-worker@.service
sudo systemctl daemon-reload
sudo systemctl enable --now hail-worker@agent
sudo systemctl status hail-worker@agent --no-pager
```

**It worked when** systemd reports `active (running)` and `sudo journalctl -u hail-worker@agent -n 30 --no-pager` shows a worker start without a configuration or isolation refusal. After three minutes `sudo hail-admin doctor` has no problem lines.

## 12. Backup and watcher

Install the backup script and units. Its dump contains database state, but not the App key, environment file, configuration, or agent sign-ins. Keep those separately in protected storage.

### Not there yet

- A second encrypted copy of the backup elsewhere is not built.
- A down notice delivered from outside the machine is not built.

```sh
sudo install -d -o hail -g hail -m 0700 /var/backups/hail /usr/local/lib/hail
sudo install -m 0755 /opt/hail/deploy/systemd/backup.mjs /usr/local/lib/hail/backup.mjs
sudo install -m 0644 /opt/hail/deploy/systemd/hail-backup.service /etc/systemd/system/hail-backup.service
sudo install -m 0644 /opt/hail/deploy/systemd/hail-backup.timer /etc/systemd/system/hail-backup.timer
sudoedit /etc/hail/hail.env
```

Add `HAIL_BACKUP_DIR=/var/backups/hail` to `hail.env`. Run it once by hand before enabling the watcher:

```sh
sudo systemctl start hail-backup.service
sudo ls -l /var/backups/hail
sudo sh -c 'pg_restore --list "$(ls -1t /var/backups/hail/*.dump | head -n 1)" > /dev/null' && echo readable
```

The backup keeps 14 completed dumps by default. Then install the watcher and alert command file. The command file is a root-owned JSON array of arguments, not a shell command; select an alerting command available on this host and create the file mode `0644`. The command gets the message on its standard input. It runs as `hail` in a locked-down service, so it cannot write files of its own: let it send the message.

```sh
sudo install -m 0755 /opt/hail/deploy/systemd/watch.mjs /usr/local/lib/hail/watch.mjs
sudo install -m 0644 /opt/hail/deploy/systemd/hail-watch.service /etc/systemd/system/hail-watch.service
sudo install -m 0644 /opt/hail/deploy/systemd/hail-watch.timer /etc/systemd/system/hail-watch.timer
sudo install -m 0644 /opt/hail/deploy/systemd/hail-watch-test.service /etc/systemd/system/hail-watch-test.service
sudoedit /etc/hail/hail.env
```

Add `HAIL_ALERT_COMMAND=/etc/hail/alert-command.json` and create that file as a root-owned JSON string array, for example the executable and arguments of your local alert command. Run the test unit before enabling the timer.

```sh
sudo systemctl daemon-reload
sudo systemctl start hail-watch-test.service
sudo systemctl enable --now hail-backup.timer hail-watch.timer
sudo systemctl list-timers hail-backup.timer hail-watch.timer
```

The optional sign-of-life command is configured separately as `HAIL_SIGN_OF_LIFE_COMMAND`, another root-owned JSON argument array. `hail-watch` runs `hail doctor --quick --json` every five minutes and reports confirmed problems by check id.

**It worked when** a `.dump` file is non-empty, the second command prints `readable`, the test unit runs, and both timers appear in `list-timers`.

Test a restore in an empty database of the same Postgres major version. Create the empty database, copy a finished dump into the container, and restore it:

```sh
sudo docker exec hail-db psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE hail_restore OWNER hail;'
dump=$(sudo sh -c 'ls -1t /var/backups/hail/*.dump | head -n 1')
sudo docker cp "$dump" hail-db:/tmp/hail-restore.dump
sudo docker exec hail-db pg_restore -U postgres -d hail_restore --exit-on-error /tmp/hail-restore.dump
sudo docker exec hail-db rm -f /tmp/hail-restore.dump
```

Do not point a worker at the restored database: it would do again what it has no record of.

Create the count query file:

```sh
sudo install -o root -g root -m 0644 /dev/null /etc/hail/restore-counts.sql
sudoedit /etc/hail/restore-counts.sql
```

Enter the query below, then compare the outputs from the source and restored databases and compare the last `schema_migration.name`:

```sql
SELECT format('SELECT %L AS table_name, count(*) AS rows FROM %I.%I;', tablename, schemaname, tablename)
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename
\gexec
SELECT name FROM schema_migration ORDER BY name;
```

```sh
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail -f - < /etc/hail/restore-counts.sql
sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail_restore -f - < /etc/hail/restore-counts.sql
sudo docker exec hail-db psql -U postgres -d postgres -c 'DROP DATABASE hail_restore;'
```

The restore is good when both databases report the same table counts and last migration, apart from rows that Hail wrote after the dump. Backup scripts and restore notes are in [deployment](deployment.md).

## 13. First pull request in shadow

In GitHub, add the `hail` opt-in label to one practice pull request by a trusted maintainer. Follow the worker log and Hail's status:

```sh
sudo journalctl -u hail-worker@agent -f
sudo hail-admin status 'octo-org/widgets#1'
```

**It worked when** the worker observes the opted-in pull request and `hail status` shows its job, wait or notice. In shadow mode, proposed effects are recorded as `effect.would`; Hail does not post, push or merge.

## 14. Going live one step at a time

Live mode has only been exercised by a worker for some writes; real-host merging has not been tried. Start with the empty practice repository. Before each step, make only the listed permission change in GitHub and the matching configuration change. Review `hail doctor` and worker logs after every change. The permissions for configured write operations are `Pull requests: write` for pull request operations, `Issues: write` for comments and labels where used, `Contents: write` for branch pushes and merges, and `Checks: write` only when `checks.publish.enabled` is on. `Actions: write` is optional and only needed to rerun failed jobs.

1. Allow the needed write permissions for comments/labels, and set that practice repository to `live`. Confirm only the expected posts occur.
2. Enable and configure the fix role and the required Contents write permission. Confirm the test and diff policy on the practice pull request.
3. Enable branch updates only if configured, with the corresponding GitHub permission.
4. Enable merging only after reviewing all gate, branch-protection and queue requirements. Real-host merging is untested.
5. Repeat on one real repository at a time after practice succeeds.

Use `mode: shadow` to stop writes at the next check, or `mode: off` to stop serving a repository. Use the operation mapping in [GitHub](forges/github.md); do not grant permissions not required by the configured operation.

## 15. Daily use

Run `hail doctor` after changes and inspect the service and timer states. Review `hail status` for an individual pull request and `hail breaker list` when an agent is paused. Use `hail tick` only for installations intentionally scheduled instead of running a worker continuously.

**It worked when** `hail doctor` has no problem lines and both worker and timers are active.

## 16. Update

Stopping waits for the running job, which can take as long as a run of an agent. Start the worker again only when the doctor has no problem line other than `worker`, which is stopped at that moment.

```sh
sudo systemctl start hail-backup.service
sudo systemctl stop hail-worker@agent
sudo git -C /opt/hail pull --ff-only
sudo sh -c 'cd /opt/hail && corepack pnpm install --frozen-lockfile && corepack pnpm build && chmod 755 dist/cli/main.js'
sudo hail-admin migrate
sudo hail-admin doctor
sudo systemctl start hail-worker@agent
```

**It worked when** `hail --version` names the new commit, the worker is active and `sudo hail-admin doctor` has no problem lines after three minutes. See [deployment upgrades](deployment.md#upgrades) for multi-worker and rolling updates.

## 17. Trouble

| Symptom                                | Check                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Worker refuses workspace setup         | Read the named `workspace.*` problem. Confirm root ownership, group membership, sudo rule and the run_as drop-in paths. |
| No repository activity                 | Confirm the App installation, repository slug, polling logs and label consent.                                          |
| `hail doctor` reports an agent problem | Check the CLI is on the service PATH and the sign-in directory belongs to `hail-agent`. Sign in again over SSH.         |
| Backup check is missing                | Start `hail-backup.service` once and verify the dump with `pg_restore --list`.                                          |
| Worker not active                      | Read `sudo journalctl -u hail-worker@agent --no-pager`.                                                                 |

**It worked when** the failing check is resolved and a new `hail doctor` run has no problem line for it.

## 18. Removal

Stop timers and workers, then remove only the Hail units, files, database and users. First preserve a dump if needed.

```sh
sudo systemctl disable --now hail-worker@agent hail-backup.timer hail-watch.timer
sudo rm -f /etc/systemd/system/hail-worker@.service /etc/systemd/system/hail-backup.service /etc/systemd/system/hail-backup.timer /etc/systemd/system/hail-watch.service /etc/systemd/system/hail-watch.timer /etc/systemd/system/hail-watch-test.service
sudo rm -rf /etc/systemd/system/hail-worker@agent.service.d
sudo systemctl daemon-reload
```

Remove the App installation and App in GitHub, then remove local Hail data only after deciding whether to keep database backups:

```sh
sudo docker rm -f hail-db
sudo docker volume rm hail-pg
sudo rm -rf /var/lib/hail /var/lib/hail-signin /home/hail /home/hail-agent /etc/hail /opt/hail /usr/local/lib/hail
sudo rm -f /usr/local/bin/hail /usr/local/sbin/hail-admin /etc/sudoers.d/hail-agent
sudo rm -f /etc/ssh/sshd_config.d/hail-agent.conf /etc/ssh/authorized_keys/hail-agent
sudo userdel hail-agent
sudo userdel hail
sudo groupdel hailwork
```

**It worked when** the Hail services and timers are inactive, `hail` is no longer on `PATH`, and the App installation is removed. The dumps in `/var/backups/hail` stay until you delete them. Comments and commits already made on GitHub remain there.

## Further setup notes

See [setup-more.md](setup-more.md) for Windows and macOS, WSL details, several workers, two bots, moving machines, and other deployment variants. See [configuration](configuration.md), [deployment](deployment.md), and [threat model](threat-model.md) for their maintained reference material.
