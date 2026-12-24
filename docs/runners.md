# Runners

Project Hail runs every AI role (review, fix, resolve) through a **runner**. A runner is either an agent CLI described by a declarative **adapter spec**, or an in-process runner that calls a model API directly (see the roadmap). This page covers CLI adapters: the spec format, how to describe any CLI, and what a spec can and cannot express.

Hail is pre-alpha. The spec format and its interpreter are in the tree; the process host that starts the CLI is a separate module.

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

`final.from` lists where the final answer is read, in order; the first non-empty source wins: `event` (the last `final` event that was not an error), `file` (a file the CLI wrote, named by `final.file`), `text-all` (all text events joined), `text-last`, `stdout`. For `text` output, `final_signal` names a line that means the agent has finished, so the host can stop waiting on a process that lingers.

### Failure rules

Rules are tried in order for a run that was not ok; the first match decides.

| Key                | Meaning                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `class`            | `usage-exhausted`, `capacity`, `auth`, `outdated` or `failed`                                              |
| `pattern`          | A case-insensitive, multi-line regular expression                                                          |
| `streams`          | `stderr`, `stdout`, `errors`. Default: `stderr` and `errors` for `jsonl`; `stderr` and `stdout` for `text` |
| `by_capture`       | Maps capture group 1 to a class; a capture with no entry does not match                                    |
| `unless`           | The rule does not apply when this also matches                                                             |
| `self_exited_only` | Skip the rule when the host killed the process                                                             |
| `exit_codes`       | Only these exit codes                                                                                      |
| `reset`            | Reads the provider's reset time: `pattern` (capture group 1) and `as: iso`, `epoch-seconds` or `epoch-ms`  |

Keep patterns narrow. A wrong `usage-exhausted` pauses a healthy runner; a missed one costs one retry. Only the last 64 KiB of each stream is scanned.

## What a spec cannot express

| Need                                          | What to do                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| A CLI that needs a terminal or asks questions | Wrap it in a script that makes it non-interactive, and use that as `command` |
| A reset time given as prose ("resets at 7am") | Not parsed; the pause falls back to a re-probe interval                      |
| Calling a model API with no CLI               | An in-process runner, not a CLI adapter                                      |
| Resuming a session across runs                | Not supported; every run is a fresh session                                  |
