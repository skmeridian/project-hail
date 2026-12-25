# Runners

Project Hail runs every AI role (review, fix, resolve) through a **runner**. A runner is either an agent CLI described by a declarative **adapter spec**, or an in-process runner that calls a model API directly (see the roadmap). This page covers CLI adapters (the spec format, the bundled adapters and what was verified about each, and how to describe any other CLI) and how a role is assigned to a runner.

Hail is pre-alpha. The spec format, its interpreter, the bundled adapters, the registry and assignment are in the tree. The process host that starts a CLI is a separate module; until it lands nothing here launches an agent.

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

| Key            | Meaning                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| `command`      | The executable: a name on `PATH` or a path. An installation can override it per runner.                             |
| `version_args` | Arguments for a version probe that starts no session. Used by health checks.                                        |
| `local`        | `true` for a CLI that only talks to a local endpoint. No usage breaker applies to a local runner.                   |
| `effort_map`   | Maps Hail's effort ladder (`low`, `medium`, `high`, `max`) to the CLI's own values. Unlisted values pass through.   |
| `prompt`       | `via: stdin`, `file` or `arg`. Prefer `stdin` or `file`; `arg` is bounded by the operating system's argument limit. |
| `files`        | Files written under the per-run scratch directory before the start, referenced as `{file:<name>}`.                  |
| `args`         | The argument list, as groups (below).                                                                               |
| `options`      | Named switches a runner can turn on or off (below).                                                                 |
| `profiles`     | `read-only` and `workspace-write`: arguments, fixed environment and the **enforcement** the CLI really provides.    |
| `auth`         | The two auth modes (below).                                                                                         |
| `output`       | How to read the output (below).                                                                                     |
| `failures`     | Ordered failure rules (below).                                                                                      |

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
- **Nothing in the tree passes these three values yet.** There is no worker composition that builds the executor, and the configuration file has no keys for them.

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

Each mode may add `args`, extra `inherit` names and fixed `set` values. A fixed value may use `{scratch}` or `{scratch:<path>}` to point the CLI at a per-run directory. The plan lists only adapter-specific variables; the process host adds its base allowlist and nothing else. Values of variables never appear in a spec, a plan or a log, only their names.

### Output

`format: jsonl` reads one JSON event per stdout line; `format: text` treats every stdout line as text.

An event rule has `when` (conditions on the event), optionally `each` (a path to an array, with `item` conditions on each element), `emit` and `fields`. Every matching rule emits, so one event can yield both `usage` and `final`. A line no rule matches becomes `raw`.

| `emit`        | Fields                                                                 |
| ------------- | ---------------------------------------------------------------------- |
| `init`        | `model`                                                                |
| `text`        | `text`                                                                 |
| `thinking`    | `text`                                                                 |
| `tool`        | `id`, `name`, `input`                                                  |
| `tool-result` | `id`, `ok`, `output`                                                   |
| `usage`       | `inputTokens`, `outputTokens`, `cachedInputTokens`, `costUsd`, `turns` |
| `final`       | `text`, `isError`                                                      |
| `error`       | `text` (kept for failure classification)                               |
| `ignore`      | none                                                                   |

A field path is dotted keys and array indexes (`message.usage.input_tokens`). `a|b` tries alternatives in order. A leading `!` negates a boolean, and an absent field negates to true.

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
| `reset`            | Reads the provider's reset time: `pattern` (capture group 1) and `as: iso`, `epoch-seconds` or `epoch-ms` |

Keep patterns narrow. A wrong `usage-exhausted` pauses a healthy runner; a missed one costs one retry. Only the last 64 KiB of each stream is scanned. Three rules keep an agent's own words from pausing a runner:

- **Anchor every pattern to the start of a line (`^`).** An agent can quote "usage limit reached" in the middle of a sentence; it is much less likely to begin a line the way the CLI's own error does. Every bundled pattern is anchored, and the only text allowed between the line start and the phrase has a fixed shape: at most one timestamp (`12:00:00`, `[2026-12-24 12:00:00.123]`, `2026-12-24T12:00:00Z`) and at most one severity label (`error:`, `API Error:`, `fatal:`, `warn:`, `warning:`, or the bracketed form `[error]`), each followed by one space. There is no free prefix: a quote mark, a list bullet, indentation, a colour code or any other word before the phrase means no match. A CLI must therefore run with colour off. An error reported as an HTTP status with a JSON body is matched only when the status starts the line (optionally after `status`, `status code` or `unexpected status`) and the provider's error code appears as a quoted string inside the body.
- **Do not scan stdout of a plain-text CLI.** It is the model's prose. `stdout` is scanned only when a rule names it.
- **A run the host killed never opens a breaker.** For a run that hit the wall-clock or silence limit, the classifier refuses `usage-exhausted`, `auth` and `outdated` whatever the output says, and falls through to `capacity` or `failed`.

Anchoring narrows the match; it does not prove who wrote a line. An agent that prints a line beginning exactly like the CLI's error into a scanned stream can still be misread.

## Bundled adapters

Five specs ship with Hail, in `src/runners/adapters/`. None names a model: set the model per runner or per role in configuration, or leave it out and the CLI uses its own default.

| Adapter       | CLI                    | Status         | `read-only`                          | `workspace-write`                                     | Output      |
| ------------- | ---------------------- | -------------- | ------------------------------------ | ----------------------------------------------------- | ----------- |
| `claude-code` | Claude Code (`claude`) | Flags checked  | `tool-policy`: only read tools exist | `prompt-only` (declared; rules unverified, see below) | JSON events |
| `codex`       | Codex CLI (`codex`)    | Tried on Linux | `sandboxed`: read-only sandbox       | `sandboxed`: workspace-write sandbox                  | JSON events |
| `gemini`      | Gemini CLI (`gemini`)  | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                              | JSON events |
| `opencode`    | opencode               | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                              | JSON events |
| `aider`       | aider                  | Experimental   | `prompt-only` (declared)             | `prompt-only` (declared)                              | Plain text  |

"Experimental" means the spec was written from documentation without the CLI at hand. Such an adapter declares `prompt-only` for both profiles even where its flags are meant to confine the agent, because nobody observed them doing so. A role with a stronger minimum will not use it until you check the CLI on your host and raise the level with the runner's `enforcement` override.

#### What `claude-code` `workspace-write` does and does not enforce

**The profile is declared `prompt-only`.** The permission rules described here are passed to the CLI on every run, but nobody has watched them deny a command, so Hail does not rank them as enforcement. A role whose `min_enforcement` is `tool-policy` or stronger will not use this runner for writing until you verify the rules on your CLI version and raise the level yourself (see [raising the level](#raising-the-level-after-verifying)).

The run gets the file tools, which are denied everything named `.git` or under a directory of that name, and a shell tool that may start only these commands: `git status`, `git add`, `git rm`, `git mv` and `git commit`, each bare or followed by arguments, and `git diff`, `git log` and `git show` only when they begin with `--no-ext-diff --no-textconv`. Those three can otherwise start a program (an external diff driver or a text-conversion filter, both named by configuration and attributes inside the checkout) and can write their output to any path. So the allow rules require the two options first, and deny rules refuse `--ext-diff`, `--textconv` and `--output` anywhere later on the command line. The task prompt has to tell the agent to write `git diff --no-ext-diff --no-textconv …`; a plain `git diff` is denied. The rules name the subcommand as the first word after `git`, so `git -c …`, `git -C …`, `git --exec-path=…`, `git config`, `git push`, an alias and every other subcommand match no allow rule, and with `--permission-prompts none` whatever matches no rule is denied. The known escapes are also listed as deny rules, as a second line of defence. The `restricted` option, on by default, passes `--restricted`, which keeps the repository's own settings files, which a pull request controls, from adding rules.

**`--restricted` needs a CLI version that has the flag** (it is in the help of 2.1.358). An older CLI rejects the unknown option and exits; Hail classifies that as `outdated`, which pauses the runner with a notice instead of failing every run. Update the CLI, or turn the option off for that runner with `options: { restricted: false }`. With the option off, permission rules in the repository's settings files apply to the run, so do not raise such a runner above `prompt-only`.

Even where the rules hold, this is the CLI's permission layer, not a sandbox. Stated plainly:

- **Read in the CLI's help, not observed.** The flags and the rule syntax were checked against `claude --help`. No session was started, so nobody watched a rule deny a command. In particular, how a rule is matched against a compound shell command (`git add . && something`) is the CLI's behaviour and was not exercised here.
- **`git commit`, `git status` and `git diff` are code-execution paths.** `git commit` runs the hooks under `.git/hooks`. `git status` and `git diff` start the program that `core.fsmonitor` names in `.git/config`, and `core.hooksPath` there moves the hooks anywhere. If the agent's file tools can write under `.git`, the agent can write a script or a configuration line and have an allowed `git` command run it as the host user. Both profiles therefore pass deny rules for the file tools: `Edit` and `Write` are denied `.git`, `.git/**`, `**/.git` and `**/.git/**`, which covers the directory, a `.git` file (a worktree's pointer, which could redirect git to a directory of the agent's making) and the same names in nested repositories. **The form of these rules is assumed.** The CLI's help shows only `Bash(git *)` and a bare tool name as rule forms; the path form `Edit(pattern)` with gitignore-style patterns is taken from the vendor's published documentation, and no session was started to watch one deny a write. `--restricted` is separately documented to let only a person or the configured permission handler approve writes to git files, which under `--permission-prompts none` should mean a denial; nobody observed that either. This alone is a reason the profile is `prompt-only`, and checks 8 and 10 below must pass before you raise it.
- **The allowed `git` commands do not carry `-c core.fsmonitor=false -c core.hooksPath=…`.** Requiring those options in front of every allowed subcommand would neutralise a planted configuration, and an allow rule can name that exact prefix. It was left out on purpose. A deny rule wins over an allow rule and a rule pattern has no negation, so the blanket deny rule `Bash(git -c *)` would have to be removed to let the prefix through. Arbitrary `git -c …` (for example `git -c alias.x='!cmd' x`) would then be refused only because no allow rule matches it, and a wider allow rule from any other settings source would re-open it. The null device also has no spelling that is the same on every host (`/dev/null`, `NUL`). Keeping the file tools out of `.git` closes the same hole without that trade. The host sets both options for every agent child through git's environment instead, which needs no permission rule and does not depend on the CLI's rule matching; see [Git started by an agent](#git-started-by-an-agent).
- **The host's git settings do not cover everything a planted `.git/config` can do.** A `filter.<name>.clean` program selected by a committed `.gitattributes` line runs on `git status` and `git add`, and git has no setting that turns it off (see [Git started by an agent](#git-started-by-an-agent)). So the deny rules that keep the file tools out of `.git` are what this profile rests on, and they are assumed, not observed. This is one more reason the profile is `prompt-only`.
- **An allowed subcommand keeps its other options.** The rules close the three known ways for `diff`, `log` and `show` to run a program or write a file; they do not review every option of every allowed subcommand. Even `tool-policy` means only that the tool layer refuses what is not allowed, not that an allowed command is confined.
- **The operator's own settings still apply in `subscription` mode.** A user-level allow rule on the host widens what the agent may run. `api-key` mode uses a throwaway configuration home.
- If you need more than this, run the fixer on a `sandboxed` runner or set the role's `min_enforcement` to `sandboxed`.

##### Raising the level after verifying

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

If every check passes, set `enforcement: { workspace-write: tool-policy }` on that runner and record the CLI version you checked. Repeat after a CLI upgrade. `tool-policy` is the most this profile can honestly claim: an allowed subcommand still takes its own options, so it is never `sandboxed`.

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

The home directory that Hail gives an agent is an empty one of its own, so a tool that looks for a sign-in in `$HOME` finds nothing, and no code-host token is in its environment. The files of the worker's user are still at their usual path. Two of the three tools can open them there, a `gh` sign-in or the private key of a GitHub App included, and Claude Code can copy one into a commit message. Hail looks for secrets in what a commit changes, not in its message (see [security-gate.md](security-gate.md)). So run the worker as a user of its own, keep other sign-ins out of that user's reach, and give the App's key to Hail in a way that the agent's user cannot read, where your system offers one.

### Auth modes per adapter

| Adapter       | `subscription`                                                                                                                                                               | `api-key`                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `claude-code` | The signed-in session. `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` pass through; `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are stripped. Runs with `--safe-mode`. | Name `ANTHROPIC_API_KEY`. Runs with `--bare` and a throwaway `CLAUDE_CONFIG_DIR`.                            |
| `codex`       | The signed-in session. `CODEX_HOME` passes through; `OPENAI_API_KEY` and `CODEX_API_KEY` are stripped.                                                                       | Name `CODEX_API_KEY` or `OPENAI_API_KEY`. Throwaway `CODEX_HOME`.                                            |
| `gemini`      | The signed-in session. `GEMINI_CLI_HOME` passes through; `GEMINI_API_KEY` and `GOOGLE_API_KEY` are stripped.                                                                 | Name `GEMINI_API_KEY` or `GOOGLE_API_KEY`. Throwaway `GEMINI_CLI_HOME`.                                      |
| `opencode`    | Credentials the CLI stored itself. Common provider key variables are stripped.                                                                                               | Name the provider's key variable. Its per-user configuration, data and state directories point into scratch. |
| `aider`       | Keys from the operator's own aider configuration. Common provider key variables are stripped. **Refused for untrusted pull requests** (see known limits).                    | Name the provider's key variable. Configuration and `.env` are read from empty files in scratch.             |

A variable is passed through only when it is set on the host. For a base URL or a proxy, list the variable in the runner's pass-through names.

### What was verified, and how

Checked on 2026-12-24. "Help" means the installed CLI's own `--help` output was read (no session was started and no credential file was read). "Docs" means the vendor's or project's official documentation. "Assumed" means neither confirmed it: treat it as a starting point and correct the spec for your version.

| Adapter       | Verified                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Source                                        | Assumed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | `--print`, `--output-format stream-json`, `--verbose`, `--no-session-persistence`, `--strict-mcp-config`, `--permission-prompts none`, `--model`, `--effort` (`low` to `max`), `--tools`, `--allowedTools` and `--disallowedTools` (each a list; the help shows the rule form `Bash(git *)`), `--permission-mode acceptEdits`, `--restricted`, `--safe-mode`, `--bare`, `--version`. Re-read on 2026-12-24 for the permission rules; the help shows no path form of a rule | Help, version 2.1.358                         | That `stream-json` needs `--verbose` in print mode; the event shapes; the usage field names; all failure wording; the names of the environment variables; that an exact rule (`Bash(git status)`) and a rule with `*` directly after a word (`Bash(git --exec-path*)`) match as written; how rules treat compound commands; that a `*` in the middle of a rule matches any text; that a deny rule wins over an allow rule; that `--restricted` combines with `--safe-mode` and `--bare`; that a rule may take the path form `Edit(.git/**)` / `Write(**/.git/**)` with gitignore-style patterns (assumed from the vendor's documentation; not in the help), and that such a deny rule stops both file tools |
| `codex`       | `exec`, reading the prompt from stdin with `-`, `--json`, `--color never`, `--ephemeral`, `--ignore-user-config` (sign-in still read from `CODEX_HOME`), `--cd`, `--output-last-message`, `--model`, `--effort`, `--sandbox read-only` and `workspace-write`, `--version`                                                                                                                                                                                                  | Help, version 0.180.0                         | The effort values other than `low`; `CODEX_API_KEY`; the failure wording other than "not logged in". The rest was run, see [what was observed](#what-codex-runs-with-and-what-was-observed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `gemini`      | `--output-format stream-json`, `--model`, `--approval-mode` (`default`, `auto_edit`, `yolo`, `plan`), piped stdin as the prompt, headless mode without a terminal, the event type names, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_CLI_HOME`                                                                                                                                                                                                                             | Docs (CLI reference, headless, configuration) | Event field names; that a tool call needing approval is refused when headless; all failure wording                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `opencode`    | `run` with a positional message, `--format json`, `--model` (`provider/model`), `--agent`, `--file`, `--auto`                                                                                                                                                                                                                                                                                                                                                              | Docs (CLI commands)                           | Event shapes; that the `plan` agent does not edit; that the CLI honours the `XDG_*` directories; `--version`; all failure wording                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `aider`       | `--message-file`, `--yes-always`, `--no-stream`, `--no-pretty`, `--no-check-update`, `--analytics-disable`, `--no-show-model-warnings`, `--no-suggest-shell-commands`, `--no-detect-urls`, `--no-gitignore`, `--no-restore-chat-history`, `--chat-history-file`, `--input-history-file`, `--model`, `--reasoning-effort`, `--chat-mode`, `--dry-run`, `--auto-commits`, `--config`, `--env-file`, `--version`, `AIDER_API_KEY`                                             | Docs (options reference)                      | That `--config` replaces the search for a repository configuration file; the error wording; the accepted effort values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Known limits:

- **Committing.** The `gemini` `auto_edit` mode may not let the agent run `git commit`. The host must be ready to find the agent's work uncommitted in the working tree.
- **Reset times.** No bundled adapter reads a reset time, because the CLIs state it as prose. A usage pause falls back to re-probing.
- **Repository-controlled configuration.** `aider` reads `.aider.conf.yml` and `.env` from the repository root, and a pull request controls those files. In `api-key` mode the adapter points both at empty files. In `subscription` mode it cannot, because the operator's keys come from the same mechanism. That mode is therefore marked `requires_trusted_repo_config`, and assignment refuses the runner for a pull request from a fork or from an author who is not on the allowlist: the next usable runner stands in, or the role halts with one notice. Use `api-key` mode for `aider` on repositories that accept outside contributions.
- **`aider` failures are read from stderr only.** Its stdout is the model's prose. If your version prints provider errors on stdout, they are classified as an ordinary `failed` run, which costs a retry and never pauses the runner.
- **Final event.** `claude-code`, `codex` and `gemini` emit `final` from their result event, and `opencode` from the step that reports the reason `stop` (an assumed field). `aider` has no line that marks its answer while it is still running, so its `final` event comes after exit.
- **Result file.** A read-only profile that removes every write tool (`claude-code`) cannot write a result file. For such a run the structured result is read from the final answer.
- **Usage events.** `opencode` reports usage per step, the other JSON adapters once per run. The host adds usage events up.

### Correcting or replacing a bundled adapter

A runner uses a bundled adapter by name, or carries a whole spec of its own. To correct one flag, copy the bundled spec from `src/runners/adapters/`, change it, and use it as the runner's inline spec. Several runners can share one adapter with different models, commands or enforcement overrides. `createRunnerRegistry` validates every spec at start-up, so a broken adapter stops the process before any job is claimed.

### An example for a CLI that is not bundled: Grok

A new CLI needs no code: name a spec file as the agent's `adapter`, by its path relative to the configuration file. [`examples/adapters/grok.yaml`](../examples/adapters/grok.yaml) does this for the Grok command line. It is an example, not a bundled adapter.

It is **written from documentation** (2026-12-25): the flags were compared with `grok --help` (version 1.0.116), the output format was taken from Grok's [documentation](https://docs.grok.com/build/cli/headless-scripting) and the user guide installed with the command, and no session was started. What that leaves open:

- Both profiles are declared `prompt-only`, although the arguments ask for read tools only and the CLI's own sandbox. Nobody has watched them hold.
- The wording of a used-up allowance is not documented. Such a run counts as an ordinary failure, and the agent is not paused.
- The CLI reads `.grok/config.toml` from the checkout, so both auth modes are marked `requires_trusted_repo_config`.
- It keeps a record of each session in its configuration home. In `subscription` mode that is the operator's own.

## What a spec cannot express

| Need                                          | What to do                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| A CLI that needs a terminal or asks questions | Wrap it in a script that makes it non-interactive, and use that as `command` |
| A reset time given as prose ("resets at 7am") | Not parsed; the pause falls back to a re-probe interval                      |
| Calling a model API with no CLI               | An in-process runner, not a CLI adapter                                      |
| Resuming a session across runs                | Not supported; every run is a fresh session                                  |

## Assignment

`assign` in `src/runners/assignment.ts` picks the runner for a role's next run. It is a pure function of the role's configuration, the pull request's round counter and the open breakers, so every worker decides the same way.

1. **First choice.** The pinned runner if there is one. Otherwise the role's ordered list, rotated every N rounds: rounds 1 to N use the first runner, the next N the second, and so on, wrapping.
2. **Enforcement.** A runner that does not offer the role's profile, or enforces it below the role's minimum, is never used, as first choice or as failover. The next runner in the list that satisfies the minimum takes its place.
3. **Exclusion.** The caller can exclude runners, as first choice and as failover. The review step excludes every runner that worked on the change when Hail's own fixer pushed the head (`review.distinct_from_fixer`). When only excluded runners could serve the role, the outcome is `halt`.
4. **Repository trust.** A runner that reads configuration from the repository checkout in its configured auth mode (`requiresTrustedRepoConfig`; `trustedRepoConfigTable` builds the table) is never used unless the caller states that the pull request's content is trusted: not a fork, and an author on the allowlist. Leaving that out counts as untrusted. If no other runner can serve the role, the outcome is `halt`.
5. **Pauses.** If the chosen runner has an open breaker, the role's failover list is tried in order. A breaker on a wider scope (the pull request, the repository, or everything) pauses every runner.
6. **Outcome.** `run` with a runner; `paused` when every candidate is paused, with the earliest time one may resume, so the job is re-queued without spending an attempt; or `halt` when no configured runner can ever serve the role, which stops with one notice.

When another runner stands in, the role's model override is dropped, since a model id belongs to one runner, and the effort tier is kept. A `downgrade` chosen by the exhaustion policy is applied on top with `applyDowngrade`: same runner, cheaper settings.

Breakers are read fresh from the store before every decision (`assignFromStore`). If they cannot be read, the answer is `paused`: running on a runner that may be exhausted is worse than waiting. A local runner never produces a usage breaker, and `capacity` failures never pause a runner; they are retried.

Log events: `assignment.failover`, `assignment.paused`, `assignment.halt`. See [budgets.md](budgets.md) for the exhaustion policy that opens and closes breakers.
