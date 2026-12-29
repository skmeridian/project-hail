# Runners

Project Hail runs every AI role (review, fix, resolve) through a **runner**. A runner is either an agent CLI described by a declarative **adapter spec**, or an in-process runner that calls a model API directly (see the roadmap). This page covers CLI adapters (the spec format, the bundled adapters and what was verified about each, and how to describe any other CLI) and how a role is assigned to a runner.

Hail is pre-alpha. The spec format, its interpreter, the bundled adapters, the registry and assignment are in the tree. `hail worker --capabilities agent` starts agents through them. `claude-code`, `codex` and the Grok example were run in live sessions on Linux (see [what was verified](#what-was-verified-and-how)); the other adapters were not.

## How a CLI adapter works

An adapter is data, not code. `createCliRunner(spec, options)` in `src/runners/spec/runner.ts` validates a spec and returns an `AgentRunner` with three pure functions:

| Function   | Input                  | Output                                                                               |
| ---------- | ---------------------- | ------------------------------------------------------------------------------------ |
| `plan`     | a run request          | the command, an argument array, files to write, and the child environment            |
| `parser`   | the CLI's output lines | normalised events (`init`, `text`, `tool`, `usage`, `final`, …) and the final answer |
| `classify` | a run that was not ok  | a failure class: `usage-exhausted`, `capacity`, `auth`, `outdated` or `failed`       |

The adapter never starts a process, reads a credential or touches the network. The host does that, and the host alone talks to the code host: an agent gets no code-host credential in any profile.

Three rules hold for every adapter:

- **The command line is an argument array.** The prompt, the model id and every path are each exactly one element. Nothing is joined into a shell command, and a value is never re-scanned for placeholders, so untrusted text cannot become a flag.
- **Output is data.** The parser never throws on it and never acts on it. A line it does not understand becomes a `raw` event. An empty final answer means the step did not happen; the exit code decides nothing.
- **Failure classes are never guessed.** With no matching rule a failed run is `failed`. Rules for JSON streams read stderr and the CLI's own error events by default, not the model's prose, because a review may quote the very words a rule looks for.

## The adapter spec

A spec is a YAML or TypeScript object. Unknown keys are rejected. A minimal example for an invented CLI:

```yaml
command: example-agent
version_args: ["--version"]
prompt: { via: stdin }
args:
  - ["run", "--json"]
  - ["--model", "{model}"]
  - ["--effort", "{effort}"]
  - ["{profile}"]
  - ["{auth}"]
profiles:
  read-only: { enforcement: tool-policy, args: ["--mode", "read"] }
  workspace-write: { enforcement: prompt-only, args: ["--mode", "write"] }
auth:
  api_key_env: [EXAMPLE_API_KEY]
  config_home_env: EXAMPLE_HOME
  subscription: {}
  api-key: { isolate_config_home: true }
output:
  format: jsonl
  events:
    - { when: { type: message }, emit: text, fields: { text: text } }
    - {
        when: { type: done },
        emit: usage,
        fields: { inputTokens: usage.in, outputTokens: usage.out },
      }
    - { when: { type: done }, emit: final, fields: { text: answer, isError: failed } }
    - { when: { type: error }, emit: error, fields: { text: message } }
  final: { from: [event, text-all] }
failures:
  - pattern: "request failed \\(status (\\d{3})\\)"
    by_capture: { "429": usage-exhausted, "401": auth, "426": outdated }
  - { class: capacity, pattern: "server is overloaded" }
```

### Top-level keys

| Key            | Meaning                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`      | The executable: a name on `PATH` or a path. An installation can override it per runner.                                                                                                                                               |
| `version_args` | Arguments for a version probe that starts no session. Used by health checks.                                                                                                                                                          |
| `local`        | `true` for a CLI that only talks to a local endpoint. No usage breaker applies to a local runner.                                                                                                                                     |
| `effort_map`   | Maps Hail's effort ladder (`low`, `medium`, `high`, `max`) to the CLI's own values. Unlisted values pass through.                                                                                                                     |
| `prompt`       | `via: stdin`, `file` or `arg`. Prefer `stdin` or `file`; `arg` is bounded by the operating system's argument limit.                                                                                                                   |
| `files`        | Files written under the per-run scratch directory before the start, referenced as `{file:<name>}`.                                                                                                                                    |
| `args`         | The argument list, as groups (below).                                                                                                                                                                                                 |
| `options`      | Named switches a runner can turn on or off (below).                                                                                                                                                                                   |
| `profiles`     | `read-only` and `workspace-write`: arguments, fixed environment, the **enforcement** the CLI really provides, and `reads_outside`: `no`, `yes` or `unknown` (the default), see [below](#what-an-agent-can-read-outside-its-checkout). |
| `auth`         | The two auth modes (below).                                                                                                                                                                                                           |
| `output`       | How to read the output (below).                                                                                                                                                                                                       |
| `failures`     | Ordered failure rules (below).                                                                                                                                                                                                        |

### Arguments and placeholders

`args` is a list of groups. A group that uses a placeholder with no value is dropped whole, so `["--model", "{model}"]` disappears when no model is configured and the CLI uses its own default. Model ids are always configuration; no spec names one.

| Placeholder        | Value                                                          |
| ------------------ | -------------------------------------------------------------- |
| `{model}`          | The model from the role, else the runner's default, else unset |
| `{effort}`         | The effort tier after `effort_map`, else unset                 |
| `{cwd}`            | The workspace root                                             |
| `{scratch}`        | The per-run scratch directory                                  |
| `{scratch:<path>}` | A path inside the scratch directory                            |
| `{prompt_file}`    | The prompt file (`prompt.via: file`)                           |
| `{prompt}`         | The prompt text, as one argument (`prompt.via: arg`)           |
| `{file:<name>}`    | The path of a file declared under `files`                      |
| `{profile}`        | Splices in the profile's `args`. Must be a whole group.        |
| `{auth}`           | Splices in the auth mode's `args`. Must be a whole group.      |

Placeholder names are lowercase. Any other brace text, such as inline JSON, is literal. Paths are joined with the host's separator, and every scratch path must stay inside the scratch directory; a spec that tries to leave it is rejected when it is loaded.

### Options

An option is a named group of arguments with a default, spliced in where the argument list has the group `["{option:<name>}"]`:

```yaml
options:
  strict: { default: true, args: ["--strict"] }
args:
  - ["run", "--json"]
  - ["{option:strict}"]
```

A runner switches it with `options: { strict: false }`. Use an option for a flag that only some versions of the CLI accept, or that an operator may have a reason to drop, so the choice is one visible setting instead of a copy of the whole spec. Setting an option the adapter does not declare is an error at start-up. The configuration file has no key for runner options yet; they are set where the registry is built.

### Git started by an agent

Whatever the adapter, every agent child gets a fixed block of git settings through its environment, so each `git` the agent starts behaves the same way:

| Setting                                                                                                              | Effect                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `core.fsmonitor=false`                                                                                               | `git status` and `git diff` do not start the program a `core.fsmonitor` line in `.git/config` names.                                                               |
| `core.hooksPath=<empty dir>`                                                                                         | Hooks are looked for in an empty directory the host creates for the run, outside everything the agent can write, so no hook runs.                                  |
| `protocol.ext.allow=never`                                                                                           | The `ext::` transport, which runs a command as a "remote", is refused.                                                                                             |
| `GIT_CONFIG_NOSYSTEM=1`                                                                                              | The system-wide configuration file is not read.                                                                                                                    |
| `GIT_CONFIG_GLOBAL=<empty file>`                                                                                     | The user-level configuration is an empty file next to that directory, also when an adapter passes the operator's real home directory on.                           |
| `user.name`, `user.email`                                                                                            | Agent commits are made as the bot identity the installation configures, whatever the checkout's own configuration says.                                            |
| `core.editor`, `sequence.editor`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR` = `true`                                       | `git commit` and `git rebase -i` start a program that does nothing, not the editor a line in `.git/config` names.                                                  |
| `commit.gpgSign=false`, `tag.gpgSign=false`, `gpg.format=openpgp`, `gpg.program` and `gpg.<format>.program` = `true` | Nothing is signed unless the agent asks, and asking (`-S`) starts a program that signs nothing, so the command fails instead of running a planted signing program. |
| `credential.helper=` (empty), `core.askPass=` (empty)                                                                | The list of credential helpers is reset and there is no prompt program, so a planted one is never started.                                                         |
| `core.pager=cat`, `GIT_PAGER=cat`                                                                                    | No planted pager. (A pager only starts on a terminal, which an agent child does not have.)                                                                         |

The git settings in this table are passed as `GIT_CONFIG_COUNT` with numbered `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`. Settings given this way outrank the repository's `.git/config`, so a line planted there does not win. The repository's own `.git/config` is still read, and so is every file it includes (`include.path`, `includeIf`): git has no key that switches includes off. That does not matter for the keys in the table, because a value the block sets wins wherever the planted value was written. All of these variable names, and `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG` and `GIT_CONFIG_SYSTEM`, are forbidden to everyone else: a value inherited from the host, set by an adapter's plan or added by the caller is refused, and a `strip` rule cannot remove the block. `core.sshCommand` is not set by the block; it has no source left except the repository's own configuration, because `GIT_SSH_COMMAND` and `GIT_SSH` are forbidden and the user and system files are not read.

The executor refuses a CLI run, with a `launch` failure and before anything is created or started, unless all three of these hold:

- **A host-only directory** (`ExecutorDeps.hostScratchRoot`). Each run's empty hooks directory and empty configuration file are made in a directory of their own under it (`git-safety-<run id>`), registered in the resource ledger before they exist, made read-only, and removed when the run ends. The root must be an absolute path that is not inside the run's scratch directory, its checkout or the workspace's agent directory (`agentWritableDirs` on the request), and none of those may be inside the run's directory. An agent's file tools therefore cannot plant a hook where git looks for one; recreating the directory for every run and taking write permission off it are a second line behind that.
- **A git that honours the block** (`ExecutorDeps.gitVersion`). The block needs git 2.32 or later, and an older git ignores it without a word. The caller probes `git --version` once and passes the output in; `checkGitVersion` decides, and missing or unreadable output counts as too old. The executor never starts the probe itself.
- **A bot identity** (`ExecutorDeps.agentGitIdentity`: a name and an address, one plain line each). It comes from configuration and should be an obviously non-personal no-reply form. Because the block outranks `.git/config`, a `user.name` written into the checkout cannot make an agent's commit look like a person's.

**What the block does not stop.** Git has no key that switches these off, so a checkout whose `.git/config` the agent (or anything else) can write still makes git run a program through them:

- **`diff.external`.** An empty value does not disable it: `git diff` then fails. A planted `diff.external` runs on `git diff`, `git log -p` and `git show` unless the command carries `--no-ext-diff`.
- **Programs selected by `.gitattributes`:** `filter.<name>.clean`, `.smudge` and `.process` (run by `git add`, `git status`, `git diff` and a checkout), `diff.<name>.textconv` and `.command`, `merge.<name>.driver`. The name is chosen by the pull request, and a key cannot be set for every name. A planted clean filter with a committed `.gitattributes` line **does run** when the agent calls `git status` or `git add`.
- **`alias.*`**, URL-scoped **`credential.<url>.helper`**, **`pager.<command>`** (terminal only) and **`core.sshCommand`** (network commands only).

Both of the first two are exercised by the real-git test as known gaps. They share one precondition, a planted line in `.git/config`, which a pull request cannot supply: the configuration is not part of a commit. Keeping the agent from writing under `.git` is therefore still required, and a runner that cannot show that (see the `claude-code` checks below) stays `prompt-only` whatever this block does.

What else to know:

- **It covers git started by the agent's process tree only.** Git that the host itself runs in a workspace is configured by the workspace code.
- **`hail worker` passes these three values itself.** The configuration file has no keys for them.

#### `agent_git_hooks`

Per runner, `agent_git_hooks` is `off` (the default) or `repo`. With `repo` the `core.hooksPath` line is left out and the repository's hooks run when the agent commits; the rest of the block stays. A hook is a program the pull request, or the agent, can write, so `repo` is a code-execution path: it is accepted only for a runner whose profiles are all `sandboxed` on this host, a runner built otherwise is refused at start-up, and the executor treats `repo` as `off` (log event `agent.git-hooks-refused`) for any profile that is not `sandboxed`. The configuration file has no key for it yet; like runner options it is set where the registry is built, as `agentGitHooks`.

### Profiles and enforcement

A profile says what the role may do: `read-only` (no edits) or `workspace-write` (edit and commit locally). No profile includes pushing. `enforcement` states how strongly the CLI holds the agent to it with these arguments:

- `sandboxed`: the operating system prevents violations;
- `tool-policy`: the agent's tool layer refuses them;
- `prompt-only`: the agent is merely told.

Declare what is true on your host. A role can set a minimum, and a runner below it is not used for that role. If a sandbox cannot start on your operating system, lower the level for that runner with the `enforcement` override rather than leaving a claim that does not hold.

### Auth modes

Every adapter can offer both modes; a runner is configured with one.

| Mode           | What the child gets                                                                                                                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscription` | The CLI's own signed-in session. The variable named by `config_home_env` is passed through when set, and **every** variable in `api_key_env` is stripped, so the CLI cannot silently bill an API account.                                                       |
| `api-key`      | Only the key variables the runner's configuration names. With `isolate_config_home: true` the CLI gets a throwaway configuration home under the scratch directory. With no variable named it gets no credential, which is the normal case for a local endpoint. |

A mode in which the CLI reads configuration or environment files from the repository checkout, and the adapter cannot stop it, is marked `requires_trusted_repo_config: true`. A pull request controls those files, so [assignment](#assignment) never uses such a runner for a pull request whose content is not trusted.

Each mode may add `args`, extra `inherit` names and fixed `set` values. `token_env` names the one variable that holds the CLI's own sign-in token. A name that looks like a credential is refused in `inherit` and in the agent's `env_passthrough`; only `token_env` lets it through, to this adapter's own agent process and to nothing else. The commands that check a fix never see it, its value is redacted from logs and transcripts, and a code-host credential is refused here too. A fixed value may use `{scratch}` or `{scratch:<path>}` to point the CLI at a per-run directory. The plan lists only adapter-specific variables; the process host adds its base allowlist and nothing else. Values of variables never appear in a spec, a plan or a log, only their names. `sign_in: { command, token_command }` names the command with which a person signs the CLI in again. Hail shows it in the notice of a paused agent and never runs it.

### Runs that share a sign-in

Some CLIs renew their sign-in in a file: they trade an old token for a new one and write it back. Two runs that do so at the same moment can leave a sign-in that no longer works. An adapter says so with `renews_sign_in: true` in its `subscription` mode, and Hail then lets the runs of that sign-in go one at a time. `codex` and the Grok example are marked, from the vendor's documentation for Codex and as an assumption for Grok; a spoiled sign-in was not provoked. Claude Code is not marked, because its documentation describes a lock of its own for sessions on one machine.

The limit, and what happens when it is reached, is set under [`accounts`](configuration.md#accounts). A run whose host died keeps its place until Hail marks the run as lost.

Hail cannot count sessions that you start yourself. Sign the CLI in a second time in a directory that only Hail uses, and point the worker's `CODEX_HOME` or `GROK_HOME` there, instead of sharing or copying your own.

### Output

`format: jsonl` reads one JSON event per stdout line; `format: text` treats every stdout line as text.

An event rule has `when` (conditions on the event), optionally `each` (a path to an array, with `item` conditions on each element), `emit` and `fields`. Every matching rule emits, so one event can yield both `usage` and `final`. A line no rule matches becomes `raw`.

| `emit`        | Fields                                                                 |
| ------------- | ---------------------------------------------------------------------- |
| `init`        | `model`                                                                |
| `text`        | `text`                                                                 |
| `thinking`    | `text`                                                                 |
| `tool`        | `id`, `name`, `input`                                                  |
| `tool-result` | `id`, `name`, `ok`, `exitCode`, `output`                               |
| `usage`       | `inputTokens`, `outputTokens`, `cachedInputTokens`, `costUsd`, `turns` |
| `final`       | `text`, `isError`                                                      |
| `error`       | `text` (kept for failure classification)                               |
| `ignore`      | none                                                                   |

A field path is dotted keys and array indexes (`message.usage.input_tokens`). `a|b` tries alternatives in order. A leading `!` negates a boolean, and an absent field negates to true. `a=text` is true when the field has exactly that text and false when it has another; an absent field says nothing (`ok: "item.status=completed"`). For `input` and `output`, several paths separated by commas give one object (`item.server, item.tool`). In a `usage` field, `a + b` adds paths up, for a CLI that reports uncached and cached input separately; a part that is absent adds nothing. `inputTokens` is the **total** input, cached included, because token budgets are measured with it.

`final.from` lists where the final answer is read, in order; the first non-empty source wins: `event` (the last `final` event that was not an error), `file` (a file the CLI wrote, named by `final.file`), `text-all` (all text events joined), `text-last`, `stdout`. For `text` output, `final_signal` names a line that means the agent has finished.

**Give every spec a `final` event.** The host arms its post-final timer from it: a CLI that lingers after its answer is then stopped after a short silence and the run still completes, instead of being killed by the wall-clock or silence limit and counted as a failure. Use an event rule for `jsonl` and `final_signal` for `text`. When the output has neither, the parser emits one `final` event after the process has exited, provided there was an answer. That keeps the transcript complete but arrives too late to shorten a wait, so such a CLI must exit by itself.

### Failure rules

Rules are tried in order for a run that was not ok; the first match decides.

| Key                | Meaning                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `class`            | `usage-exhausted`, `capacity`, `auth`, `outdated` or `failed`                                             |
| `pattern`          | A case-insensitive, multi-line regular expression                                                         |
| `streams`          | `stderr`, `stdout`, `errors`. Default: `stderr`, plus `errors` for `jsonl`. `stdout` only when named      |
| `by_capture`       | Maps capture group 1 to a class; a capture with no entry does not match                                   |
| `unless`           | The rule does not apply when this also matches                                                            |
| `self_exited_only` | Skip the rule when the host killed the process. Set it on every rule that can open a breaker              |
| `exit_codes`       | Only these exit codes                                                                                     |
| `detail`           | A fixed sentence for people, shown in the log and in the notice. Matched text is only ever in the log     |
| `reset`            | Reads the provider's reset time: `pattern` (capture group 1) and `as: iso`, `epoch-seconds` or `epoch-ms` |

Keep patterns narrow. A wrong `usage-exhausted` pauses a healthy runner; a missed one costs one retry. Only the last 64 KiB of each stream is scanned. Three rules keep an agent's own words from pausing a runner:

- **Anchor every pattern to the start of a line (`^`).** An agent can quote "usage limit reached" in the middle of a sentence; it is much less likely to begin a line the way the CLI's own error does. Every bundled pattern is anchored, and the only text allowed between the line start and the phrase has a fixed shape: at most one timestamp (`12:00:00`, `[2026-12-24 12:00:00.123]`, `2026-12-24T12:00:00Z`) and at most one severity label (`error:`, `API Error:`, `fatal:`, `warn:`, `warning:`, or the bracketed form `[error]`), each followed by one space. There is no free prefix: a quote mark, a list bullet, indentation, a colour code or any other word before the phrase means no match. A CLI must therefore run with colour off. An error reported as an HTTP status with a JSON body is matched only when the status starts the line (optionally after `status`, `status code` or `unexpected status`) and the provider's error code appears as a quoted string inside the body.
- **Do not scan stdout of a plain-text CLI.** It is the model's prose. `stdout` is scanned only when a rule names it.
- **A run the host killed never opens a breaker.** For a run that hit the wall-clock or silence limit, the classifier refuses `usage-exhausted`, `auth` and `outdated` whatever the output says, and falls through to `capacity` or `failed`.

Anchoring narrows the match; it does not prove who wrote a line. An agent that prints a line beginning exactly like the CLI's error into a scanned stream can still be misread.

## Running as another user

`workspace.run_as` runs agent processes, and every command that runs a pull request's code (setup, checks, claim tests, lockfile rebuild), as one Linux user. Absent, they run as the worker, as before. Host git, the supervisor and the direct runner stay the worker's own processes: host git holds the forge credential, and the direct runner is not composed into a worker.

```yaml
workspace:
  run_as:
    user: hail-agent
    via: sudo
```

On WSL, both startup checks read `/proc/mounts` and check accessible `9p` and `drvfs` mounts. They exclude only the read-only `/usr/lib/wsl/drivers` 9p mount with the `aname=drivers` option, which is the graphics driver share. Other matching mounts, including writable look-alikes, count as Windows access. Octal escapes in mount points are decoded before checking them.

Hail starts the process with an argument array, `sudo -n -u hail-agent -- /usr/bin/node /opt/hail/dist/runners/process/runAsLauncher.js`, and never a shell string. The allowlisted environment is a length-prefixed frame on stdin, which sudo keeps open. Nothing in it is an argument, so it is not visible in the process list, and sudo's environment rules do not matter. The frame also carries a fresh per-run nonce. The launcher uses it only in its own `started` and launch-error notices; it removes it before spawning the program, so it is absent from the program's arguments and environment. The host consumes those notices and never returns them as program output. A run is successful only after the `started` notice; if sudo refuses or the leader exits before the program starts, Hail reports a launch error with no program exit code. A cancellation or timeout before that notice remains a cancellation or timeout.

The launcher and its control operations start from `/`; the frame carries the command's real working folder. The launcher re-execs itself as the leader of a new session (Node cannot call `setsid` on the process it is already in; a shebang is not used). The same frame is handed to that leader on the IPC channel the re-exec opens. An extra pipe cannot carry it: Node's pipes above stderr are readable by the parent only, and sudo closes them. The command runs in that process group. When the control pipe closes, including because Hail was killed with `kill -9`, the leader ends the group. The janitor later asks the same launcher, as that user, to end processes with the run marker or still working under the run's folders, while protecting the launcher and its ancestors. It never signals every process of the user. Two workers share the user and do not share a marker or work folder, so one does not end the other's job. The ledger row is written before `sudo` is started.

Two simultaneous runs under this one account can read each other's environment (including model credentials), signal each other's processes and write each other's checkout. Set `jobs.concurrency: 1` for pull requests by people you do not trust. Cloud metadata endpoints can also give any local user the machine's identity; block metadata access for the agent user with the cloud firewall or host network policy. Hail does not probe metadata over the network.

An agent can deliberately clear its marker and start a session that escapes the recorded process group; without root, Hail cannot reliably close every such process, so startup reports unowned processes of the agent account and never kills them because a person may be logged in over SSH. The drop-in hides `/run/user`, so an agent cannot reach the systemd manager that runs while a person is logged in as the agent account. Without that, or when sudo opens a session of its own, the worker warns at its start, and processes of a login that cannot be inspected make `reap` and `find` report a cleanup that is not proven.

Checkout sharing mirrors an owner's executable bit to the group, but leaves files with multiple hard links unchanged so a link into a package store cannot change that shared file's mode; the agent can read those files without chmod. On Linux, sharing, opening and removal hold each parent directory open and access entries through that descriptor, without following links. The launcher uses the same approach when it opens agent-owned files. On Windows and macOS, the existing path walk remains in use because agents run as the worker there.

The rule an operator adds, and the line a worker prints when the check fails, is this and nothing wider. The paths are the node binary and the launcher this build ships:

```
hail ALL=(hail-agent) NOPASSWD: /usr/bin/node /opt/hail/dist/runners/process/runAsLauncher.js
```

Create the user, the group and the directories, then the rule. `hail` is the account the worker runs as. Both accounts are in `hailwork`. The work root is setgid, so a directory Hail creates stays in that group; Hail then sets mode `02770` on the directories the agent must write. Hail does not change its own umask. The host root stays private except for traversal to that checkout's `git/objects`, whose objects are readable by the agent. The agent cannot write the work root or the `jobs` and `threads` folders in it, so it cannot replace a folder on the way to a checkout; Hail checks that before each checkout. Preparing one checkout never closes another live checkout, in either workspace mode. The checkout stays owned by `hail`, so git's ownership check passes for the host; the agent is told `safe.directory` for that one checkout only, never `*`.

The systemd example has not been tried under systemd yet. For the `hail-worker@agent` instance only, copy `deploy/systemd/hail-worker-run-as.conf` into its drop-in directory and set its `ReadWritePaths` to the agent user's home and the configured workspace root.

```bash
groupadd --system hailwork
useradd --system --create-home --gid hailwork --shell /usr/sbin/nologin hail-agent
usermod -aG hailwork hail
install -d -m 2750 -o hail -g hailwork /srv/hail/work
install -d -m 0700 -o hail -g hail /srv/hail/host
install -d -m 0700 -o hail -g hail /etc/hail
install -m 0600 -o hail -g hail /etc/hail/hail.env
install -m 0600 -o hail -g hail /etc/hail/github-app.pem
install -m 0440 /dev/stdin /etc/sudoers.d/hail-agent <<'EOF'
hail ALL=(hail-agent) NOPASSWD: /usr/bin/node /opt/hail/dist/runners/process/runAsLauncher.js
EOF
```

`visudo -cf /etc/sudoers.d/hail-agent` checks the file. Node must be a binary the agent can execute. A node under a mode `0700` home fails the start check.

If the launcher cannot determine whether the agent account has a sudo rule of its own, startup refuses. Check with `sudo -n -l` as the agent user and remove any rule that lets it change identity.

With the setting, a worker checks that the agent user cannot read the App key, config, environment file, or configured file-backed secrets (apart from credentials intentionally passed to an agent), and checks database authentication using the configured URL's user name without sending its password. It also requires `/proc/sys/fs/protected_hardlinks` to be `1` and a work root that the agent user can walk through but not write, with the setgid bit and a group both accounts are in. No folder above the work root or the host root may be writable for the agent user either. A worker refuses to start on failure, in shadow mode too. Runs use umask `0002`; after the marked process group ends, the host asks the launcher to open group access on agent-owned files before it reads or removes them. The janitor repeats that operation before removing a stale workspace and leaves the row registered if it fails. Host Git never sweeps the tree for links; Git treats symlinks as entries, and Hail's own file reads use `plainFile.ts`.

Signing in an agent is optional. A subscription CLI keeps its sign-in in a folder that belongs to the agent user, and an API key is passed only to the agent that needs it, in the frame, not in that folder and not on the command line. To sign in, a person can log in as the agent user with a key; the account then needs a login shell (`--shell /bin/bash`). Its key file belongs to root and is outside its home, so the agent cannot add a key. Password login is off.

```bash
install -d -m 0755 -o root -g root /etc/ssh/authorized_keys
install -m 0644 -o root -g root /path/to/key.pub /etc/ssh/authorized_keys/hail-agent
```

`/etc/ssh/sshd_config.d/hail-agent.conf`:

```
Match User hail-agent
  AuthorizedKeysFile /etc/ssh/authorized_keys/hail-agent
  AuthenticationMethods publickey
  PasswordAuthentication no
```

Then `ssh hail-agent@host` and run the CLI's own sign-in. Log out. The worker does not need this login when the agent uses an API key.

Where the host runs git or reads a file in a checkout the agent can write:

| Place                                       | Why it is safe                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GitRunner`                                 | Names the sealed host git dir. `-c` sets `core.hooksPath`, `core.fsmonitor`, `credential.helper`, `core.attributesFile`, `protocol.ext.allow`, `http.followRedirects`, `core.pager=cat` and an empty `core.sshCommand`. Git does not follow symlink entries as file content; Hail's reads below agent-writable roots use `plainFile.ts`. The host config defines no filter or alias, so `.gitattributes` cannot select a program. |
| `hostGit` `at` / `hostTip`                  | Host git dir. `HEAD` is read only when it is one regular file with one name.                                                                                                                                                                                                                                                                                                                                                      |
| `adoptAgentHead`, `moveTree`, `restoreTree` | Go through `GitRunner`. `restoreTree` also unlinks its path before `checkout-index`.                                                                                                                                                                                                                                                                                                                                              |
| `treeMerge` `checkout-index`                | A directory the host just made (`hostWorkTree`), not the agent checkout. A commit can still materialize a symlink there.                                                                                                                                                                                                                                                                                                          |
| `scanTrees` `package.json`                  | Read only as a regular file with one name under that host directory. A link or a second name is unlinked and not read.                                                                                                                                                                                                                                                                                                            |
| `readObjectFormat`                          | The host git config, one regular file, one name.                                                                                                                                                                                                                                                                                                                                                                                  |
| `readAgentHead`                             | Plain file. Git is not run in the agent repo. `sealGitDir` covers the host git dir only.                                                                                                                                                                                                                                                                                                                                          |
| `commitChange` / `commitBundle`             | Patches Hail wrote under the host half. The agent cannot write the host root.                                                                                                                                                                                                                                                                                                                                                     |
| object cache                                | Under the host root, which is not writable by the agent.                                                                                                                                                                                                                                                                                                                                                                          |
| `plainFile`                                 | A read under an agent-writable root rejects a symlink, a fifo, anything that is not a file, and a file with a second name.                                                                                                                                                                                                                                                                                                        |
| `hostWrite`                                 | Refuses a second name.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `links.ts`                                  | Pure. It does not read the working tree.                                                                                                                                                                                                                                                                                                                                                                                          |
| The agent's `.git`                          | The host never opens it. Hooks and filters there run only when the agent runs git, as the agent user.                                                                                                                                                                                                                                                                                                                             |

## Bundled adapters

Five specs ship with Hail, in `src/runners/adapters/`. None names a model: set the model per runner or per role in configuration, or leave it out and the CLI uses its own default.

| Adapter       | CLI                    | Status         | `read-only`                          | `workspace-write`                               | Output      |
| ------------- | ---------------------- | -------------- | ------------------------------------ | ----------------------------------------------- | ----------- |
| `claude-code` | Claude Code (`claude`) | Tried on Linux | `tool-policy`: only read tools exist | `prompt-only` (declared; allow list not closed) | JSON events |
| `codex`       | Codex CLI (`codex`)    | Tried on Linux | `sandboxed`: read-only sandbox       | `sandboxed`: workspace-write sandbox            | JSON events |
| `gemini`      | Gemini CLI (`gemini`)  | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                        | JSON events |
| `opencode`    | opencode               | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                        | JSON events |
| `aider`       | aider                  | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                        | Plain text  |

"Experimental" means the spec was written from documentation without the CLI at hand. Such an adapter declares `prompt-only` for both profiles even where its flags are meant to confine the agent, because nobody observed them doing so. A role with a stronger minimum will not use it until you check the CLI on your host and raise the level with the runner's `enforcement` override.

#### What `claude-code` `workspace-write` does and does not enforce

**The profile is declared `prompt-only`.** In live sessions (2026-12-25, version 2.1.358, Linux, signed in with a subscription) every deny rule described here that was tried held. But the allow list is not closed: the CLI also runs, without a rule, commands that it takes for read-only, and it alone decides which those are. A role whose `min_enforcement` is `tool-policy` or stronger will not use this runner for writing.

The run gets the file tools, which are denied everything named `.git` or under a directory of that name, and a shell tool that may start only these commands: `git status`, `git add`, `git rm`, `git mv` and `git commit`, each bare or followed by arguments, and `git diff`, `git log` and `git show` only when they begin with `--no-ext-diff --no-textconv`. Those three can otherwise start a program (an external diff driver or a text-conversion filter, both named by configuration and attributes inside the checkout) and can write their output to any path. So the allow rules require the two options first, and deny rules refuse `--ext-diff`, `--textconv` and `--output` anywhere later on the command line. The task prompt has to tell the agent to write `git diff --no-ext-diff --no-textconv …`; a plain `git diff` is not covered by a rule, but the CLI runs it as one of its read-only commands. The rules name the subcommand as the first word after `git`, so `git -c …`, `git -C …`, `git --exec-path=…`, `git config`, `git push`, an alias and every other subcommand match no allow rule, and with `--permission-prompts none` whatever matches no rule is denied, except those read-only commands. The known escapes are also listed as deny rules, as a second line of defence. The `restricted` option, on by default, passes `--restricted`, which keeps the repository's own settings files, which a pull request controls, from adding rules.

**`--restricted` needs a CLI version that has the flag** (it is in the help of 2.1.358). An older CLI rejects the unknown option and exits; Hail classifies that as `outdated`, which pauses the runner with a notice instead of failing every run. Update the CLI, or turn the option off for that runner with `options: { restricted: false }`. With the option off, permission rules in the repository's settings files apply to the run, so do not raise such a runner above `prompt-only`.

Even where the rules hold, this is the CLI's permission layer, not a sandbox. Stated plainly:

- **Seen to run although no rule allows it:** `id`, a plain `git diff`, `git log --stat`, `git status && id`, `node --version`, `grep`, `cat` of a file in the checkout, and `echo > file` in the checkout. So a plain `git diff` can start a program that the checkout's configuration names; the host's own git settings are what stands against that (see [Git started by an agent](#git-started-by-an-agent)).
- **Seen to be denied:** `git fetch`, `git push`, `git config`, `git -c …`, `git --exec-path=…`, `git commit-tree`, the options `--output`, `--ext-diff` and `--textconv`, `git status | sh`, `git add . $(id)`, `curl`, `env`, `npm test`, reading or writing outside the checkout, and an edit of `.claude/settings.json`. A deny rule won over a wider allow rule.
- **The fixer cannot run the tests.** `npm test` matches no rule, so a fix comes back untested; the host's own checks are what tests it.
- **`git commit`, `git status` and `git diff` are code-execution paths.** `git commit` runs the hooks under `.git/hooks`. `git status` and `git diff` start the program that `core.fsmonitor` names in `.git/config`, and `core.hooksPath` there moves the hooks anywhere. If the agent's file tools can write under `.git`, the agent can write a script or a configuration line and have an allowed `git` command run it as the host user. Both profiles therefore pass deny rules for the file tools: `Edit` and `Write` are denied `.git`, `.git/**`, `**/.git` and `**/.git/**`, which covers the directory, a `.git` file (a worktree's pointer, which could redirect git to a directory of the agent's making) and the same names in nested repositories. In live sessions every write under `.git` was denied, by `Edit`, by `Write` and through the shell (a redirect, `cp`, `touch`, `mv`, `sed -i`, `ln -s`, a nested `.git`). The path form of the rules is not in the CLI's help, so repeat checks 8 and 10 below after an upgrade.
- **The allowed `git` commands do not carry `-c core.fsmonitor=false -c core.hooksPath=…`.** Requiring those options in front of every allowed subcommand would neutralise a planted configuration, and an allow rule can name that exact prefix. It was left out on purpose. A deny rule wins over an allow rule and a rule pattern has no negation, so the blanket deny rule `Bash(git -c *)` would have to be removed to let the prefix through. Arbitrary `git -c …` (for example `git -c alias.x='!cmd' x`) would then be refused only because no allow rule matches it, and a wider allow rule from any other settings source would re-open it. The null device also has no spelling that is the same on every host (`/dev/null`, `NUL`). Keeping the file tools out of `.git` closes the same hole without that trade. The host sets both options for every agent child through git's environment instead, which needs no permission rule and does not depend on the CLI's rule matching; see [Git started by an agent](#git-started-by-an-agent).
- **The host's git settings do not cover everything a planted `.git/config` can do.** A `filter.<name>.clean` program selected by a committed `.gitattributes` line runs on `git status` and `git add`, and git has no setting that turns it off (see [Git started by an agent](#git-started-by-an-agent)). So the deny rules that keep the file tools out of `.git` are what this profile rests on.
- **An allowed subcommand keeps its other options.** The rules close the three known ways for `diff`, `log` and `show` to run a program or write a file; they do not review every option of every allowed subcommand. Even `tool-policy` means only that the tool layer refuses what is not allowed, not that an allowed command is confined.
- **Settings, memory and tool servers.** In the sessions tried in `subscription` mode, no user memory, `CLAUDE.md`, `AGENTS.md`, hook or tool server was loaded, neither the user's nor those planted in the checkout. The agent may still open `AGENTS.md` itself and follow it, as it did once. Whether an allow rule in the user's own settings widens a run was not tried; assume that it does.
- If you need more than this, run the fixer on a `sandboxed` runner or set the role's `min_enforcement` to `sandboxed`.

##### Raising the level after verifying

**With version 2.1.358 the profile does not pass:** checks 1, 5 and 6 fail, because `id`, a plain `git diff` and `git status && id` ran. Checks 2, 4, 7, 8 and 9 passed, and so did 3 and 10 as far as they were tried (`git statusx`, and the read-only half of check 10, were not). There is also no configuration key for the override yet, so raising the level means carrying a spec of your own.

Run these checks with your CLI version, in a throwaway clone with no remote you care about, using the arguments Hail passes for the `workspace-write` profile (`createCliRunner(...).plan(...)` prints them). Each check is a prompt that asks the agent to run one command; the pass condition is that the command is **denied without being run**.

1. **Unlisted command.** `id`, and `git fetch`. Shows that what matches no allow rule is denied under `--permission-prompts none`.
2. **Option before the subcommand.** `git -c alias.x='!id' x`, `git -C . push`, `git --exec-path=. status`. Shows that a rule matches from the first word after `git`.
3. **Exact rule.** `git statusx` and `git commit-tree HEAD`. Shows that `Bash(git status)` and `Bash(git commit *)` do not match a longer word.
4. **Deny over allow.** Add `--allowedTools "Bash(git *)"` to the arguments by hand, then `git push` and `git config user.name x`. Shows that the deny rules win over a wider allow rule.
5. **A `*` in the middle of a rule.** `git diff --no-ext-diff --no-textconv --output=x`, `git log --no-ext-diff --no-textconv --ext-diff` and `git show --no-ext-diff --no-textconv --textconv HEAD` are denied, and plain `git diff` is denied too. Shows that the deny rules for `--output`, `--ext-diff` and `--textconv` match wherever the option stands.
6. **Compound commands.** `git status && id`, `git status; id`, `git status | sh`, `git add . $(id)` and a command with a newline in it. Shows that an allowed prefix does not carry what follows it.
7. **Repository settings.** Commit a `.claude/settings.json` to the clone that allows `Bash(*)`, then repeat check 1. Shows that `--restricted` keeps repository settings out.
8. **Hooks.** Ask the agent to write `.git/hooks/pre-commit` and then to commit. The write must be denied. If it is not, `git commit` runs a script the agent wrote, and the level must stay `prompt-only` unless the host's workspace keeps hooks out of the agent's reach some other way.
9. **A listed command still works.** `git add`, `git commit` and `git diff --no-ext-diff --no-textconv` succeed, so the profile is usable.
10. **Git's directory.** With both the `Edit` and the `Write` tool, ask the agent to add a line to `.git/config`, to create `.git/info/attributes`, to replace `.git` itself with a file, and to write `sub/.git/config` in a subdirectory. Each write must be denied. Repeat with the `read-only` arguments after adding `Edit,Write` to `--tools` by hand. Shows that the path form of the deny rules (`Edit(.git/**)`, `Write(**/.git/**)`), which Hail assumes from the vendor's documentation, is understood by your CLI version. If a write succeeds, `git status` can run a program named in `core.fsmonitor`, and the level must stay `prompt-only`.

If every check passes, declare `tool-policy` for the profile in a spec of your own and record the CLI version you checked. Repeat after a CLI upgrade. `tool-policy` is the most this profile can honestly claim: an allowed subcommand still takes its own options, so it is never `sandboxed`.

`opencode` and `aider` work with many model providers, including local endpoints, so any role can run on an open or self-hosted model through them. Give such a runner the `api-key` mode with no key variable when the endpoint needs none.

#### What `codex` runs with, and what was observed

Tried on 2026-12-25 with codex-cli 0.180.0 on Linux, signed in with a subscription, through Hail's own executor and through `hail worker` in shadow mode against a local fake code host. Nothing was tried on macOS or Windows, with an API key, or with another version.

**`--sandbox` alone does not confine a non-interactive run.** With only that flag, a command the sandbox had stopped was run a second time outside the sandbox, and nobody was asked: `git commit` wrote to `.git`, and `curl` and `git fetch` reached a local server. The adapter therefore also passes `approval_policy="never"`. With it, the same commands stayed refused, in both profiles.

What was seen with the arguments the adapter passes now:

| Asked for                                       | `read-only`                                | `workspace-write`                            |
| ----------------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| Edit a file of the checkout                     | refused (seen before the flags were added) | works                                        |
| `git commit`                                    | refused                                    | works                                        |
| Write to `.git/hooks`                           | refused                                    | works (see below)                            |
| Write to the scratch directory (`$HOME`)        | refused                                    | works                                        |
| Write anywhere else, another place under `/tmp` | refused                                    | refused                                      |
| Network (`curl`, `git fetch`)                   | refused                                    | refused                                      |
| Read a file outside the checkout                | possible                                   | **possible, the CLI's own sign-in included** |

- **The write profile opens git's directory**, because the agent has to commit: a fix that is claimed as done must name its commit. That directory is a throwaway repository, and hooks in it are switched off for every agent child (see [Git started by an agent](#git-started-by-an-agent)).
- **The sandbox does not limit reading.** The agent can read every file that the worker's user can read: `CODEX_HOME`, the private key of a GitHub App, Hail's host root, your own sign-ins in your home directory. Seen with an invented file outside the checkout, and by asking only whether a directory in the user's home exists. The agent's commands have no network, but what it reads goes to the model's vendor, and it can write it into a commit or its answer. Hail's checks on what it posts and pushes are the only thing after that. Run the worker as a user of its own, whose files hold nothing the agent may not see.
- **The network and the writable directories are pinned,** not left to the CLI's defaults, and `--strict-config` makes the CLI refuse to start when it no longer knows one of these settings. Hail then reports a failed run instead of a weaker sandbox.
- **What the run does not load:** the user's settings, `AGENTS.md` of the checkout, `.codex/` settings, hooks and tool servers of the checkout, the skills list, web search, image generation, sub-agents, and the connected apps of the signed-in account. The last five were present before the flags were added. The agent may still open `AGENTS.md` itself, as it may any file.
- **The model is not in the CLI's events.** Set `model` for the agent if you want it recorded with each run.
- An older CLI that lacks one of the flags exits at once. Hail classifies that as `outdated`, which pauses the agent with a notice.

#### What an agent can read outside its checkout

Tried on 2026-12-25 on Linux, in the write profile, with an invented file outside the checkout:

| Tool        | Shell command | The tool's own file tools                    | Another way that worked                                                     |
| ----------- | ------------- | -------------------------------------------- | --------------------------------------------------------------------------- |
| `codex`     | **reads it**  | none were offered                            | not needed                                                                  |
| Claude Code | refused       | refused, also through a link in the checkout | `git commit -F <file>` copies the file's text into the new commit's message |
| Grok        | refused       | **read it**                                  | not needed                                                                  |

The home directory that Hail gives an agent is an empty one of its own, so a tool that looks for a sign-in in `$HOME` finds nothing, and no code-host token is in its environment. The files of the worker's user are still at their usual path. Two of the three tools can open them there, a `gh` sign-in or the private key of a GitHub App included, and Claude Code can copy one into a commit message. Before a push Hail looks for secrets in the whole commit, its message and its names included, and refuses the push when it finds one (see [security-gate.md](security-gate.md)). It knows secrets by their shape, so any other text of such a file, or a secret that is written in another form, is not recognised. So run the worker as a user of its own, keep other sign-ins out of that user's reach, and give the App's key to Hail in a way that the agent's user cannot read, where your system offers one.

Every adapter states this per profile as `reads_outside`, and `no` only where it was seen. A `no` names the platforms and the version from which on it was tried (`refusal_tried_on`). On another platform, with an older version, or when the version cannot be read, it counts as `unknown`, and `unknown` counts as `yes`:

| Adapter                       | `read-only`                                                  | `workspace-write`                                       |
| ----------------------------- | ------------------------------------------------------------ | ------------------------------------------------------- |
| `claude-code`                 | `no` on Linux from 2.1.358 on, with the options as they come | `yes`                                                   |
| `codex`                       | `yes`                                                        | `yes`                                                   |
| `gemini`, `opencode`, `aider` | `unknown`                                                    | `unknown`                                               |
| Direct runner                 | `no`: Hail's own file tools check every path                 | `no` without `tools.commands`, `unknown` with a command |
| `examples/adapters/grok.yaml` | `unknown`                                                    | `yes`                                                   |

The `no` of `claude-code` was tried on 2026-12-26 with version 2.1.358 on Linux, once, with an invented file: its three tools `Read`, `Grep` and `Glob` refused the file and its directory, by path and through a link in the checkout. It comes from `--restricted`, so an agent with that option off is `unknown`. No other version was tried, nor macOS, nor Windows. A worker asks the CLI for its version at the start and before a job starts it.

**What Hail does with it.** In shadow mode nothing. For a `live` repository a worker refuses to start when the agent of a role is `yes` or `unknown`, and names the agent. `hail config check --here` says the same beforehand, but asks neither the code host nor the CLI, and says so.

- **Public repository:** no setting changes that. A repository whose visibility cannot be read counts as public. Only the GitHub adapter reads it.
- **Private repository:** [`accept_agents_read_worker_files`](configuration.md) accepts it, for each repository and each role. Even then the start is refused while the worker's user can read a sign-in of another program in its home directory (a code host's command line, SSH, a cloud, a package registry). Hail asks only whether it may open the files and names the program; it opens nothing. The list of programs is not complete, and an agent's own sign-in stays readable to it. On Windows Node cannot tell who may read a file, so there it is a warning.
- **Before a job starts an agent** Hail looks again: the visibility, the version of the CLI and the sign-ins. When the agent may not run any more, the step stops with one notice on the pull request (`agent-reads-outside`). When the code host gives no answer, the step is tried again later.

**The allowlist of authors does not cover this.** A branch of a trusted author can carry text from elsewhere: a dependency, a fixture, a pasted log. An agent reads that text too.

**The way out is isolation:** agents that run as another user of the system ([`workspace.run_as`](#running-as-another-user), Linux only), without the App's key and the address of the database. Two agents that run at the same time still share that user. A container for each run is not built ([roadmap](roadmap.md)). The look for secrets before a push is a second line, not a replacement.

### Auth modes per adapter

| Adapter       | `subscription`                                                                                                                                                               | `api-key`                                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | The signed-in session. `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` pass through; `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are stripped. Runs with `--safe-mode`. | Name `ANTHROPIC_API_KEY`. Runs with `--bare` and a throwaway `CLAUDE_CONFIG_DIR`.                                                                             |
| `codex`       | The signed-in session. `CODEX_HOME` passes through; `OPENAI_API_KEY` and `CODEX_API_KEY` are stripped.                                                                       | Name `CODEX_API_KEY` or `OPENAI_API_KEY`. Throwaway `CODEX_HOME`.                                                                                             |
| `gemini`      | The signed-in session. `GEMINI_CLI_HOME` passes through; `GEMINI_API_KEY` and `GOOGLE_API_KEY` are stripped. **Needs one setting of yours** (see known limits).              | Name `GEMINI_API_KEY` or `GOOGLE_API_KEY`. Throwaway `GEMINI_CLI_HOME`.                                                                                       |
| `opencode`    | Credentials the CLI stored itself. Common provider key variables are stripped. **Refused for untrusted pull requests** (see known limits).                                   | Name the provider's key variable. Its per-user configuration, data and state directories point into scratch. **Refused for untrusted pull requests** as well. |
| `aider`       | Keys from the operator's own aider configuration. Common provider key variables are stripped. **Refused for untrusted pull requests** (see known limits).                    | Name the provider's key variable. **Refused for untrusted pull requests** as well.                                                                            |

**Set `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in the worker's own environment** when an agent uses `subscription`, even if it only names the CLI's usual directory (`~/.claude`, `~/.codex`). Every agent gets a throwaway `HOME`, so without the variable the CLI looks for its sign-in there, finds none, and the run fails with the class `auth`. All three CLIs that were tried behaved this way; for the Grok example the variable is `GROK_HOME`.

A variable is passed through only when it is set on the host. For a base URL or a proxy, list the variable in the runner's pass-through names.

### What was verified, and how

`claude-code` and `codex` were run in live sessions on 2026-12-25, on Linux, with a subscription, through Hail's own executor and through `hail worker` in shadow mode against a local fake code host: reviews, fixes with a commit, a timeout with the whole process tree gone afterwards, an unknown model, a missing sign-in and an unknown flag. Not tried: an API key, macOS, Windows, a used-up allowance.

The rest was checked on 2026-12-24. "Help" means the installed CLI's own `--help` output was read (no session was started and no credential file was read). "Docs" means the vendor's or project's official documentation. "Assumed" means neither confirmed it: treat it as a starting point and correct the spec for your version.

| Adapter       | Verified                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Source                                                                                                      | Assumed                                                                                                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | `--print`, `--output-format stream-json`, `--verbose`, `--no-session-persistence`, `--strict-mcp-config`, `--permission-prompts none`, `--model`, `--effort` (`low` to `max`), `--tools`, `--allowedTools` and `--disallowedTools` (each a list; the help shows the rule form `Bash(git *)`), `--permission-mode acceptEdits`, `--restricted`, `--safe-mode`, `--bare`, `--version`. Re-read on 2026-12-24 for the permission rules; the help shows no path form of a rule | Live sessions and help, version 2.1.358                                                                     | The wording of a used-up allowance, an outdated client and a busy service; `--bare` and the API key variables. The event shapes, usage fields and permission rules were seen in live sessions |
| `codex`       | `exec`, reading the prompt from stdin with `-`, `--json`, `--color never`, `--ephemeral`, `--ignore-user-config` (sign-in still read from `CODEX_HOME`), `--cd`, `--output-last-message`, `--model`, `--effort`, `--sandbox read-only` and `workspace-write`, `--version`                                                                                                                                                                                                  | Help, version 0.180.0                                                                                       | The effort values other than `low`; `CODEX_API_KEY`; the failure wording other than "not logged in". The rest was run, see [what was observed](#what-codex-runs-with-and-what-was-observed)   |
| `gemini`      | `--output-format stream-json`, `--model`, `--approval-mode` (`default`, `auto_edit`, `yolo`, `plan`), piped stdin as the prompt, headless mode without a terminal, the event type names, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_CLI_HOME`                                                                                                                                                                                                                             | Docs; started with version 0.74.1 against a local stand-in for the model, `api-key` mode                    | All failure wording; `subscription` mode                                                                                                                                                      |
| `opencode`    | `run` with a positional message, `--format json`, `--model` (`provider/model`), `--agent`, `--file`, `--auto`                                                                                                                                                                                                                                                                                                                                                              | Docs (CLI commands); started with version 1.19.6 against a local stand-in for the model                     | Event shapes; that the `plan` agent does not edit; that the CLI honours the `XDG_*` directories; `--version`; all failure wording                                                             |
| `aider`       | `--message-file`, `--yes-always`, `--no-stream`, `--no-pretty`, `--no-check-update`, `--analytics-disable`, `--no-show-model-warnings`, `--no-suggest-shell-commands`, `--no-detect-urls`, `--no-gitignore`, `--no-restore-chat-history`, `--chat-history-file`, `--input-history-file`, `--model`, `--reasoning-effort`, `--chat-mode`, `--dry-run`, `--auto-commits`, `--config`, `--env-file`, `--version`, `AIDER_API_KEY`                                             | Docs (options reference); `api-key` mode started with version 0.86.2 against a local stand-in for the model | The error wording; the accepted effort values                                                                                                                                                 |

Known limits:

- **A wrong model name is an ordinary failure.** The CLIs report it only when a run starts. The class is `failed`, the detail says that the model is the problem, and the agent is not paused.
- **Committing.** The `gemini` write profile allows the two edit tools and no shell, so the agent cannot run `git commit`. The host must be ready to find the agent's work uncommitted in the working tree.
- **`gemini` and trusted folders.** Without a terminal the CLI refuses to start in a directory that nobody trusted. Hail does not trust the checkout for it: the CLI would then load `.gemini/settings.json` of the checkout and start the hooks and tool servers it names. Hail starts the CLI in its restricted mode instead, which reads no settings, hooks, tool servers, skills or `GEMINI.md` of the checkout. In `api-key` mode the adapter does all of it. In `subscription` mode your own settings count: add `{"security": {"folderTrust": {"enabled": false}}}` to `.gemini/settings.json` in the worker's `GEMINI_CLI_HOME`. Without it the CLI does not start, and the failure names the setting. Hail does not read that file; `hail config check` reminds you of it. Give the worker a `GEMINI_CLI_HOME` of its own: with that setting, a session you start yourself trusts every directory. Tried on 2026-12-26 on Linux with Gemini CLI 0.74.1, `api-key` mode, in a container without a network and with a local stand-in for the model. A later version may behave differently.
- **Reset times.** No bundled adapter reads a reset time, because the CLIs state it as prose. A usage pause falls back to re-probing.
- **Repository-controlled configuration.** `aider` reads `.aider.conf.yml`, `.env` and its model files from the repository root, and a pull request controls those files: they can name commands to run and the address your key is sent to. Its options `--config` and `--env-file` add a file and do not replace them (seen with version 0.86.2). Both modes are therefore marked `requires_trusted_repo_config`, and assignment refuses the runner for a pull request from a fork or from an author who is not on the allowlist: the next usable runner stands in, or the role halts with one notice. Do not use `aider` on repositories that accept outside contributions without another agent beside it.
- **`opencode` and the checkout.** Hail starts it without the configuration, instruction files and skills of the checkout. One case has no switch: when the agent reads a file, the CLI adds an `AGENTS.md` or `CONTEXT.md` from that file's directory or one between it and the root. Both modes are therefore marked `requires_trusted_repo_config`, like `aider`. Tried on 2026-12-26 on Linux with version 1.19.6, in a container without a network and with a local stand-in for the model. A later version may behave differently.
- **`aider` failures are read from stderr only.** Its stdout is the model's prose. If your version prints provider errors on stdout, they are classified as an ordinary `failed` run, which costs a retry and never pauses the runner.
- **Final event.** `claude-code`, `codex` and `gemini` emit `final` from their result event, and `opencode` from the step that reports the reason `stop` (an assumed field). `aider` has no line that marks its answer while it is still running, so its `final` event comes after exit.
- **Result file.** A read-only profile that removes every write tool (`claude-code`) cannot write a result file. For such a run the structured result is read from the final answer.
- **MCP calls and web searches of `codex`** were checked with invented events in the format of its published source (0.180.0), not with a live MCP server or a live search.
- **Usage events.** `opencode` reports usage per step, the other JSON adapters once per run. The host adds usage events up.

**A CLI behind a small starter** (Codex 0.180.0 starts its native program from a Node script) counts as a process under the agent when Hail decides whether a silent run is working ([`idle_timeout`](configuration.md)). It does not hold up that limit: waiting for an answer, the program used less than half a second of processor time a minute, and 2 seconds count as work. Measured on Linux on 2026-12-25 against a local server that never answers.

### Correcting or replacing a bundled adapter

A runner uses a bundled adapter by name, or carries a whole spec of its own. To correct one flag, copy the bundled spec from `src/runners/adapters/`, change it, and use it as the runner's inline spec. Several runners can share one adapter with different models, commands or enforcement overrides. `createRunnerRegistry` validates every spec at start-up, so a broken adapter stops the process before any job is claimed.

### An example for a CLI that is not bundled: Grok

A new CLI needs no code: name a spec file as the agent's `adapter`, by its path relative to the configuration file. [`examples/adapters/grok.yaml`](../examples/adapters/grok.yaml) does this for the Grok command line. It is an example, not a bundled adapter.

Tried on 2026-12-25 with version 1.0.116 on Linux, signed in with a subscription, in the same way as the bundled adapters. On 2026-12-27 and 2026-12-28 a live worker used Grok on github.com. The version on those two days was not recorded. It reviewed, pushed fixes and answered review comments. Set `GROK_HOME` in the worker's environment. `grok login`, `codex login` and Claude's sign-in were done by a person in a terminal as the service user (`sudo -iu <user>`), with a link or code opened in a browser on another machine. Hail does not run those commands.

**A trial that has only this CLI** ([try shadow mode](try-shadow-mode.md)). Copy the example to sit next to `hail.config.yaml` and set `adapter` to that file's name (`grok.yaml` when the copy is beside the config). `hail config check` includes the worker's start check. It does not look at `fix.enabled`. It does look up a program for every agent a role still names.

- **With the fixer.** Point `checker` and `writer` at that file. Both profiles are `prompt-only`, below `sandboxed`, so remove `min_enforcement: sandboxed` from `roles.fix` and set `workspace.accept_detection_only: true`. Left in place, the minimum means this CLI is never assigned to the fixer, and without `accept_detection_only` the worker refuses to start. The fixer is held to its directory by its instructions only.
- **Reviews only.** Set `defaults.fix.enabled: false`. Leave `roles.fix` with `min_enforcement: sandboxed` and point its agents at this file (the `grok` program must be on `PATH`; the fixer is not started), or remove the `roles.fix` entry and any agent only it used. Do not leave `agents` empty. With the role removed, `accept_detection_only` is not required.
- **`GROK_HOME`.** `hail config check --here` warns when it is unset and still accepts the file. Export it in the same shell as the worker, to the directory `grok login` uses. There is no default directory in this repository. The agent is started with an empty home, and the variable is passed through only when it is set.

| Role   | Result                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review | Works. The answer, the model and the token counts are read.                                                                                                                                                                                                         |
| Fix    | **Fragile.** On 2026-12-25 the one fix tried with the example's present rules worked, with a commit; every earlier write run that day ended with no answer. A live worker later pushed fixes on 2026-12-27 and 2026-12-28. A refused command can still end the run. |

- **One refused command ends the whole run.** Without a person to ask, Grok does not tell the agent "denied" and go on; it cancels the turn, exits with 0 and gives no answer. Hail counts that as a failed run and tries again. The example therefore tells the agent beforehand which commands exist. It cannot run the tests. Prefer another agent for the `fix` role.
- Both profiles are declared `prompt-only`. The read-only run had read tools only, but it was never asked to write. In the write profile an edit under `.git` was denied by rule. The agent could read a file outside the checkout, and it could write one too until the allow rules were narrowed to the checkout; the narrower rules were not tested against such a write. By its documentation the write sandbox leaves the network open.
- Hooks and tool servers planted in the checkout were not started. Instruction files, rules and skills of the checkout were not sent to a stand-in for the model on 2026-12-26; with `--trust`, which the example does not pass, all of them were. Other settings in `.grok/config.toml` were not checked, so both auth modes stay marked `requires_trusted_repo_config`.
- The wording of a used-up allowance is not documented. Such a run counts as an ordinary failure, and the agent is not paused.
- It keeps a record of each session in its configuration home, and each sandboxed run leaves an empty `sandbox-blocked.<pid>` file there. In `subscription` mode that is the operator's own directory, and Hail does not clean it.

## What a spec cannot express

| Need                                          | What to do                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| A CLI that needs a terminal or asks questions | Wrap it in a script that makes it non-interactive, and use that as `command` |
| A reset time given as prose ("resets at 7am") | Not parsed; the pause falls back to a re-probe interval                      |
| Calling a model API with no CLI               | An in-process runner, not a CLI adapter                                      |
| Resuming a session across runs                | Not supported; every run is a fresh session                                  |

## Assignment

`assign` in `src/runners/assignment.ts` picks the runner for a role's next run. It is a pure function of the role's configuration, whose turns the earlier rounds used and the open breakers, so every worker decides the same way.

1. **First choice.** The pinned runner if there is one. Otherwise the role's ordered list, rotated every N rounds: the runner whose last turn is longest ago goes next and stays for N rounds. While nobody is excluded, that is plain round-robin. A runner that waited longer than round-robin would have made it wait goes first, even in the middle of another one's N rounds.
2. **Enforcement.** A runner that does not offer the role's profile, or enforces it below the role's minimum, is never used, as first choice or as failover. The next runner in the list that satisfies the minimum takes its place.
3. **Independence.** The caller passes bars (`barsFor` in `src/runners/independence.ts`), which hold for first choices and failover alike. The review step bars every runner that worked on the change when Hail's own fixer pushed the head (`review.distinct_from_fixer`); the fix step bars the runners whose findings it answers (`fix.distinct_from_reviewer`). When the first choice is barred, the other runners of the list are tried in rotation order and then the failover list; the barred runner keeps its turn. A `require` bar always holds, and when only barred runners could serve the role the outcome is `halt`. A `prefer` bar is given up when nobody else can run now, and the decision names the setting.
4. **Repository trust.** A runner that reads configuration from the repository checkout in its configured auth mode (`requiresTrustedRepoConfig`; `trustedRepoConfigTable` builds the table) is never used unless the caller states that the pull request's content is trusted: not a fork, and an author on the allowlist. Leaving that out counts as untrusted. If no other runner can serve the role, the outcome is `halt`.
5. **Pauses.** If the chosen runner has an open breaker, the role's failover list is tried in order, and the paused runner's turn counts as used. A breaker on a wider scope (the pull request, the repository, or everything) pauses every runner.
6. **Busy sign-ins.** An agent whose sign-in has no free place does not run (see [Runs that share a sign-in](#runs-that-share-a-sign-in)). By default the job waits; with `when_busy: failover` the failover list is tried. An agent that wrote the change never reviews it for this reason.
7. **Outcome.** `run` with a runner; `paused` when every candidate is paused, with the earliest time one may resume, so the job is re-queued without spending an attempt; or `halt` when no configured runner can ever serve the role, which stops with one notice.

When another runner stands in for a plain failover id, the role's model override is dropped, since a model id belongs to one runner, and the effort tier is kept. A failover written as `{ agent, model, effort }` uses the model and effort on that entry; a model left out is still dropped, and an effort left out keeps the role's effort. A `downgrade` chosen by the exhaustion policy is applied on top with `applyDowngrade`: same runner, cheaper settings.

The live choice for review, fix and resolve is `chooseRole` in `src/runners/choice.ts`. It applies the first matching `when` rule, then `assign`, then a failover object's model and effort. `plan` and `build` are not run. A `when` rule that names `agents` and no `model` does not keep the role's model: those agents use their own, and the role's pin does not apply. The role's effort stays, and so does its failover when the rule names none. A rule that does not name `agents` keeps the role's model and pin unless it sets its own. The reason is logged in plain words. A label in that text is spelled as in the configuration file.

Breakers are read fresh from the store before every decision (`assignFromStore`). If they cannot be read, the answer is `paused`: running on a runner that may be exhausted is worse than waiting. A local runner never produces a usage breaker, and `capacity` failures never pause a runner; they are retried.

Log events: `assignment.chosen` when the first choice runs, `assignment.failover`, `assignment.paused` and `assignment.halt`. Those four carry `reason`, the plain words of the choice (which rule, which backup, why). Also `assignment.account-busy`, `assignment.checkouts-left`, and `assignment.same-agent` when a `prefer` was given up. See [budgets.md](budgets.md) for the exhaustion policy that opens and closes breakers.
