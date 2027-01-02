# Install Hail

This guide installs one Hail worker on Ubuntu 24.04, directly or in WSL2, with GitHub polling and shadow mode. Follow it in order. Hail is pre-alpha and source-available under the PolyForm Small Business License. See [status](status.md) for what has been tried. Steps 2 to 12 and the removal were followed in an empty Ubuntu 24.04 container with systemd, with an invented App and no agent signed in. Not tried yet: this guide on a real machine, with a real App, with signed-in agents, or in WSL2.

Examples use invented names such as `octo-org/widgets`, `alice` and `bob`. Replace them with your own values. Never put a password, token or private key on a command line. Type secrets into the named files with an editor. Keep those files out of shell history and terminal output.

## 1. What to have ready

Collect these items in one sitting. The GitHub steps need a person with permission to create and install a GitHub App. Keep a practice repository for the first live step.

| Item             | Have ready                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host             | Ubuntu 24.04 with systemd, directly or as a WSL2 distribution. For WSL2 on Windows see below this table.                                                |
| GitHub           | An account that owns the repositories or manages its GitHub Apps; repository names; logins of trusted maintainers; one practice repository (see below). |
| Agents           | The CLI programs to use and their subscription or API-key sign-in method. A person must complete browser-based sign-in as `hail-agent`.                 |
| Postgres         | Docker on this host. This guide runs the pinned Postgres 17 image locally.                                                                              |
| GitHub settings  | The branch protection/check policy and the opt-in label name. The example uses label `hail`.                                                            |
| App              | The App's exact permissions, event subscriptions, private key, and install selection listed in step 7.                                                  |
| Repository setup | Create the opt-in label and require pull requests and checks on the default branch.                                                                     |
| SSH              | Only when the sign-in is done from another machine: a public key for that person, and a way to reach the host over SSH.                                 |
| GitHub commands  | `gh`, the [GitHub command line](https://cli.github.com), signed in on any computer. Step 8 asks it for a few numbers.                                   |
| Capacity         | Free disk for Hail's workspace and cache. If the machine has 10 GB of memory or less, set `jobs.concurrency: 1`.                                        |

The **practice repository** is where Hail works first. It needs a small project whose tests run with one command, a CI workflow that runs them on pull requests, and one open pull request of a trusted maintainer with a small change. Nothing in it may matter to anybody.

### WSL2 on Windows

Skip this on a machine that runs Ubuntu itself. This part has not been tried yet.

First, in Windows, write the file `.wslconfig` in your user folder (`notepad $env:USERPROFILE\.wslconfig`; it must not end in `.txt`). It applies to every WSL distribution of that user:

```ini
[general]
# Without this Ubuntu ends 15 seconds after its last window is closed, and Hail with it.
instanceIdleTimeout=-1

[wsl2]
# CHANGE: what Linux may take. Without these lines it gets half of the memory and a disk of up to 1 TB.
memory=10GB
defaultVhdSize=107374182400
```

The disk limit is in bytes, here 100 GB, and counts only for a distribution that is installed afterwards. Then, in PowerShell as administrator:

```powershell
wsl --update
wsl --shutdown
wsl --install -d Ubuntu-24.04
```

On a computer that never had WSL the first two may say that it is not installed; that is fine. Restart Windows when it asks for it, open Ubuntu, and choose a user name and a password there. Only then look at the result in PowerShell:

```powershell
wsl -l -v
```

It shows the name of the distribution, and `2` has to stand behind it. **Where this guide says `Ubuntu` in a `wsl` command, use the name that it shows.** `wsl --shutdown` stops every distribution, so end other work there first.

At 10 GB or less `jobs.concurrency` in step 8 stays at 1. A change of the file counts after `wsl --shutdown`. When WSL stops, Hail stops with it.

Hail refuses to start in WSL while it can reach Windows drives or programs. Write this to `/etc/wsl.conf` inside Ubuntu, with `sudo nano /etc/wsl.conf` (all settings are described in [Microsoft's documentation](https://learn.microsoft.com/windows/wsl/wsl-config)):

```ini
[boot]
systemd=true

[automount]
enabled=false

[interop]
enabled=false
appendWindowsPath=false
```

Then run `wsl --terminate Ubuntu` in Windows, with the name that `wsl -l -v` shows, and open Ubuntu again. From then on Windows drives such as `/mnt/c` are gone there; copy and paste still works. Ubuntu does not start before a person signs in to Windows and something opens it, for example a task in the Task Scheduler that runs `wsl -d Ubuntu -- true` at sign-in.

## 2. Machine

Hail needs Git 2.38 or newer, Node.js 22.14 or newer with Corepack at `/usr/bin/node`, Docker for the database, and the Postgres 17 client programs for the backup. Ubuntu 24.04 has an older Node.js and an older Postgres client, so these two come from their makers' package sources.

```sh
sudo apt-get update
sudo apt-get upgrade -y
sudo apt-get install -y ca-certificates curl gnupg git sudo bubblewrap openssl docker.io postgresql-common
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y nodejs postgresql-client-17
sudo systemctl enable --now docker
```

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

**In WSL, or when you always work on the machine itself, skip the rest of this step** and use `sudo -iu hail-agent` in step 6. Otherwise set up public-key-only SSH access to `hail-agent`. Put the person's public key in a file on the host, then install it and set the SSH rule:

```sh
sudo apt-get install -y openssh-server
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

A command of `hail` needs the settings of the service and has to run as its user. This helper does both, so that no password is on a command line. From here on every command of Hail runs through it, as `sudo hail-admin ...`; a plain `hail` finds neither the database nor the settings:

```sh
sudo install -m 0755 /dev/stdin /usr/local/sbin/hail-admin <<'EOF'
#!/bin/sh
exec systemd-run --pipe --wait --quiet --collect --uid=hail \
  --property=EnvironmentFile=/etc/hail/hail.env -- /usr/local/bin/hail "$@"
EOF
```

**It worked when** `hail --version` prints the package version and commit identifier. The version command does not need the database.

## 6. Sign in the agents

Install the agent CLIs that you will use for all users of the machine: `/usr/local/bin` or `/usr/bin` must hold the program, and not somebody's home directory. Hail does not install them. With npm, for the two that the configuration below names, in the versions that Hail was tried with:

```sh
sudo npm install -g @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0
```

This runs code of these packages as root, so name a version that you chose, also for a later update. Hail pauses an agent whose program is too old for it; `sudo hail-admin breaker list` shows that.

Open a shell as `hail-agent`: `sudo -iu hail-agent` on the machine itself and in WSL, or `ssh hail-agent@HOST` from another machine, where `HOST` is the address of this one. The sign-in belongs to this account. It cannot read the App key under `/etc/hail`.

No browser is needed on this machine. Each command below shows a link. Open it in a browser anywhere, sign in there, and type the code that is asked for: Claude's into the terminal, the one that Codex shows into the browser. Run only the lines of the agents that you use. For another agent see [runners](runners.md#bundled-adapters) and its maker's documentation.

```sh
export CLAUDE_CONFIG_DIR=/var/lib/hail-signin/claude
export CODEX_HOME=/var/lib/hail-signin/codex
claude auth login
codex login --device-auth
```

Then, in the same shell, ask each one whether it is signed in:

```sh
claude auth status
codex login status
exit
```

Codex runs what it is asked to run inside a sandbox, and the fixer of the configuration below needs one. Check that it starts, as `hail-agent`; this asks no model:

```sh
sudo -iu hail-agent codex sandbox -- sh -c 'echo the sandbox works'
```

When that fails on Ubuntu 24.04, its protection called AppArmor does not let `bubblewrap` make a sandbox yet. [Codex's documentation](https://developers.openai.com/codex/concepts/sandboxing) gives these commands for it; then try again:

```sh
sudo apt-get install -y apparmor-profiles apparmor-utils
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

When the sandbox still does not start, stop here and [ask for help](https://github.com/skmeridian/project-hail/discussions). Do not lower `min_enforcement` in step 8 to get around it. In WSL these commands may change nothing, because AppArmor may not run there.

With an API key instead of a subscription, skip the sign-in and type the key into `/etc/hail/hail.env` in step 7. Do not put it in a command.

**It worked when** each status command says that it is signed in, with the account you expect, and the last check prints `the sandbox works`. `hail doctor` checks that the programs are there; it does not check the sign-in, so do not skip these two commands.

## 7. GitHub App

Create an App on the account that owns the repositories:

1. On GitHub choose your picture, then **Settings**; for an organisation **Your organizations**, and **Settings** beside it. Then **Developer settings**, **GitHub Apps**, **New GitHub App**.
2. Give it a name of its own. As the homepage any address will do, such as that of your repository.
3. Under Webhook take the mark out of **Active**; this install uses polling.
4. Set the permissions of the table below.
5. Choose **Only on this account**, then **Create GitHub App**. The next page shows the **App ID**, which step 8 needs, and makes the private key.
6. Choose **Install App** at the side, **Install** beside the account, then **Only select repositories**: the practice repository first.

Create label `hail` on each repository. Protect the default branch with a pull request requirement and required checks. Do not make the App an administrator or add it to a ruleset bypass list.

Hail does not sign its commits. Let a rule "Require signed commits" cover the default branch only, never all branches: GitHub would refuse what Hail pushes. With it on the default branch, set `merge.strategy: squash`, because GitHub signs that commit itself. `sudo hail-admin config check --online` finds such a rule after step 9.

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

Subscribe to no events: this install asks GitHub every two minutes and receives nothing. The events for webhooks are in [GitHub](forges/github.md#webhooks).

Generate a private key on the App's page. GitHub downloads a file. The second command below opens an editor: paste the whole text of that file, save, and then delete the download. The last two make the settings file of the service, with the address of the database in it:

```sh
sudo install -o hail -g hail -m 0600 /dev/null /etc/hail/app-key.pem
sudoedit /etc/hail/app-key.pem
sudo sh -c 'umask 077; { grep -v "^HAIL_DATABASE_URL=" /opt/hail/deploy/systemd/hail.env.example; printf "HAIL_DATABASE_URL=postgres://hail:%s@127.0.0.1:5432/hail\n" "$(cat /etc/hail/db-password)"; } > /etc/hail/hail.env'
sudoedit /etc/hail/hail.env
```

In the last editor keep `HAIL_CONFIG_FILE=/etc/hail/hail.config.yaml` and add the lines for the agents that you signed in: `CLAUDE_CONFIG_DIR=/var/lib/hail-signin/claude` and `CODEX_HOME=/var/lib/hail-signin/codex`. Type any API key there with the needed variable name. Never display either file.

**It worked when** the App installation shows only the selected repositories and its permissions match the table, and `sudo stat -c '%a %U:%G' /etc/hail/app-key.pem /etc/hail/hail.env` reports `600 hail:hail` and `600 root:root`. Exact operation-to-permission mapping and event intake details are in [GitHub](forges/github.md).

## 8. Configuration

Save the configuration below as `/etc/hail/hail.config.yaml`, then replace every `CHANGE` value. It is a complete shadow configuration for one GitHub repository. Begin with the practice repository.

Hail knows accounts by number. These commands print the numbers; run them where the [GitHub command line](https://cli.github.com) is installed and signed in, which need not be this machine. For the first two a browser does too: open `https://api.github.com/users/LOGIN`, or `https://api.github.com/users/APP-NAME[bot]`, and read `id`.

```sh
gh api users/LOGIN --jq .id
gh api 'users/APP-NAME[bot]' --jq .id
gh api repos/OWNER/REPO/commits/COMMIT/check-runs --jq '.check_runs[] | {name, app: .app.id}'
```

- **A maintainer's `id`** is what the first one prints for that person's login.
- **`bot_id`** is what the second one prints. `APP-NAME` is the App's name in small letters with `-` for each space. It is not the App ID, and never your own number: Hail would take you for itself.
- **`app_id`** is the App ID on the App's page.
- **`required`** needs the name and the app of the check, from the third one. `COMMIT` is a commit on which the check has run. For GitHub Actions the source is `app:<that number>:workflow:<path of the workflow file>`.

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

**It worked when** `sudo hail-admin config check` says `configuration is valid`. Full key meanings are in [configuration](configuration.md).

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

Add the folder with the sign-ins to the ones that the service may write to:

```sh
sudo sed -i 's#^ReadWritePaths=.*#ReadWritePaths=/home/hail-agent /var/lib/hail /var/lib/hail-signin#' /etc/systemd/system/hail-worker@agent.service.d/run-as.conf
```

The service does not start when a folder named there is missing. Keep `InaccessiblePaths=-/run/user`. Apply this drop-in only to `hail-worker@agent`, never to a short worker. Its other hardening exceptions are required for the launcher; see [runners: running as another user](runners.md#running-as-another-user).

**It worked when** `sudo visudo -cf /etc/sudoers.d/hail-agent` reports the file parsed OK.

## 10. Checks

Migrate the database and run the full installation check:

```sh
sudo hail-admin migrate
sudo hail-admin doctor
```

`hail doctor` checks the database, config, repository access, agent programs, workspace, disk, worker state and backups. `hail doctor --quick` checks config, database, worker, backup and encrypted backup copy when configured, disk, memory, workspace usability, work that stands still although it waits for no person, and agent and write settings. How long work may stand still says `jobs.stuck_after` (default `1d`, `0` turns this off); only repositories in `live` mode count. With a GitHub App and webhooks both also say whether events arrive, as GitHub told Hail in the last 15 minutes (`arrival`); before a worker has run there is no such line. The full check compares the clock of this computer with GitHub's. `--quick` skips repository access, the versions of the agent programs, event checks, file-secret checks, janitor, and notice checks. A start check can report missing `workspace.run_as`, directories, sudo permission, a readable protected file, `protected_hardlinks`, database authentication, or WSL Windows access. Fix every problem before starting the worker.

**It worked when** migration exits 0 and the only problem line of `hail doctor` is `worker`, because no worker has started yet. The only warnings allowed now are those of `events`, `janitor`, `backup` and `backup-copy`; `janitor` and `backup` go away after steps 11 and 12. `backup-copy` goes away when its optional target is set. `events` stays on a quiet repository until something changes there, at the latest in step 13, and is no fault. **At any other warning stop** and settle it first.

## 11. Services

In WSL only, first turn off the starter for Windows programs. WSL registers it at every start, also with the `[interop]` lines of step 1, and the worker refuses to start while it is on. The unit turns it off for every distribution that runs in WSL:

```sh
sudo install -m 0644 /opt/hail/deploy/systemd/hail-wsl-interop.service /etc/systemd/system/hail-wsl-interop.service
sudo systemctl daemon-reload
sudo systemctl enable --now hail-wsl-interop.service
head -n 1 /proc/sys/fs/binfmt_misc/WSLInterop
```

**It worked when** the last command prints `disabled`. Keep the `[interop]` lines: without them a Windows program can still be started through `/init`. WSL reads `/etc/wsl.conf` only at its start, so after a change of that file run `wsl --terminate` in Windows first.

Install the worker template from this build and start the agent-capability worker.

```sh
sudo install -m 0644 /opt/hail/deploy/systemd/hail-worker@.service /etc/systemd/system/hail-worker@.service
sudo systemctl daemon-reload
sudo systemctl enable --now hail-worker@agent
sleep 60
sudo systemctl status hail-worker@agent --no-pager
systemctl show hail-worker@agent -p NRestarts -p ReadWritePaths -p NoNewPrivileges
sudo journalctl -u hail-worker@agent -n 100 --no-pager | grep -i -E 'warn|refus'
```

**It worked when** systemd reports `active (running)` after the minute with `NRestarts=0`, the paths are the three of step 9 with `NoNewPrivileges=no`, and the last command prints nothing about `run_as`, the workspace or a readable file. A worker that finds a problem stops within seconds and systemd starts it again, so `active` right after the start proves nothing: the reason stands in `sudo journalctl -u hail-worker@agent -n 50 --no-pager`. It refuses, in shadow mode too, when the agents are not kept apart from Hail's files. After three minutes `sudo hail-admin doctor` has no problem lines.

**A change of the configuration needs a restart of the worker,** except the ones that stop something (step 14). `hail doctor` reads the file anew each time, so it can be content while the worker still works with the old one:

```sh
sudo hail-admin config check
sudo systemctl restart hail-worker@agent
```

The restart waits for the running job, up to 130 minutes.

## 12. Backup and watcher

Install the backup script and units. Its dump contains database state, but not the App key, environment file, configuration, or agent sign-ins. Keep those separately in protected storage.

The watcher runs on this computer, so it cannot tell you that the computer is off. The status website can: it [writes a mail when reports stop](../deploy/cloudflare/README.md#a-mail-when-reports-stop). That has never been run at Cloudflare.

To see the status in a browser, here or anywhere, follow [step 15](#15-the-website).

```sh
sudo install -d -o hail -g hail -m 0700 /var/backups/hail
sudo install -d -o root -g root -m 0755 /usr/local/lib/hail
sudo install -m 0755 /opt/hail/deploy/systemd/backup.mjs /opt/hail/deploy/systemd/backup-copy.mjs /usr/local/lib/hail/
sudo install -m 0644 /opt/hail/deploy/systemd/hail-backup.service /etc/systemd/system/hail-backup.service
sudo install -m 0644 /opt/hail/deploy/systemd/hail-backup.timer /etc/systemd/system/hail-backup.timer
sudoedit /etc/hail/hail.env
```

Fill in the line that is there: `HAIL_BACKUP_DIR=/var/backups/hail`. Do not add a second one, because the last line counts, also an empty one. Run it once by hand before enabling the watcher:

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

Fill in the line that is there: `HAIL_ALERT_COMMAND=/etc/hail/alert-command.json`. This example sends an e-mail through a mail service that takes a form over HTTPS, as Mailgun does. The key is in a file of its own that only root and `hail` can read, and not in the arguments:

```sh
sudo install -o root -g root -m 0644 /dev/stdin /etc/hail/alert-command.json <<'EOF'
["/usr/bin/curl", "--config", "/etc/hail/alert-curl.conf"]
EOF
sudo install -o root -g hail -m 0640 /dev/null /etc/hail/alert-curl.conf
sudoedit /etc/hail/alert-curl.conf
```

```text
fail
silent
max-time = 20
url = "https://MAIL-SERVICE/v3/YOUR-DOMAIN/messages"
user = "api:YOUR-KEY"
form-string = "from=SENDER"
form-string = "to=RECEIVER"
form-string = "subject=Hail needs a look"
form = "text=<-"
```

The last line sends the message that the watcher writes to the command.

**With Cloudflare instead.** This needs a domain at Cloudflare. Mail to verified addresses is free on every plan; Cloudflare still calls sending a beta.

1. In the dashboard under Compute, Email Service, Email Sending, choose **Onboard Domain**. This adds DNS records under `cf-bounce`, and a DMARC record with `p=reject` if the domain has none. That record also applies to mail the domain sends elsewhere, so when the domain already has mail elsewhere, set up only a subdomain such as `hail.example.com`, if the dashboard offers it, and read the records it shows before you confirm.
2. Under Email Service, Email Routing, Destination Addresses, enter the address that is to get the warnings. Open the mail that arrives there and choose **Verify email address**. Do not switch on or repair Email Routing itself for a domain whose mail is elsewhere: its MX records must stay as they are.
3. Under Manage account, Account API tokens, create a token with one account permission: **Email Sending**, **Edit**. Cloudflare has no narrower one for sending, and it can send from every domain set up for sending in the account. Give it an end date, and limit it to your IP address if that stays the same. Write down the end date: after it no warning arrives.
4. Create the two files as above, but type this into `/etc/hail/alert-curl.conf`. The token goes there and nowhere else:

```text
fail
silent
max-time = 20
url = "smtps://smtp.mx.cloudflare.net:465"
user = "api_token:YOUR-TOKEN"
mail-from = "SENDER"
mail-rcpt = "RECEIVER"
header = "From: SENDER"
header = "To: RECEIVER"
header = "Subject: Hail needs a look"
form = "=<-;type=text/plain;encoder=quoted-printable"
```

`SENDER` is any address on the domain from step 1, `RECEIVER` the verified one; write only the address, without a name. These lines were tried against an invented mail server, not yet at Cloudflare. If the test message does not arrive, look in the junk folder too.

Whichever service you use, run the test unit before enabling the timer.

```sh
sudo systemctl daemon-reload
sudo systemctl start hail-watch-test.service
sudo systemctl enable --now hail-backup.timer hail-watch.timer
sudo systemctl list-timers hail-backup.timer hail-watch.timer
```

The optional sign-of-life command goes into the line `HAIL_SIGN_OF_LIFE_COMMAND=` that is there, another root-owned JSON argument array. `hail-watch` runs `hail doctor --quick --json` every five minutes and reports confirmed problems by check id.

**It worked when** a `.dump` file is non-empty, `readable` was printed, **the test message has arrived at the person who is to get it**, and both timers appear in `list-timers`.

Then restart the machine once (`sudo reboot`; in WSL `wsl --terminate Ubuntu` in Windows, with the name that `wsl -l -v` shows, then open Ubuntu again). **It worked when** `sudo docker ps` shows `hail-db`, `systemctl is-active hail-worker@agent hail-backup.timer hail-watch.timer` says `active` three times, and the doctor has no problem lines after three minutes, all without your help.

Test a restore in an empty database of the same Postgres major version. Create the empty database, copy a finished dump into the container, and restore it:

```sh
sudo docker exec hail-db psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE hail_restore OWNER hail;'
dump=$(sudo sh -c 'ls -1t /var/backups/hail/*.dump | head -n 1')
sudo docker cp "$dump" hail-db:/tmp/hail-restore.dump
sudo docker exec hail-db pg_restore -U postgres -d hail_restore --exit-on-error /tmp/hail-restore.dump
sudo docker exec hail-db rm -f /tmp/hail-restore.dump
```

Do not point a worker at this copy while the real one is in use: both would work on the same pull requests.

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
sudo cat /etc/hail/restore-counts.sql | sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail -f -
sudo cat /etc/hail/restore-counts.sql | sudo docker exec -i hail-db psql -v ON_ERROR_STOP=1 -U postgres -d hail_restore -f -
sudo docker exec hail-db psql -U postgres -d postgres -c 'DROP DATABASE hail_restore;'
```

The restore is good when both databases report the same table counts and last migration, apart from rows that Hail wrote after the dump. Backup scripts and restore notes are in [deployment](deployment.md).

### A second copy in Azure (optional)

The second copy protects against loss of this computer and its backup disk. It does not protect against losing the Azure account. Use a storage account for Hail backups only, a private container named `nightly`, and an app registration with a certificate. Make a custom role whose only data action is `Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action`. Azure wants such a role made for a resource group or a subscription; then assign it to the app at the container only. Add a lifecycle rule that deletes blobs after 14 days, and enable soft delete, for example for 7 days. The two add up: a person can still recover a copy for 21 days. Hail can then upload a copy, but cannot read, list, change or delete one.

On another computer with OpenSSL 3, make the sealing pair. The command asks for a passphrase and protects the private key with it. Keep the private key in two separate places, and the passphrase apart from both. Without them nobody can open a copy. In Git Bash on Windows, first run `export MSYS_NO_PATHCONV=1`, or it turns the name at the end into a path:

```sh
openssl req -x509 -newkey rsa:3072 -keyout backup-seal-key.pem -out backup-seal.pem -days 3650 -sha256 -subj /CN=hail-backup-seal
```

Copy only `backup-seal.pem` to the Hail computer. Keep the private key and passphrase away from it. Install the certificate:

```sh
sudo install -o root -g hail -m 0640 backup-seal.pem /etc/hail/backup-seal.pem
```

On the Hail computer, make a one-year sign-in certificate. `/etc/hail/backup-signin.pem` then holds its key and its certificate and stays on this computer. Upload only `/etc/hail/backup-signin-cert.pem`, which is no secret, to the app registration:

```sh
sudo sh -c 'umask 077; openssl req -x509 -newkey rsa:3072 -noenc -keyout /etc/hail/backup-signin.pem -out /etc/hail/backup-signin-cert.pem -days 365 -sha256 -subj /CN=hail-backup-signin'
sudo sh -c 'cat /etc/hail/backup-signin-cert.pem >> /etc/hail/backup-signin.pem'
sudo chown root:hail /etc/hail/backup-signin.pem
sudo chmod 0640 /etc/hail/backup-signin.pem
```

Fill in the existing lines in `/etc/hail/hail.env` with the container URL, tenant ID, app client ID, and the two certificate paths:

```text
HAIL_BACKUP_COPY_URL=https://examplestore.blob.core.windows.net/nightly
HAIL_BACKUP_COPY_TENANT=TENANT-ID
HAIL_BACKUP_COPY_CLIENT=CLIENT-ID
HAIL_BACKUP_COPY_SIGNIN=/etc/hail/backup-signin.pem
HAIL_BACKUP_COPY_SEAL_TO=/etc/hail/backup-seal.pem
```

Install the script, then start the backup service once. Its second command runs only after the database dump succeeds:

```sh
sudo install -m 0755 /opt/hail/deploy/systemd/backup-copy.mjs /usr/local/lib/hail/backup-copy.mjs
sudo systemctl daemon-reload
sudo systemctl start hail-backup.service
sudo hail-admin doctor
```

Doctor should show `backup-copy` as `ok`. To open a copy, a person with access downloads its `.dump.cms` file. On a computer with the sealing private key, decrypt it and check the exit status before inspecting it:

```sh
openssl cms -decrypt -binary -inform DER -in nightly.dump.cms -inkey backup-seal-key.pem -out nightly.dump && echo opened
pg_restore --list nightly.dump
```

The first command must print `opened`; without that word do not use the file, because the copy was changed or cut off. Try this once with a real copy before you rely on it, and delete the opened file afterwards. Each year, make the sign-in certificate again with the same commands; doctor warns when 30 days remain. The new key replaces the old one at once and copies fail until Azure knows it, so upload the new certificate straight away, start `hail-backup.service` and look for `ok` in doctor. All of this has been run only against an invented server, never against Azure.

## 13. First pull request in shadow

In GitHub, add the `hail` opt-in label to one practice pull request by a trusted maintainer. Follow the worker log and Hail's status:

```sh
sudo journalctl -u hail-worker@agent -f
sudo hail-admin status 'octo-org/widgets#1'
```

**It worked when** the worker observes the opted-in pull request and `hail status` shows its job, wait or notice. In shadow mode, proposed effects are recorded as `effect.would`; Hail does not post, push or merge.

## 14. Going live one step at a time

Live mode has only been exercised by a worker for some writes; real-host merging has not been tried. Start with the practice repository. For each step:

1. Make only the listed permission change on the App's page. **Then the owner of the installation has to accept it,** on GitHub under the account's settings, **GitHub Apps** (for an organisation **Third-party Access > GitHub Apps**), beside the App. Until then nothing changes.
2. Change the configuration, and run `sudo hail-admin config check`.
3. `sudo systemctl restart hail-worker@agent`. Without it the worker goes on as before.
4. Read `sudo hail-admin doctor` and the worker's log.

The permissions for configured write operations are `Pull requests: write` for pull request operations, `Issues: write` for comments and labels where used, `Contents: write` for branch pushes and merges, and `Checks: write` only when `checks.publish.enabled` is on. `Actions: write` is optional and only needed to rerun failed jobs.

1. Allow the needed write permissions for comments/labels, and set that practice repository to `live`. Confirm only the expected posts occur.
2. Enable and configure the fix role and the required Contents write permission. Confirm the test and diff policy on the practice pull request.
3. Enable branch updates only if configured, with the corresponding GitHub permission.
4. Enable merging only after reviewing all gate, branch-protection and queue requirements. Real-host merging is untested.
5. Repeat on one real repository at a time after practice succeeds.

**Codex can read files outside its checkout,** and a worker with a `live` repository stops at every start until you decide about that. The reason stands in `sudo journalctl -u hail-worker@agent -n 50 --no-pager`. With the example of step 8 Codex is the fixer. Either give `fix` another agent, or, for a private repository only, accept it before you set `live`:

```yaml
repos:
  octo-org/practice:
    forge: main
    mode: live
    accept_agents_read_worker_files: [fix] # add resolve when Codex also resolves merge conflicts
```

With that, everything `hail-agent` can read, the sign-ins of all agents included, may end up in what Hail publishes in this repository. For a public repository no setting accepts it. [What an agent can read](runners.md#what-an-agent-can-read-outside-its-checkout) has the details.

Each repository can have its own mode and commands. What it does not name comes from `defaults`:

```yaml
repos:
  octo-org/practice: { forge: main, mode: live }
  octo-org/widgets:
    forge: main
    mode: shadow
    checks:
      setup:
        - { name: install, run: [pip, install, -r, requirements.txt] }
      commands:
        - { name: test, run: [pytest] }
      required:
        - { name: test, source: "app:9001:workflow:.github/workflows/test.yml" }
```

### Building from issues

Do this only after the steps above work on the practice repository. [From an issue to a pull request](building.md) says what Hail does and how to answer it. Opening pull requests has not been tried on the real GitHub.

1. The App needs `Issues: write`, `Pull requests: write` and `Contents: write`. Accept the change as in step 1 above.
2. Create the label `bot:build` in the repository.
3. Switch on `fix.enabled` as well, or a person has to answer every finding on the pull request.
4. Raise the budget. The runs that plan and build count for the pull request too, so the 6 runs of this example are soon used up. 12 leaves room for one correction and a few rounds.
5. Add this, check the configuration and restart the worker:

```yaml
repos:
  octo-org/practice:
    forge: main
    mode: live
    build: { enabled: true }
```

Then put the label `bot:build` on one small issue. A maintainer has to do it.

**It worked when** `sudo hail-admin status` shows the issue, and after planning and building a pull request by Hail is open that names the issue. Without webhooks the first look can take a few minutes.

### Stop at once

**To stop Hail at once,** set the repository to `mode: shadow` (no more writes) or `mode: off` (no more work) and save the file. No restart is needed: the worker reads the file before every job and every write, and ends a running agent within about 10 seconds. The file has to stay valid. `sudo systemctl stop hail-worker@agent` is not the fast way, because it waits for the running job. Use the operation mapping in [GitHub](forges/github.md); do not grant permissions not required by the configured operation.

## 15. The website

Optional. It shows what `hail status` shows, in a browser and on a phone. Do it after everything above works.

|                 | A. On this computer               | B. At Cloudflare                                                           |
| --------------- | --------------------------------- | -------------------------------------------------------------------------- |
| Opens           | only in a browser on this machine | from anywhere, also on a phone                                             |
| Needs           | a GitHub account for each person  | the same, and a Cloudflare account                                         |
| Change settings | yes, when you switch it on        | yes, when you switch it on                                                 |
| What leaves     | nothing                           | [a report every two minutes](deployment.md#publishing-status-to-a-website) |

You can have both. **Nobody has run B at the real Cloudflare yet,** only in a simulator on one computer, and nobody has tried signing in with the real GitHub in A or B. If a step does not do what it says here, [tell us](https://github.com/skmeridian/project-hail/issues).

### For both: an account that can only read

The website never gets the main account of the database. This makes the accounts it needs, and has to run again after every update:

```sh
sudo docker exec -i hail-db psql -q -v ON_ERROR_STOP=1 -U postgres -d hail < /opt/hail/deploy/postgres/reader.sql
```

**It worked when** it ends without a line that says `ERROR`. Lines with `NOTICE` are fine.

### A. On this computer

1. In GitHub open Settings, Developer settings, OAuth Apps, and make a new one. Homepage: `http://localhost:8081`. Callback URL: `http://localhost:8081/callback`. Then generate a client secret there and leave the page open.
2. Make the login and the file of the service. Nothing prints the passwords:

```sh
sudo sh -c 'umask 077; p=$(openssl rand -hex 32)
printf "CREATE ROLE hail_site_login LOGIN PASSWORD \047%s\047 IN ROLE hail_reader;\n" "$p" | docker exec -i hail-db psql -q -v ON_ERROR_STOP=1 -U postgres -d hail &&
printf "HAIL_READ_DATABASE_URL=postgres://hail_site_login:%s@127.0.0.1:5432/hail\nHAIL_WEBSITE_SESSION_SECRET=%s\nHAIL_WEBSITE_GITHUB_CLIENT_ID=\nHAIL_WEBSITE_GITHUB_CLIENT_SECRET=\n" "$p" "$(openssl rand -hex 32)" > /etc/hail/site.env'
sudoedit /etc/hail/site.env
```

3. In the editor put the client ID and the client secret from the GitHub page behind the last two `=`.
4. Add this to `/etc/hail/hail.config.yaml` with `sudoedit`. The numbers are those of the people who may look, found as in step 8:

```yaml
website:
  local:
    origin: http://localhost:8081
    readers:
      - accounts: ["1001"] # CHANGE
        repos: all
```

5. Check the settings and start it:

```sh
sudo hail-admin config check
sudo install -m 0644 /opt/hail/deploy/systemd/hail-site.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hail-site
```

**It worked when** `http://localhost:8081` asks you to sign in with GitHub and then shows your repositories. An account that is not listed sees only its own number. Use another browser than Safari, which keeps no sign-in at such an address.

If `sudo journalctl -u hail-site -n 20` says `EADDRINUSE`, another program uses 8081. Run `sudo systemctl edit hail-site`, add the lines below, and use the same number in the settings and at GitHub:

```text
[Service]
ExecStart=
ExecStart=/usr/local/bin/hail site --port 18081
```

### B. At Cloudflare

You can upload the site from any computer with Node; it need not be this one. Use the same version of Hail there, and sign in when the browser asks:

```sh
git clone https://github.com/skmeridian/project-hail.git hail-site
cd hail-site && corepack enable && corepack pnpm install --frozen-lockfile
cd deploy/cloudflare
npx wrangler@4.177.0 login
npx wrangler@4.177.0 deploy
```

1. The last command prints the address of the site, such as `https://hail-status-site.example.workers.dev`. The site answers `Missing settings` for now.
2. Make an OAuth App at GitHub as in A, but with this address as the homepage, and the same address with `/callback` behind it as the callback URL.
3. On the machine of Hail, make the login and the file of the service:

```sh
sudo sh -c 'umask 077; p=$(openssl rand -hex 32)
printf "CREATE ROLE hail_publish_login LOGIN PASSWORD \047%s\047 IN ROLE hail_publisher;\n" "$p" | docker exec -i hail-db psql -q -v ON_ERROR_STOP=1 -U postgres -d hail &&
printf "HAIL_CONFIG_FILE=/etc/hail/hail.config.yaml\nHAIL_READ_DATABASE_URL=postgres://hail_publish_login:%s@127.0.0.1:5432/hail\nHAIL_WEBSITE_PUSH_SECRET=%s\n" "$p" "$(openssl rand -hex 32)" > /etc/hail/publish.env'
```

4. Back in the folder `deploy/cloudflare`, give the site its settings. The first makes a secret that nobody has to know. Each of the others asks for its value; type or paste it there, never behind the command:

```sh
openssl rand -hex 32 | npx wrangler@4.177.0 secret put HAIL_WEBSITE_SESSION_SECRET
npx wrangler@4.177.0 secret put HAIL_WEBSITE_ORIGIN
npx wrangler@4.177.0 secret put HAIL_WEBSITE_GITHUB_CLIENT_ID
npx wrangler@4.177.0 secret put HAIL_WEBSITE_GITHUB_CLIENT_SECRET
npx wrangler@4.177.0 secret put HAIL_WEBSITE_PUSH_SECRET
```

`HAIL_WEBSITE_ORIGIN` is the address from step 1 without a `/` at the end. The last one is the value behind `HAIL_WEBSITE_PUSH_SECRET=` in `/etc/hail/publish.env`: open that file with `sudoedit` and copy it. When you upload from the machine of Hail itself, this does it without showing it:

```sh
sudo sed -n 's/^HAIL_WEBSITE_PUSH_SECRET=//p' /etc/hail/publish.env | npx wrangler@4.177.0 secret put HAIL_WEBSITE_PUSH_SECRET
```

5. Add this to `/etc/hail/hail.config.yaml`:

```yaml
website:
  push:
    url: https://hail-status-site.example.workers.dev/snapshot # CHANGE: your address, with /snapshot
    every: 2m
    readers:
      - accounts: ["1001"] # CHANGE
        repos: all
```

6. Check the settings, send one report by hand, then let the timer do it:

```sh
sudo hail-admin config check
sudo install -m 0644 /opt/hail/deploy/systemd/hail-publish.service /opt/hail/deploy/systemd/hail-publish.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start hail-publish && sudo systemctl enable --now hail-publish.timer
```

**It worked when** the last line prints no error and your address shows your repositories after you signed in, with a report that is at most a few minutes old. Otherwise `sudo journalctl -u hail-publish -n 20` says what was wrong.

Three things can be added, each off until you do it:

- **A mail when Hail falls silent,** also when the whole computer is off: [A mail when reports stop](../deploy/cloudflare/README.md#a-mail-when-reports-stop).
- **Questions from Claude, Gemini or ChatGPT on the phone:** `echo on | npx wrangler@4.177.0 secret put HAIL_WEBSITE_APPS`, then [connect the app](ask-hail.md#in-claude-gemini-or-chatgpt-on-the-phone-or-the-web). Gemini needs one more step, which is written there.
- **Changing settings on the website,** below.

### Change settings on the website

The site signs every change with a key, and Hail follows only what that key has signed and the settings file allows.

**For A, on this computer.** The login of the site may only read so far. These commands let it hand over changes too, and make the key:

```sh
sudo docker exec hail-db psql -q -v ON_ERROR_STOP=1 -U postgres -d hail -c 'GRANT hail_publisher TO hail_site_login'
node -e 'const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519"); const text = (key, type) => key.export({ format: "der", type }).subarray(-32).toString("base64url"); console.log(`ed25519-private:${text(privateKey, "pkcs8")}\ned25519-public:${text(publicKey, "spki")}`)' | sudo sh -c 'umask 077; cat > /etc/hail/change-key'
sudo sh -c 'printf "HAIL_WEBSITE_CHANGES=on\nHAIL_WEBSITE_CHANGE_KEY=%s\n" "$(head -n 1 /etc/hail/change-key)" >> /etc/hail/site.env; tail -n 1 /etc/hail/change-key; rm /etc/hail/change-key'
```

**For B, at Cloudflare.** In the folder `deploy/cloudflare`:

```sh
(umask 077; node -e 'const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519"); const text = (key, type) => key.export({ format: "der", type }).subarray(-32).toString("base64url"); console.log(`ed25519-private:${text(privateKey, "pkcs8")}\ned25519-public:${text(publicKey, "spki")}`)' > change-key)
head -n 1 change-key | npx wrangler@4.177.0 secret put HAIL_WEBSITE_CHANGE_KEY
echo on | npx wrangler@4.177.0 secret put HAIL_WEBSITE_CHANGES
tail -n 1 change-key
rm change-key
```

In both cases the line that is printed is the public half; it is no secret. With A and B you have two, and `public_keys` takes both. Put it into `/etc/hail/hail.config.yaml`, in the same `website` block:

```yaml
website:
  changes:
    enabled: true
    public_keys: ["ed25519-public:..."] # CHANGE: the printed line
    accounts: ["1001"] # CHANGE: who may change something. They must also be readers.
    max:
      build.attempts: 4
```

Without an entry under `max` a limit can only be lowered on the website. [Configuration](configuration.md#website) lists what else can be allowed. Then run `sudo hail-admin config check` and `sudo systemctl restart hail-worker@agent`, which waits for the running job. For A also run `sudo systemctl restart hail-site`.

**It worked when** the start page has a link Settings, for B after the next report. Change something small there, and see under "Earlier changes" that Hail took it over. It can take a few minutes.

### Switch it off

```sh
sudo systemctl disable --now hail-site hail-publish.timer
sudo rm -f /etc/hail/site.env /etc/hail/publish.env /etc/systemd/system/hail-site.service /etc/systemd/system/hail-publish.service /etc/systemd/system/hail-publish.timer
sudo systemctl daemon-reload
sudo docker exec hail-db psql -U postgres -d hail -c 'DROP ROLE IF EXISTS hail_site_login, hail_publish_login'
```

Remove the `website` block from the settings, and the OAuth App at GitHub. `npx wrangler@4.177.0 delete` in the folder `deploy/cloudflare` removes the site with everything that it stored. Settings that were changed on the website stay in force until `sudo hail-admin config reset-website --yes`.

## 16. Daily use

Run `sudo hail-admin doctor` after changes and inspect the service and timer states. `sudo hail-admin status` shows all work, and with a name such as `'octo-org/widgets#1'` one pull request. `sudo hail-admin breaker list` says why an agent is paused. Use `sudo hail-admin tick` only for installations intentionally scheduled instead of running a worker continuously.

**It worked when** `sudo hail-admin doctor` has no problem lines and both worker and timers are active.

## 17. Update

Stopping waits for the running job, which can take as long as a run of an agent. The first command keeps the version that works now, and only when none is kept: after a failed update the good one stays in the file, however often you repeat this.

```sh
sudo sh -c 'test -s /etc/hail/previous-version || git -C /opt/hail rev-parse HEAD > /etc/hail/previous-version'
sudo systemctl start hail-backup.service &&
  sudo systemctl stop hail-watch.timer hail-worker@agent &&
  if systemctl is-active -q hail-publish.timer; then sudo systemctl stop hail-publish.timer; fi &&
  if systemctl is-active -q hail-site; then sudo systemctl stop hail-site; fi &&
  sudo git -C /opt/hail pull --ff-only &&
  sudo sh -c 'cd /opt/hail && corepack pnpm install --frozen-lockfile && corepack pnpm build && chmod 755 dist/cli/main.js' &&
  sudo hail-admin migrate &&
  sudo hail-admin doctor
```

The commands stop at the first one that fails. **Go on only when the doctor has no problem line other than `worker`,** which is stopped at that moment; otherwise go back as described below.

With the website, renew its database account as well. Without this it shows nothing or stops:

```sh
sudo docker exec -i hail-db psql -q -v ON_ERROR_STOP=1 -U postgres -d hail < /opt/hail/deploy/postgres/reader.sql
```

Then install its units again and start what you use, for A the first line and for B the second. For B also upload the site again from an updated copy, with `npx wrangler@4.177.0 deploy`.

```sh
sudo install -m 0644 /opt/hail/deploy/systemd/hail-site.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl start hail-site
sudo install -m 0644 /opt/hail/deploy/systemd/hail-publish.service /opt/hail/deploy/systemd/hail-publish.timer /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl start hail-publish.timer
```

The scripts and units are copies, so install them again. This also sets the paths of step 9; if you changed a unit yourself, do that again:

```sh
cd /opt/hail/deploy/systemd
sudo install -m 0755 backup.mjs backup-copy.mjs watch.mjs /usr/local/lib/hail/
sudo install -m 0644 hail-worker@.service hail-backup.service hail-backup.timer hail-watch.service hail-watch.timer hail-watch-test.service /etc/systemd/system/
sudo install -m 0644 hail-worker-run-as.conf /etc/systemd/system/hail-worker@agent.service.d/run-as.conf
sudo sed -i 's#^ReadWritePaths=.*#ReadWritePaths=/home/hail-agent /var/lib/hail /var/lib/hail-signin#' /etc/systemd/system/hail-worker@agent.service.d/run-as.conf
sudo systemctl daemon-reload
if systemctl is-enabled -q hail-wsl-interop.service; then sudo install -m 0644 hail-wsl-interop.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl restart hail-wsl-interop.service; fi
sudo systemctl start hail-worker@agent hail-watch.timer
```

**It worked when** `hail --version` names the new commit, the worker is active and `sudo hail-admin doctor` has no problem lines after three minutes. Only then forget the old version, so that the next update keeps this one:

```sh
sudo rm /etc/hail/previous-version
```

See [deployment upgrades](deployment.md#upgrades) for multi-worker and rolling updates.

**When the pull, the build or the migration fails,** leave the worker stopped and go back to the version that worked:

```sh
sudo git -C /opt/hail switch --detach "$(sudo cat /etc/hail/previous-version)" &&
  sudo sh -c 'cd /opt/hail && corepack pnpm install --frozen-lockfile && corepack pnpm build && chmod 755 dist/cli/main.js' &&
  sudo hail-admin doctor
```

Then install the scripts and units as above, from the old version, and start them. Each migration file is applied whole or not at all. When some were applied and the old version has a problem with the database, keep the worker stopped and [ask for help](https://github.com/skmeridian/project-hail/discussions). Restore the dump only as the last way: see [after a restore](deployment.md#backup-and-watch). `sudo git -C /opt/hail switch main` goes forward again; do that before the next update.

## 18. Trouble

| Symptom                                | Check                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Worker refuses workspace setup         | Read the named `workspace.*` problem. Confirm root ownership, group membership, sudo rule and the run_as drop-in paths. |
| No repository activity                 | Confirm the App installation, repository slug, polling logs and label consent.                                          |
| `hail doctor` reports an agent problem | Check the CLI is on the service PATH and the sign-in directory belongs to `hail-agent`. Sign in again (step 6).         |
| Backup check is missing                | Start `hail-backup.service` once and verify the dump with `pg_restore --list`.                                          |
| Worker not active                      | Read `sudo journalctl -u hail-worker@agent --no-pager`.                                                                 |

**It worked when** the failing check is resolved and a new run of `sudo hail-admin doctor` has no problem line for it.

## 19. Removal

With the website, [switch it off](#switch-it-off) first. Stop timers and workers, then remove only the Hail units, files, database and users. First preserve a dump if needed.

```sh
sudo systemctl disable --now hail-worker@agent hail-backup.timer hail-watch.timer
if systemctl is-enabled -q hail-wsl-interop.service; then sudo systemctl disable hail-wsl-interop.service; fi
sudo rm -f /etc/systemd/system/hail-wsl-interop.service /etc/systemd/system/hail-worker@.service /etc/systemd/system/hail-backup.service /etc/systemd/system/hail-backup.timer /etc/systemd/system/hail-watch.service /etc/systemd/system/hail-watch.timer /etc/systemd/system/hail-watch-test.service
sudo rm -rf /etc/systemd/system/hail-worker@agent.service.d
sudo systemctl daemon-reload
sudo systemctl reset-failed 'hail-*'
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
