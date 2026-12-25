# Configuration

Project Hail (HAIL: Human AI Loop) is configured by one YAML file, `hail.config.yaml`. This page is the reference for every setting.

**Status: pre-alpha.** The schema, the loader and the per-repository resolution described here exist and are tested (`src/config`). Nothing consumes the configuration yet: a file that validates today describes a loop that cannot be run yet. Settings may still change before v0.1.

Two examples, both checked by the test suite:

- [`examples/minimal.yaml`](../examples/minimal.yaml): one forge, one agent, one repository, every default.
- [`examples/full.yaml`](../examples/full.yaml): two forges, three agents, an external reviewer, budgets, the security gate, checks and merge windows, declared secrets, roles and permissions, observability, a policy plugin and a repository in shadow mode.

A JSON Schema for editors is published at [`schema/hail.config.schema.json`](../schema/hail.config.schema.json). It describes keys, types and defaults. Rules that span several settings are enforced only by Hail itself, so a file that passes the JSON Schema can still be rejected when it is loaded.

## Where the configuration comes from

Hail looks in this order and uses the first that applies:

1. A path given on the command line.
2. The environment variable `HAIL_CONFIG`, holding the whole configuration: either the YAML text itself, or base64 of it (optionally prefixed with `base64:`). Base64 exists because many platforms cannot carry a multi-line value in an environment variable. This is the way to configure a serverless function or a container with no mounted files.
3. The environment variable `HAIL_CONFIG_FILE`, naming a file.
4. `hail.config.yaml` in the working directory.

Setting both `HAIL_CONFIG` and `HAIL_CONFIG_FILE` is an error; Hail does not guess which one was meant.

## Rules that apply everywhere

- **Unknown keys are errors.** A misspelt key stops loading and the message names its path, for example `repos["octo-org/widgets"].merge.stratgy: unknown key`. Every problem found is reported at once.
- **Secrets are never written in the file.** Where a secret is needed, write a reference. The preferred form is `${secret:NAME}`, which names an entry of the [`secrets`](#secrets) section; a reference to a name that is not declared there stops loading. `${env:NAME}` (an environment variable) and `file:<path>` (a file, for example a mounted container secret) are accepted in the same places. A value that looks like a credential is refused wherever it appears.
- **Error messages never repeat a value.** They name the setting, a position, or an environment variable, so a configuration error is always safe to paste into a bug report.
- **Durations** are a whole number and one unit: `500ms`, `90s`, `5m`, `2h`, `14d`. No spaces, no fractions, no zero.
- **Sizes** are a whole number and one unit: `512MB`, `20GB` (units `B`, `KB`, `MB`, `GB`, `TB`; 1 KB is 1024 B).
- **Commands** are argument lists, such as `[pnpm, test]`. They are never passed through a shell.
- **Globs** match paths (`docs/**`, `*.md`) or check names (`test-*`).
- **YAML** is read as YAML 1.2: `on`, `off`, `yes` and `no` are text, not booleans. Duplicate keys and merge keys (`<<`) are rejected.
- **Model ids are always your configuration.** Hail has no built-in model name. The ids in the examples are placeholders.

## Accounts

Wherever the configuration names an account that holds trust (`trust.maintainers`, `trust.command_authors`, `authz.roles.<role>.users`, `authz.blocked`, `forges.<id>.foreign_bots`, `forges.<id>.bot_id`, `reviewers.<id>.accounts`), it takes the forge's **stable account id**, never a login. A login can be renamed, and a deleted login can be registered again by someone else; the id cannot. Write an entry in one of two ways:

```yaml
maintainers:
  - "1001" # the id alone, as a quoted string
  - { id: "1002", login: bob } # the id, with the login for people reading the file
```

The id decides. The login is display only: it grants nothing, Hail never looks an id up from it, and it may be out of date without any effect. A bare login is refused when the file is loaded.

An id is digits (GitHub, GitLab, Gitea and Forgejo) or a UUID, with or without braces, exactly as the forge reports it (Azure DevOps, Bitbucket). Quote it, so YAML reads it as text. To find one, ask the forge's user API for the account (on GitHub, `GET /users/<login>` returns `id`), or read the `sender` of a webhook delivery from that account. See [authorization.md](authorization.md).

## Checking a configuration

`hail config check [<file>]` validates a configuration exactly as Hail does at start and prints the result. Without a file it reads what Hail itself would read: `HAIL_CONFIG` (inline YAML or base64), else the file named by `HAIL_CONFIG_FILE`, else `hail.config.yaml` in the working directory. It exits 0 when the configuration loads and 1 when it does not load or cannot be read; with `--strict` a warning also exits 1. A usage error exits 2. The logic is `checkConfig` in `src/config/check.ts`. It reports:

- **Problems**: everything that stops the configuration from loading, all at once. Unknown keys are refused, exactly as when Hail starts.
- **Warnings**: things that do not stop loading, such as a declared secret that nothing refers to, or a listed repository that `routing.owned_repos` leaves out.
- **Notes**: choices worth seeing that are not problems. They never fail `--strict`.
- **Stages**: for each repository, which reviews run, whether the fixer runs, which security scans run and who merges. See [stages.md](stages.md).
- **Effective values**: for the installation and for each repository, one `path = value` line per setting, with every default and every override applied. This is the answer to "what will Hail actually do for this repository?".

The report never shows the value of a secret-like setting. A setting whose name is `secret`, `token`, `password`, `key` or `key_id`, or ends in one of those after an underscore (`private_key`, `operator_token`), and everything under `headers`, is printed as `(set, not shown)`, even though it holds only a reference. Under `secrets`, a declaration's source is shown, because it says where a secret lives and not what it is; the arguments of an `exec` command are not.

A setting marked **No effect yet** in the tables below is accepted so that a configuration can be prepared, and nothing acts on it in this build. `hail config check` warns when one is changed from its default. A setting marked **Not built yet** promises protection, so Hail refuses to merge while it asks for that.

```text
configuration is valid

stages:
  octo-org/gadgets
    internal review: required: it runs, and a merge needs its pass
    external review: off: never runs
    fixer: on
    secret scan: on: a merge needs a clean scan of every commit
    vulnerability scan: off: no source is configured, so nothing is scanned
    merge: a person merges; Hail says when the pull request is ready

installation:
  version = 1
  forges.main.webhook.secret = (set, not shown)
  ...

repo octo-org/gadgets:
  mode = "live"
  merge.strategy = "squash"
  merge.mode = "manual"
```

## Top-level keys

| Key             | Required | Holds                                                        |
| --------------- | -------- | ------------------------------------------------------------ |
| `version`       | yes      | The file format version. Must be `1`.                        |
| `default_forge` | see text | Which forge is the default one.                              |
| `secrets`       | no       | Where each secret lives; the one place secrets are declared. |
| `forges`        | yes      | The code hosts Hail connects to.                             |
| `agents`        | yes      | The AI agents Hail may run.                                  |
| `reviewers`     | no       | External reviewers.                                          |
| `budgets`       | no       | Limits on tokens, cost, runs, rounds and time.               |
| `exhaustion`    | no       | What happens when a budget or a provider runs out.           |
| `workspace`     | no       | Where agent work happens on disk, and the disk budget.       |
| `cleanup`       | no       | What the janitor removes.                                    |
| `retention`     | no       | How long finished database rows are kept.                    |
| `jobs`          | no       | Queue and worker settings.                                   |
| `reconcile`     | no       | Recovery from lost events.                                   |
| `notices`       | no       | Limits on what Hail posts.                                   |
| `observability` | no       | Logs, metrics and traces.                                    |
| `policy`        | no       | Policy plugins supplied by the deployment.                   |
| `supervisor`    | no       | Hot reload on long-lived hosts.                              |
| `routing`       | no       | Which listed repositories this instance serves.              |
| `defaults`      | yes      | Per-repository settings applied to every repository.         |
| `repos`         | yes      | The repositories Hail serves, each with its own overrides.   |

## `version`

Must be `1`. A file without it, or with a version this build does not know, is rejected.

## `secrets`

A map from a name of your choosing (a letter, then letters, digits, `_`, `.` or `-`) to where that secret lives. Everything else in the file refers to a secret by name, as `${secret:NAME}`, so every credential Hail uses is declared in one place. The value is a source, or a mapping with a `source` and options:

| Key        | Default  | Meaning                                                                                                  |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `source`   | none     | Required. A URI whose scheme selects the provider: `env:NAME`, `file:/absolute/path`, `exec:<label>`.    |
| `ttl`      | provider | How long a resolved value is served from memory before it is read again.                                 |
| `command`  | none     | `exec` only, and required for it: the program and its arguments as a list. Never passed through a shell. |
| `pass_env` | `[]`     | `exec` only: names of environment variables the command may inherit.                                     |
| `timeout`  | provider | `exec` only: how long the command may run.                                                               |

A source that looks like a secret value is refused, and no message repeats what was written as a source.

The name `providers` is reserved. `secrets.providers` holds the options of secret stores reached over HTTP. These providers are experimental and not part of this build: the keys have no effect yet and are accepted so a configuration can be prepared. A secret from a store fails when it is first read. Their own credentials are references to other declared secrets.

| Key                    | Default    | Meaning                                                                                                                |
| ---------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `vault.address`        | none       | Required for `vault`. The server's URL.                                                                                |
| `vault.token`          | none       | Required for `vault`. A secret reference.                                                                              |
| `vault.namespace`      | none       | The namespace, where the server uses them.                                                                             |
| `vault.allow_insecure` | `false`    | Allow a plain `http` address. For a local development server only.                                                     |
| `aws.region`           | none       | Required for `aws`.                                                                                                    |
| `aws.access_key_id`    | none       | With `secret_access_key` (a secret reference); both or neither. Neither: the host's identity.                          |
| `aws.session_token`    | none       | A secret reference, for temporary credentials.                                                                         |
| `aws.endpoint`         | vendor     | A non-default endpoint URL.                                                                                            |
| `azure.identity`       | `managed`  | `managed` or `client-credentials`. The latter needs `tenant_id`, `client_id` and `client_secret` (a secret reference). |
| `azure.dns_suffix`     | vendor     | For a sovereign cloud.                                                                                                 |
| `google.identity`      | `metadata` | `metadata` or `service-account`. The latter needs `client_email` and `private_key` (a secret reference).               |
| `google.endpoint`      | vendor     | A non-default endpoint URL.                                                                                            |

## `default_forge`

The id of the forge whose pull requests are identified without a forge suffix (`octo-org/widgets#12`); pull requests on any other forge carry one (`octo-group/tools/gears#7@internal`). With exactly one forge it may be omitted. With several it is required, because the choice decides how pull requests are keyed in the database and must not change by accident.

## `forges`

A map from a forge id of your choosing (letters, digits, `.`, `_`, `-`) to one code-host instance. At least one is required.

| Key                    | Default | Meaning                                                                                                                                                                                                                                                                                |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                 | none    | Required. `github`, `gitlab`, `azure-devops`, `bitbucket` or `gitea`.                                                                                                                                                                                                                  |
| `base_url`             | cloud   | The API base URL of a self-hosted instance. An http(s) URL without credentials.                                                                                                                                                                                                        |
| `auth`                 | none    | Required. How Hail proves its identity; see below.                                                                                                                                                                                                                                     |
| `bot_login`            | none    | The bot account's login. Needed for `reviewer` consent and shown in logs. It identifies nothing for authorization.                                                                                                                                                                     |
| `bot_id`               | none    | Required. The bot account's stable id (digits or a UUID, quoted). Hail recognises its own writes, comments and review requests by this, never by `bot_login`.                                                                                                                          |
| `operator_token`       | none    | A secret reference to a human account's token, used only where a forge or an external reviewer ignores bot accounts.                                                                                                                                                                   |
| `foreign_bots`         | `[]`    | Accounts of other bots on this forge, each by its stable id (see [Accounts](#accounts)). Each entry is an id, or a mapping with `id` and an optional `login` that is display only. Their writes never start work, their comments are never commands, and nothing they post is trusted. |
| `webhook.enabled`      | `true`  | Receive webhooks from this forge.                                                                                                                                                                                                                                                      |
| `webhook.secret`       | none    | A secret reference. Required while webhooks are enabled: a request that cannot be verified is never parsed.                                                                                                                                                                            |
| `polling.enabled`      | `false` | Poll the forge for recently updated pull requests instead of, or in addition to, webhooks.                                                                                                                                                                                             |
| `polling.interval`     | `2m`    | How often to poll. For more than 500 open pull requests, see the request counts in [the polling README](../src/pipeline/poll/README.md#requests-per-poll).                                                                                                                             |
| `polling.lookback`     | `1h`    | Every poll lists every open pull request, whatever its age. **No effect yet.**                                                                                                                                                                                                         |
| `pacing.write_spacing` | `1s`    | Minimum gap between two writes to the forge. **No effect yet.**                                                                                                                                                                                                                        |
| `pacing.min_remaining` | `100`   | Below this many remaining rate-limit calls, optional reads are postponed. **No effect yet.**                                                                                                                                                                                           |

Each forge needs `webhook` or `polling` enabled; otherwise no event would ever arrive.

`auth` has a `type`:

| `type`              | Keys                                                                                                                                                                                                      | Available for  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `app`               | `app_id`, `private_key` (secret reference), `installation_id` (optional, no effect yet)                                                                                                                   | `github`       |
| `token`             | `token` (secret reference), `username` (optional), `read_token` (optional secret reference: a read-only token of the same account; when set, reads and clones use it and `token` is used for writes only) | every kind     |
| `service-principal` | `tenant_id`, `client_id`, `client_secret` (secret reference)                                                                                                                                              | `azure-devops` |

`app_id`, `installation_id`, `tenant_id` and `client_id` may be written directly or as a reference. Only GitHub is a reference adapter; the other kinds are planned and will be labelled experimental until verified against a live instance.

## `agents`

A map from an agent id of your choosing (lowercase letters, digits, `-`) to one runner. At least one is required. An agent has a `type`: `cli` runs an agent command-line tool through an adapter; `direct` calls a model API from inside Hail, with no CLI, which is how open and self-hosted models are used.

Keys for both types:

| Key                    | Default  | Meaning                                                                                                   |
| ---------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `model`                | none     | The model id. Optional for `cli` (the CLI's own default applies), required for `direct`.                  |
| `effort`               | none     | `low`, `medium`, `high` or `max`. Adapters map it to their own setting.                                   |
| `auth.mode`            | see text | `subscription` or `api-key`; see below.                                                                   |
| `auth.api_key_env`     | none     | Names of the environment variables that hold API keys. Names only.                                        |
| `auth.config_home_env` | none     | The variable that points a CLI at its configuration home, when it has one.                                |
| `timeout`              | `2h`     | The last bound on one run, however busy it is. See below.                                                 |
| `idle_timeout`         | `10m`    | A run with no output for this long is stopped. See below.                                                 |
| `env_passthrough`      | `[]`     | Other environment variables the agent may inherit, such as a proxy setting. Never a code-host credential. |
| `local`                | `false`  | The endpoint is local: no usage breaker applies, and "model not loaded" is treated as temporary.          |
| `max_output_tokens`    | none     | Upper bound on output tokens, for runners that can enforce one.                                           |

The two time limits do different jobs. `idle_timeout` is the normal way a stuck run ends: a run counts as alive for as long as it produces output, however long it takes. `timeout` is only the last bound, for a run that prints for ever; it is always on. A run that reaches it is reported as timed out and never counts as a review verdict or a finished fix, even when it had printed an answer. A process that is stopped from outside sooner than `timeout` (a container job's own time limit, a unit's stop timeout) cuts agent runs short, so give it more time than `timeout`, or lower `timeout`.

Authentication (`auth`):

- `subscription`: the CLI's own signed-in session. API-key variables are removed from the agent's environment so the CLI cannot silently bill an API account. Only for `cli` agents, and it cannot be combined with `api_key_env`.
- `api-key`: the variables named in `api_key_env` are passed through. With none named, the agent gets no credential at all, which is the normal case for a local endpoint.

A `cli` agent must state `auth` explicitly, because it decides who is billed. A `direct` agent defaults to `api-key` with no key.

Keys for `type: cli`:

| Key          | Default | Meaning                                                     |
| ------------ | ------- | ----------------------------------------------------------- |
| `adapter`    | none    | Required. The id of an agent CLI adapter, or a path to one. |
| `command`    | adapter | The executable, when it is not the adapter's default.       |
| `extra_args` | `[]`    | Extra arguments appended to the adapter's own.              |

Keys for `type: direct`:

| Key                 | Default       | Meaning                                                                                                                             |
| ------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `api`               | none          | Required. `openai-compatible` (the chat-completions protocol many servers and gateways speak) or `anthropic-messages`.              |
| `base_url`          | none          | The endpoint. Required for `openai-compatible`.                                                                                     |
| `mode`              | `single-shot` | `single-shot`: Hail supplies all context and the model answers once. `tool-loop`: the model may ask Hail to run a bounded tool set. |
| `tools.commands`    | `[]`          | For `tool-loop`: commands the model may ask Hail to run, each as an argument-list prefix.                                           |
| `tools.max_turns`   | `20`          | For `tool-loop`: the most tool turns in one run.                                                                                    |
| `structured_output` | `false`       | Also use the provider's structured-output feature, when it has one. **No effect yet.**                                              |
| `repair_turns`      | `1`           | Extra turns (0 to 2) to repair a missing or invalid result.                                                                         |

## `reviewers`

A map from a reviewer id to one external reviewer: a second opinion outside the agent loop. Repositories choose reviewers in `external_review`. A reviewer has a `type`:

| `type`            | Keys                                                                                                                     | What it is                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `comment-pattern` | `accounts`, `approve_pattern`, `commit_pattern`, `changes_pattern`, `decline_pattern`, `summon_comment`, `summon_marker` | An account whose comments follow recognisable patterns. |
| `native-review`   | `accounts`                                                                                                               | An account that leaves the forge's own reviews.         |
| `status-check`    | `check`, `source`                                                                                                        | A status check whose result is the verdict.             |

`accounts` lists the reviewer's accounts by stable id (see [Accounts](#accounts)): each entry is an id, or a mapping with `id` and an optional `login` that is display only. A reviewer's verdict is trusted by account identity, so a bare login is refused.

Patterns are regular expressions. Without `approve_pattern` a reviewer can raise findings but never approve; `hail config check` warns when a required review could then never pass. `commit_pattern` is the reviewer's own wording around the commit it reviewed, from the start of a line (`^`), with exactly one capture group; quoted lines and code blocks do not count. Without it, an approval in a comment does not count and every finding stands ([reviewers.md](reviewers.md#2-describe-the-reviewer)). In `summon_comment`, `{head}` (or `{head_sha}`) is replaced by the commit id. A comment that only mentions an account and names no command is refused, because some services take a bare mention as a request to change code. `summon_marker` is `hidden` (default) or `none`. Hail recognises its own request by a hidden marker at the end of the comment; `none` posts the comment with nothing added, for a reviewer that reads any text after its command as an instruction.

`source` is required and says who must have reported the check, because anyone who can report a check can choose its name. It is a stable id, never a name: `app:<id>`, `app:<id>:workflow:<path>` for a check that a GitHub Actions workflow reports, or `user:<id>` for a status that an account posted. A check with the right name from anyone else is ignored. [reviewers.md](reviewers.md#1-find-the-account-id) shows how to look it up.

Keys for every type:

| Key                         | Default | Meaning                                                                                                                        |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `max_summons_per_head`      | `3`     | Requests per commit before Hail stops and posts one notice.                                                                    |
| `silence`                   | never   | Time without any answer before the reviewer counts as silent. Without it, Hail asks once and posts one notice after a day.     |
| `summon_identity`           | `bot`   | `bot` or `operator`: who posts the request. `operator` needs `operator_token` on the repository's forge.                       |
| `auto_reviews_on_push`      | `false` | The reviewer reviews every push by itself; no request is posted.                                                               |
| `allow_time_bound_approval` | `false` | Changes nothing by itself: Hail cannot tell when a pull request last came to a commit, so it counts no approval by time alone. |

## `budgets`

Hail's own limits. Reaching one never passes silently: what happens next is decided by `exhaustion`.

| Key                        | Default | Meaning                                                                                                                                                                                                                                               |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `soft_ratio`               | `0.8`   | The fraction of a limit at which one warning is issued.                                                                                                                                                                                               |
| `limits`                   | `[]`    | The list of limits.                                                                                                                                                                                                                                   |
| `unpriced_reservation_usd` | `5`     | The cost, in US dollars, reserved for a run that has no price estimate (an unpriced model). Without it such a run would hold nothing against a cost limit. It is also the cost such a run settles at, marked estimated, when its runner reports none. |

Each entry of `limits`:

| Key          | Meaning                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `scope`      | `run` (one agent run), `thread` (one pull request), `repo`, `runner` (one agent) or `global`.                        |
| `id`         | For `repo` or `runner`: the repository or agent the limit is for. Omitted: the limit applies to each one separately. |
| `window`     | `per_run`, `per_pr`, `per_day`, `per_month` or `rolling`.                                                            |
| `hours`      | The length of a `rolling` window. Required for `rolling`, not allowed otherwise.                                     |
| `unit`       | `tokens`, `cost_usd`, `agent_runs`, `rounds` or `wall_clock`.                                                        |
| `limit`      | A positive number, or a duration when the unit is `wall_clock`.                                                      |
| `soft_ratio` | Overrides the general `soft_ratio` for this limit.                                                                   |

`per_run` goes with scope `run` and the reverse; `per_pr` goes with scope `thread`; `rounds` are counted per pull request.

## `exhaustion`

What happens when something runs out. Each key holds an ordered list of actions; the first one that can apply is taken.

| Key                    | Default                               | Applies when                                                                                               |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `provider`             | `[failover, {pause: {until: reset}}]` | A runner reports that its usage window or credits are gone, that it is signed out, or that it is outdated. |
| `run`                  | `[stop]`                              | A `run` budget is exhausted.                                                                               |
| `thread`               | `[stop]`                              | A pull request's budget is exhausted.                                                                      |
| `repo`                 | `[{pause: {until: reset}}]`           | A repository's budget is exhausted.                                                                        |
| `runner`               | `[failover, {pause: {until: reset}}]` | An agent's budget is exhausted.                                                                            |
| `global`               | `[{pause: {until: reset}}]`           | The installation's budget is exhausted.                                                                    |
| `reprobe.interval`     | `15m`                                 | How often a paused runner is probed when no reset time is known.                                           |
| `reprobe.max_interval` | `6h`                                  | The probe interval backs off up to this.                                                                   |
| `preserve_work`        | `true`                                | Capture uncommitted and unpushed work as a patch when a run is interrupted. **No effect yet.**             |
| `notify.pr_notice`     | `true`                                | Post a notice on the pull request. **No effect yet.**                                                      |
| `notify.webhook`       | none                                  | A secret reference to a URL that receives a notification. **No effect yet.**                               |

Actions:

| Action                       | Meaning                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `failover`                   | Use the next agent in the role's own `failover` list that is not paused and has budget left.           |
| `failover: [ids]`            | The same, with an explicit list of agents.                                                             |
| `downgrade: {model, effort}` | Keep the agent, use a cheaper model or effort. A role may refuse this (`allow_downgrade`).             |
| `pause: {until: reset}`      | Pause until the provider's stated reset time or the end of the budget window.                          |
| `pause: {until: <duration>}` | Pause for a fixed time.                                                                                |
| `pause: {until: manual}`     | Pause until a human resumes.                                                                           |
| `stop`                       | Block the scope and post exactly one notice saying what ran out, what was preserved and how to resume. |

`downgrade` takes a `model`, an `effort`, or both. `pause` takes `until`.

A list must end with `pause` or `stop`. `failover` and `downgrade` may have nowhere to go, and running out must never fall through to carrying on. A pause affects agent work only: routing, the gate, merges and notices keep flowing.

## `workspace`

| Key                     | Default     | Meaning                                                                                                                                                                  |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `root`                  | system temp | The work root. Omitted: a `hail` directory under the operating system's temporary directory.                                                                             |
| `mode`                  | `ephemeral` | `ephemeral`: one checkout per job, removed when the job ends. `per-thread`: kept per pull request for `ttl`.                                                             |
| `ttl`                   | `24h`       | How long a `per-thread` checkout is kept.                                                                                                                                |
| `host_root`             | none        | Where Hail keeps what agents must never write (the git object cache, seals, transcripts). It must not be the work root, inside it or around it. Checked at worker start. |
| `accept_detection_only` | `false`     | `true` accepts running write roles although the start-up check could not show that agents are kept out of the host root: a change there is then detected, not prevented. |
| `max_disk`              | `20GB`      | The most disk the work root may use. **No effect yet.**                                                                                                                  |
| `min_free_disk`         | `2GB`       | With less free disk than this, no agent job is started. **No effect yet.**                                                                                               |
| `cache.enabled`         | `true`      | Keep a shared git object cache so fresh checkouts are fast.                                                                                                              |
| `cache.max_size`        | `5GB`       | The most disk the cache may use. **No effect yet.**                                                                                                                      |

Local disk is cache and scratch only. All state is in the database, so anything under the work root may be deleted at any time without losing work.

## `cleanup`

| Key                          | Default | Meaning                                                                                                                                     |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `on_worker_start`            | `true`  | Run the janitor when a worker starts. **No effect yet.**                                                                                    |
| `orphan_grace`               | `1h`    | Anything under the work root that Hail has no record of is removed once it is this old. **No effect yet.**                                  |
| `transcripts.max_file_size`  | `20MB`  | The most one transcript may grow to. **No effect yet.**                                                                                     |
| `transcripts.max_age`        | `14d`   | Transcripts older than this are removed. **No effect yet.**                                                                                 |
| `transcripts.max_total_size` | `1GB`   | The most disk all transcripts may use; the oldest go first. **No effect yet.**                                                              |
| `delete_merged_branches`     | `false` | Delete branches Hail itself created once their pull request is merged. Never a branch another open pull request targets. **No effect yet.** |
| `batch_size`                 | `500`   | Rows or resources handled per pass. **No effect yet.**                                                                                      |

## `retention`

How long finished rows are kept in the database. All are durations.

| Key              | Default | Rows                                                                                                                             |
| ---------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `deliveries`     | `14d`   | Received webhook deliveries. **No effect yet.**                                                                                  |
| `jobs`           | `30d`   | Finished jobs. **No effect yet.**                                                                                                |
| `agent_runs`     | `30d`   | Finished agent runs. **No effect yet.**                                                                                          |
| `effects`        | `90d`   | Records of side effects already performed. **No effect yet.**                                                                    |
| `audit`          | `365d`  | Audit rows. **No effect yet.**                                                                                                   |
| `shadow_commits` | `7d`    | Commits a fix made in [shadow mode](cleanup.md#commits-of-shadow-mode). They hold content of your repository. **No effect yet.** |
| `usage`          | `400d`  | The usage ledger. **No effect yet.**                                                                                             |

## `jobs`

| Key                 | Default | Meaning                                                                                                                                                         |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`       | `2`     | Agent jobs one worker runs at a time.                                                                                                                           |
| `short_concurrency` | `4`     | Short jobs (routing, gate, merge, notices) one worker runs at a time.                                                                                           |
| `min_free_memory`   | `2GB`   | Memory that must be free before a worker that already runs an agent job starts another. Short jobs are never held back. See [Memory](deployment.md#memory).     |
| `lease`             | `5m`    | A claimed job with no heartbeat for this long is taken back. An agent run is ended as lost when its job and the run itself have both been silent for this long. |
| `heartbeat`         | `30s`   | How often a worker renews its claim. Must be shorter than `lease`.                                                                                              |
| `max_attempts`      | `6`     | Attempts for a temporary failure before the job fails with one notice.                                                                                          |
| `max_deferrals`     | `200`   | Re-queues that spend no attempt (rate limit, paused agents) before the job stops with one notice.                                                               |
| `backoff_base`      | `45s`   | The retry delay grows by this much per attempt.                                                                                                                 |
| `backoff_max`       | `5m`    | The longest retry delay.                                                                                                                                        |

**A worker that stalls past `lease`** has lost its job to another worker. It asks for its claim again right before every write to the code host, the push of a fix included, and sends nothing when the claim is gone or cannot be read.

**A worker that keeps renewing its claim while its work hangs** is not replaced by this. What a job waits for ends by itself: an agent by its `idle_timeout` and `timeout`, a configured command by its `timeout`, git after 5 minutes (20 for a fetch or push), a request to the code host when it gets no answer for 5 minutes. For a hang anywhere else, restart the worker; the job is then taken back after `lease`. Hail does not take back a job only because it is quiet: a long command that prints nothing would run twice.

## `reconcile`

| Key        | Default | Meaning                                                                                       |
| ---------- | ------- | --------------------------------------------------------------------------------------------- |
| `enabled`  | `true`  | Periodically re-derive what should be queued, to recover from lost events. **No effect yet.** |
| `lookback` | `24h`   | How far back to look for pull requests. **No effect yet.**                                    |
| `settle`   | `2m`    | Leave a pull request alone for this long after its last event. **No effect yet.**             |

## `notices`

| Key             | Default | Meaning                                                            |
| --------------- | ------- | ------------------------------------------------------------------ |
| `max_size`      | `48KB`  | The largest comment Hail posts. **No effect yet.**                 |
| `quote_limit`   | `4KB`   | The most untrusted text quoted into one notice. **No effect yet.** |
| `post_attempts` | `3`     | Retries when a notice could not be posted. **No effect yet.**      |

Everything Hail posts also passes through its secret redactor.

## `observability`

Structured JSON lines on stdout always work and are the default. Everything else is optional and uses no vendor library.

| Key                   | Default              | Meaning                                                                                                  |
| --------------------- | -------------------- | -------------------------------------------------------------------------------------------------------- |
| `logs.level`          | `info`               | `debug`, `info`, `warn` or `error`. **No effect yet.**                                                   |
| `logs.sinks`          | `[{ type: stdout }]` | Where log lines go; at least one. Each has a `type`: `stdout`, `file` or `otlp`. **No effect yet.**      |
| `metrics.exporter`    | `none`               | `none`, `prometheus`, `otlp` or `statsd`. Each exporter accepts only its own options. **No effect yet.** |
| `traces.enabled`      | `false`              | Record one trace per job and export it over OTLP/HTTP. **No effect yet.**                                |
| `traces.endpoint`     | none                 | Required while traces are enabled. **No effect yet.**                                                    |
| `traces.headers`      | `{}`                 | Extra request headers; a value may be a secret reference. **No effect yet.**                             |
| `traces.sample_ratio` | `1`                  | The share of new traces that are recorded, from 0 to 1. **No effect yet.**                               |

Log sinks: `file` takes `path`, `max_size` (default `50MB`) and `max_files` (default `5`) and rotates; `otlp` takes `endpoint` and `headers`.

Metrics exporters: `prometheus` takes `path` (default `/metrics`); `otlp` takes `endpoint`, `headers` and `interval` (default `60s`); `statsd` takes `host` (default `127.0.0.1`), `port` (default `8125`), `dialect` (`statsd` or `dogstatsd`) and `prefix` (default `hail`).

## `policy`

| Key       | Default | Meaning                                                                                                        |
| --------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| `plugins` | `[]`    | Policy plugin modules: paths relative to the configuration file, or package names. See [policy.md](policy.md). |

A plugin can add or tighten rules. It cannot remove or weaken a built-in one.

## `supervisor`

Hot reload for long-lived hosts. Opt-in, and not for serverless functions or container jobs.

| Key              | Default | Meaning                                                                                                                     |
| ---------------- | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `enabled`        | `false` | Run the worker under the supervisor. **No effect yet.**                                                                     |
| `version_file`   | none    | A file whose change announces a new build. Omitted: reload only on request. **No effect yet.**                              |
| `poll_interval`  | `5s`    | How often the supervisor looks for a reload request or a changed version file. **No effect yet.**                           |
| `health_timeout` | `2m`    | How long a new generation has to report healthy. After that it is stopped and the old one keeps working. **No effect yet.** |
| `drain_timeout`  | `2h`    | How long a draining generation may take before an operator is told. Its running agents are never killed. **No effect yet.** |
| `self_test`      | `true`  | Run a self-test job in the new generation before it may claim work. **No effect yet.**                                      |

## `routing`

| Key           | Default           | Meaning                                                                                                                                                                                                                                       |
| ------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owned_repos` | every listed repo | The repositories this instance serves. Each must be listed under `repos`.                                                                                                                                                                     |
| `instance_id` | none              | This instance's name in the repository ownership lease: lowercase letters, digits, `.`, `_`, `-`. It must stay the same across restarts and differ from every other instance sharing the database. `hail worker` refuses to start without it. |
| `lease_ttl`   | `5m`              | How long an ownership lease lasts without renewal. A worker renews at a third of it; after a crash, another instance can take a repository over only once it has passed.                                                                      |

An event for a repository that is not listed under `repos`, or is listed but not in `owned_repos`, is dropped before any work. This is how two instances, or Hail and another bot, share a forge without both acting on the same repository.

## `repos`

A map from a repository's path on its forge (`owner/name`, a nested `group/sub/project`, `org/project/repo`) to its entry. At least one is required. **Hail acts only on repositories listed here.**

| Key       | Default         | Meaning                                                                                                                                                                                                                                                                                                                                 |
| --------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forge`   | `default_forge` | The id of the forge the repository lives on.                                                                                                                                                                                                                                                                                            |
| `enabled` | `true`          | Shorthand: `false` is `mode: off`.                                                                                                                                                                                                                                                                                                      |
| `mode`    | `live`          | `live`: act. `shadow`: take in events, decide, and log every effect Hail would take, but write nothing to the forge, except to take its own entry out of a merge queue. `off`: ignore the repository without deleting the entry. In `queue` mode set `shadow` first and `off` later, see [the merge queue](merging.md#the-merge-queue). |

Every section listed under `defaults` below may also appear in a repository entry, where it overrides the default for that repository:

- Maps are merged key by key, at every depth.
- Lists and single values are replaced whole. A list in an override is the complete list, never an addition.
- `consent` is replaced whole, so the settings of one mode never mix with another.

A slug may be listed once; two entries that differ only by letter case are rejected.

## `defaults`

Per-repository settings, applied to every repository unless its entry overrides them. The sections are `trust`, `authz`, `consent`, `commands`, `markers`, `mentions`, `roles`, `review`, `fix`, `external_review`, `approval`, `gate`, `checks`, `security`, `merge` and `sync`.

### `trust`

| Key               | Default       | Meaning                                                                                                                                                                                                                          |
| ----------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maintainers`     | **none**      | Shorthand for `authz.roles.maintainer.users`: the accounts, by stable id, that hold the `maintainer` role. Each entry is an id, or a mapping with `id` and an optional `login` that is display only.                             |
| `command_authors` | `maintainers` | Shorthand: accounts, by stable id, that hold the `contributor` role and may issue the review and fix commands.                                                                                                                   |
| `body_trust`      | `last-editor` | Whose pull request description is trusted: `last-editor`, `author` or `none`. `author` is treated as `last-editor`, which trusts less. With `none` no `Spec:` line counts and a hold in the text cannot be lifted by editing it. |

There is deliberately no default allowlist. A repository that ends up without any source of maintainers (`trust.maintainers`, `authz.roles.maintainer`, or a forge permission level mapped to `maintainer`) is rejected.

`maintainers` and `command_authors` are the short way to write the common case; [`authz`](#authz) is the full model, and both spellings are merged. A maintainer may always do what a contributor may. Setting `command_authors` lowers the minimum role of `command.review` and `command.fix` to `contributor` for that repository and nothing else; it cannot be combined with another source of contributors, where `authz.permissions` must say what contributors may do.

### `authz`

Who may make Hail do work. Deny by default: an account holds a role only when a source that could be read says so, and an unreadable source grants nothing. Roles, lowest first: `contributor`, `maintainer`, `operator`; a higher role includes the lower.

| Key                        | Default    | Meaning                                                                                                                                                                                                                              |
| -------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `roles.<role>.users`       | `[]`       | Accounts that hold the role (`roles.contributor`, `roles.maintainer`, `roles.operator`), each by its stable id. See [Accounts](#accounts). Each entry is an id, or a mapping with `id` and an optional `login` that is display only. |
| `roles.<role>.teams`       | `[]`       | Forge teams or groups whose members hold the role, read live.                                                                                                                                                                        |
| `blocked`                  | `[]`       | Accounts, by stable id, that never hold a role, whatever another source says.                                                                                                                                                        |
| `forge_permission.enabled` | `false`    | Use the forge's own permission level as a source, read live.                                                                                                                                                                         |
| `forge_permission.<level>` | see text   | The role for `admin` and `maintain` (default `maintainer`), `write` (`contributor`), `triage` and `read` (`none`). No level makes an operator.                                                                                       |
| `permissions`              | see text   | The minimum role per action.                                                                                                                                                                                                         |
| `edited_commands`          | `ignore`   | `ignore`: an edited comment is never a command. `trusted-editor`: it is when its last editor also holds the role.                                                                                                                    |
| `fork_policy`              | `ignore`   | Pull requests from forks and from authors without a role: `ignore` or `review-only-after-maintainer-opt-in`.                                                                                                                         |
| `rate_limits.per_actor`    | 10 an hour | Commands per account: `max` and `window`.                                                                                                                                                                                            |
| `rate_limits.per_pr`       | 30 an hour | Commands per pull request: `max` and `window`.                                                                                                                                                                                       |
| `denial_notice`            | `once`     | A refused command gets one terse notice per account and pull request (`once`) or none (`silent`).                                                                                                                                    |

`permissions` defaults: `opt-in`, `command.review`, `command.fix`, `consent.on`, `consent.off`, `hold`, `unhold`, `retry`, `extend`, `approve-merge`, `override-finding` and `waive` need `maintainer`; `change-budget` and `resume-breaker` need `operator`. No action can be opened to everyone, and `opt-in`, `consent.on`, `unhold`, `extend`, `approve-merge`, `override-finding`, `waive`, `change-budget` and `resume-breaker` cannot be set below `maintainer`.

### `consent`

How a human opts one pull request in. Whatever the mode, consent is read fresh before every action, and an unreadable answer means "no consent".

| `mode`     | Keys                                               | A pull request is opted in when                                                      |
| ---------- | -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `auto`     | `label` (default `bot`)                            | Default. `label` where the forge has pull request labels, `reviewer` elsewhere.      |
| `label`    | `label` (default `bot`)                            | It carries the label.                                                                |
| `reviewer` | none                                               | The bot account is a requested reviewer or assignee. Needs `bot_login` on the forge. |
| `command`  | `on` (default `bot:on`), `off` (default `bot:off`) | A trusted author commented the `on` tag and no later `off` tag.                      |
| `branch`   | `pattern`                                          | Its head branch matches the glob.                                                    |

### `commands`

Command tags are plain words in comments, so they work on every forge. A tag counts only at the start of a line. All tags of a repository must differ.

| Key                | Default                | Meaning                                                                                                                                                                                 |
| ------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fix`              | `bot:fix`              | Asks for a fix of what is open. Text after the command is not passed on to the fixer.                                                                                                   |
| `review`           | `bot:review`           | Asks for a review.                                                                                                                                                                      |
| `hold`             | `bot:hold-merge`       | Holds the merge and the fixer, in the description or in a comment. See below.                                                                                                           |
| `require_evidence` | `bot:require-evidence` | In the pull request description: demands evidence from the fixer.                                                                                                                       |
| `retry`            | `bot:retry`            | Asks for one more automatic attempt after a stop at the current head.                                                                                                                   |
| `extend`           | `bot:extend`           | Raises one limit once for this pull request, after a stop or park at a limit. See [limits.md](limits.md).                                                                               |
| `approve`          | `bot:approve`          | Approves a risky change at the current head, where the forge has no approval bound to a commit. A commit may follow it; see [authorization.md](authorization.md#when-a-command-counts). |
| `waive`            | `bot:waive`            | Waives one optional rule for this pull request at the current head: the tag, then the rule id. **No effect yet.**                                                                       |

**Holding a pull request.** Start a line of the description with the `hold` tag. Whatever follows on that line is the reason. All of these hold it:

```text
bot:hold-merge
- Bot:Hold-Merge
bot:hold-merge waiting for the release
**bot:hold-merge**: see the last comment
<!-- bot:hold-merge reason="release freeze" -->
```

- Case does not matter, nor do spaces, list markers, task boxes, headings, emphasis and backticks before the tag. The hidden form may stand anywhere on a line.
- **A sentence that begins with the tag holds,** even if it only explains the tag. Hail reads a hold generously, because one it missed would let the pull request merge.
- **Not a hold:** the tag in a fenced code block or a `>` quote, in the middle of a sentence, or as the beginning of a longer word (`bot:hold-merge-later`). An indented line does count, because it may be a nested list item.
- In the description a hold counts whoever wrote it, because it only stops. Remove the line to lift it.
- In a comment the same forms work, and so does `bot:hold`. There the author must be allowed to `hold`, as for every command, and `bot:unhold` lifts it.
- The notice says on which line of the description, or in which comment, the hold stands.

### `markers`

The hidden markers Hail leaves in what it posts. Change the prefix when another bot on the same forge already uses `hail`, or keep an older prefix readable while moving from another bot.

| Key             | Default | Meaning                                                               |
| --------------- | ------- | --------------------------------------------------------------------- |
| `prefix`        | `hail`  | The prefix (namespace) of the markers Hail writes.                    |
| `read_prefixes` | `[]`    | Older prefixes that are still read, never written. **No effect yet.** |

### `mentions`

Whom Hail mentions when it stops and needs an answer from a person. Nobody by default.

| Key      | Default | Meaning                                                                      |
| -------- | ------- | ---------------------------------------------------------------------------- |
| `people` | `[]`    | Up to 10 people, written as the table below says.                            |
| `teams`  | `[]`    | Up to 10 teams, or groups on GitLab, where the code host can mention a team. |

The mentions stand in one line at the end of the notice: `Needs an answer from: ...`. Only notices that wait for a person carry it, such as a stop, a park at a limit or a failed job. A budget warning, the message after a merge and other messages that only inform never do.

- **Only the names listed here are ever mentioned.** An `@name` in anything else Hail posts is made harmless, so text from a pull request cannot notify anybody.
- **One stop mentions people once.** A repeated job posts nothing new, and when a retry command ends in the same stop at the same commit, the new notice mentions nobody. A stop at a new commit is a new notice and does mention.
- **Shadow mode mentions nobody,** because it posts nothing.

Write names without the `@`:

| Code host       | A person                 | A team                                        |
| --------------- | ------------------------ | --------------------------------------------- |
| GitHub          | the login                | `organization/team`                           |
| GitLab          | the username             | the path of a group, such as `group/subgroup` |
| Gitea / Forgejo | the username             | `organization/team`                           |
| Bitbucket Cloud | the Atlassian account id | not available                                 |
| Azure DevOps    | the user's id, a UUID    | not available                                 |

A name that does not fit the repository's code host stops the configuration from loading. Teams on a host marked "not available" are ignored, and `hail config check` warns about them. Hail cannot check that an account or team exists, or that the code host will notify it: most hosts notify only people who can read the repository.

These names decide nothing. Who may give Hail commands is set in [`authz`](#authz).

### `roles`

Who does what. There are three roles: `review`, `fix` and `resolve` (resolving real merge conflicts; when omitted, the `fix` assignment is used). `review` is required unless `review.internal` is `off`, and `fix` while `fix.enabled`.

What a role may do is fixed and cannot be configured: `review` only reads; `fix` and `resolve` write only inside their workspace. No role can push, merge or reach the code host.

| Key                   | Default  | Meaning                                                                                                                            |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `agents`              | none     | Required. Agent ids in order of preference.                                                                                        |
| `rotate_every_rounds` | `0`      | Move to the next agent every N rounds. `0`: no rotation.                                                                           |
| `pinned`              | none     | Always use this agent. It must be one of `agents`.                                                                                 |
| `failover`            | `[]`     | Agents to try, in order, when the chosen one is paused or out of budget.                                                           |
| `min_enforcement`     | none     | The weakest way of holding an agent to its role that is acceptable: `sandboxed`, `tool-policy` or `prompt-only`.                   |
| `model`               | agent's  | Overrides the agent's model for this role.                                                                                         |
| `effort`              | agent's  | Overrides the agent's effort for this role.                                                                                        |
| `allow_downgrade`     | see text | Whether `exhaustion` may downgrade this role. Omitted: no for `review` (it pauses instead), yes for the others. **No effect yet.** |

### `review`

Which review stages run, and the settings of the review by an agent.

Each stage is `required`, `advisory` or `off`:

- `required`: the stage runs and the merge gate needs its pass.
- `advisory`: the stage runs and its verdict is posted, but it does not block a merge.
- `off`: the stage never runs. No model and no reviewer is called.

Any combination is allowed. The gate decides which verdicts it needs from these settings, never from a verdict being absent. When no stage is `required` (both `off`, both `advisory`, or one of each), no review can block a merge: an `advisory` verdict is posted and nothing more. Hail would then merge on checks and the other gate conditions alone, so such a configuration loads only when `merge.allow_unreviewed` is `true` or `merge.mode` is `manual` or `dry-run`, and the merge gate refuses by the same rule.

[stages.md](stages.md#every-combination) lists every combination with the fixer and the merge.

`hail config check` prints one line, starting `NO REVIEW IS REQUIRED`, for every repository in which no stage is required: a warning when Hail merges, and a note when a person does. The default (internal `required`, no external reviewer configured) prints nothing. A stage you set to `advisory` or `off` while the other is still required is listed under `notes`, which never fail `--strict`.

| Key                     | Default                                       | Meaning                                                                                                                                                                                                                                 |
| ----------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `internal`              | `required`                                    | The review by an agent: `required`, `advisory` or `off`.                                                                                                                                                                                |
| `external`              | see text                                      | The external review: `required`, `advisory` or `off`. Omitted: `required` when `external_review.reviewers` names a reviewer, otherwise `off`. Anything but `off` needs at least one reviewer.                                           |
| `enabled`               | `true`                                        | Older spelling of `internal`: `true` is `required`, `false` is `off`. Prefer `internal`; setting `enabled: false` together with another `internal` value is an error.                                                                   |
| `incremental`           | `true`                                        | After the first round, review what changed plus the open findings rather than everything again. **No effect yet.**                                                                                                                      |
| `full_every_rounds`     | `3`                                           | Still review the whole pull request every N rounds. The last review before a merge is always whole. **No effect yet.**                                                                                                                  |
| `max_repeated_findings` | none                                          | Older spelling of `limits.no_progress.max_repeated_findings`. When set, the lower of the two applies.                                                                                                                                   |
| `max_rounds`            | none                                          | Older spelling of `limits.review.max_rounds_per_pr.max`. When set, the lower of the two applies.                                                                                                                                        |
| `max_unusable_results`  | `2`                                           | Re-runs when a run gave no valid result. No valid result means the review did not happen.                                                                                                                                               |
| `blocking_severities`   | `[BLOCKER, MAJOR]`                            | Findings of these severities (`BLOCKER`, `MAJOR`, `MINOR`) send the pull request to the fixer.                                                                                                                                          |
| `categories`            | `[security, data-loss, correctness, ci-gate]` | The finding categories the reviewer may use. **No effect yet.**                                                                                                                                                                         |
| `skip_paths`            | `[]`                                          | When every changed file matches one of these globs, no model is called and the review passes by rule. **No effect yet.**                                                                                                                |
| `distinct_from_fixer`   | `require`                                     | Whether an agent may review a change it worked on, when Hail's fixer pushed it: `require` (never), `prefer` (only when no other agent can run now) or `off`. See the note below. The older `true` and `false` mean `require` and `off`. |
| `max_diff_size`         | `256KB`                                       | The most diff handed to the reviewer. Beyond it, the prompt says what was cut.                                                                                                                                                          |

**One agent for both roles.** With `distinct_from_fixer: require` and a single agent, the first review after a fix stops with one notice, because nobody else may review it. Add a second agent to `roles.review` (`agents` or `failover`), or set `prefer` to accept a review by the change's own author when there is no other. `hail config check` warns about such a configuration. A head that a person pushed excludes nobody. When a fix changed hands during the run, every agent that worked on it is excluded. When the other agents are only paused, `require` waits for them; `prefer` does not, and logs `assignment.same-agent`.

### `fix`

The fixer commits in its workspace; Hail checks the commits and pushes them itself.

| Key                 | Default        | Meaning                                                                                                                                                                                                                             |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`           | `true`         | Run the fixer on findings. `false`: findings go to a person.                                                                                                                                                                        |
| `auto_retry`        | `1`            | Automatic retries after a failed fixer run, counted per commit: a new commit starts again. **No effect yet.**                                                                                                                       |
| `verify_checks`     | `true`         | Run `checks.commands` before pushing a fix or a merge that a model resolved, and refuse the push when they fail.                                                                                                                    |
| `protected_paths`   | `[]`           | Globs a fixer commit may never touch. A commit that does is not pushed.                                                                                                                                                             |
| `test_paths`        | common layouts | Where tests, their snapshots and their data live. A fixer commit that changes, deletes or switches off an existing one is not pushed; a human decides. New files are free, and so are complete new tests added to an existing file. |
| `harness_paths`     | common files   | What decides which tests run and how: `package.json`, runner configuration, task files, CI workflows, test environment files, automatic mocks. A fixer commit that touches one is not pushed; a human decides.                      |
| `allow`             | `[]`           | Lift one of these for the fixer: `harness-changes` (what `harness_paths` guards) or `test-changes` (changing an existing test). Deleting or switching off a test always needs a human.                                              |
| `max_changed_lines` | none           | Older spelling of `limits.fix.max_changed_lines_per_round.max`. When set, the lower of the two applies.                                                                                                                             |

**How the fixer is kept away from the tests that judge it.** Only the fixer's own changes count; what it merged in from the base branch does not.

- A new test in an existing file is recognised in JavaScript and TypeScript, when it is a whole `it`, `test` or `describe` call outside every existing test. Anything else, such as an import, a hook, a mock or a line inside a test, counts as a change to the existing tests. In other languages any change to an existing test file does.
- With `harness_paths` set, a file that a test script in `package.json` names is guarded as well (`harness-changed`), and so is an existing file that looks like a helper of the tests (`test-helper-changed`): a test imports it and no other code does. All JavaScript and TypeScript tests of the start commit count, not only the changed ones. Relative paths, `baseUrl` and `paths` of `tsconfig.json`, the usual `@/`, packages of the repository and the entry points in `package.json` are resolved. A mention of the file in a text or a comment is no import.
- An import that cannot be resolved, or whose path is computed, is ignored unless a changed file may be its target; then a person decides, and the notice names both. The same goes for a repository with more than 20,000 files or 64 MB of code to read, or when reading takes longer than 20 seconds: "could not be determined".
- A file that only the tests named after it import is their subject and no helper: `route.test.ts` beside `route.ts` or in a `__tests__` folder beside it, or `test/a/b.test.ts` for `src/a/b.ts`. For names that many folders have, such as `index`, `route` or `page`, the folder must match too. The test must exist at the start commit. As soon as another test imports the file, it is a shared helper, also when it has a test of its own, and a person decides. A file that exports only data is never cleared this way. An entry point that no code names and no test is named after goes to a person.
- A pull request that is meant to change tests still works: its author changes them, or the fixer's refused change goes to a person with one notice. To let the fixer do it, set `allow`.
- A new test runs code too, in the same process as the others. These rules make tampering visible; they are not a sandbox.

### `limits`

Size limits and loop bounds. Every limit has a default and a hard ceiling; none can be set to zero or to "unbounded". The full table, with each ceiling and what a person can do at each stop, is in [limits.md](limits.md).

A limit is written `{ max: <number>, action: <action> }`: `max` is the limit and `action` is `stop`, `park` or, for size limits only, `warn`. `fix.max_growth` has a `percent` and a `floor_lines` in place of `max`.

| Key                                 | Default                                           | Meaning                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `excluded_paths`                    | `[]`                                              | Path patterns left out of the size limits.                                                                                                   |
| `lockfiles`                         | built-in list                                     | Lockfiles left out when their manifest is in the same directory, in the base branch too: entries with a `lockfile` name and its `manifests`. |
| `pr.max_changed_lines`              | `{ max: 1000, action: stop }`                     | Changed lines of the pull request.                                                                                                           |
| `pr.max_files`                      | `{ max: 60, action: stop }`                       | Files changed by the pull request.                                                                                                           |
| `file.max_lines`                    | `{ max: 1000, action: warn }`                     | Length of a file the pull request made too long, or longer.                                                                                  |
| `fix.max_changed_lines_per_round`   | `{ max: 300, action: stop }`                      | Lines one fixer round may change.                                                                                                            |
| `fix.max_growth`                    | `{ percent: 50, floor_lines: 200, action: stop }` | How far fixer pushes may grow the pull request beyond its size at opt-in.                                                                    |
| `fix.max_rounds_per_head`           | `{ max: 2, action: stop }`                        | Fixer rounds at one commit.                                                                                                                  |
| `fix.max_rounds_per_pr`             | `{ max: 8, action: park }`                        | Fixer rounds over the life of the pull request.                                                                                              |
| `review.max_rounds_per_head`        | `{ max: 2, action: stop }`                        | Internal review rounds at one commit.                                                                                                        |
| `review.max_rounds_per_pr`          | `{ max: 10, action: park }`                       | Internal review rounds over the life of the pull request.                                                                                    |
| `external.max_rounds_per_head`      | `{ max: 3, action: stop }`                        | External review rounds at one commit.                                                                                                        |
| `external.max_rounds_per_pr`        | `{ max: 8, action: park }`                        | External review rounds over the life of the pull request.                                                                                    |
| `external.max_unanswered_per_head`  | `{ max: 3, action: stop }`                        | Requests to external reviewers at one commit that ended without a verdict.                                                                   |
| `external.max_unanswered_per_pr`    | `{ max: 12, action: park }`                       | The same over the life of the pull request.                                                                                                  |
| `update.max_attempts_per_file`      | `{ max: 2, action: stop }`                        | Attempts of a model at one conflicting file since the last confirmed success on it.                                                          |
| `update.max_rounds_per_pr`          | `{ max: 5, action: park }`                        | Conflict resolutions by a model over the life of the pull request, plus base-branch updates that led to a new review.                        |
| `max_elapsed`                       | `{ max: 12h, action: park }`                      | Time in which its jobs were running since the loop started.                                                                                  |
| `no_progress.max_repeated_findings` | `3`                                               | Times a finding may come back after a fix round, whatever the fixer answered.                                                                |
| `no_progress.stalled_rounds`        | `3`                                               | Rounds in a row without fewer findings, or with only findings that do not block.                                                             |
| `no_progress.flip_flop_rounds`      | `3`                                               | Rounds in a row with a new, different finding on the same lines.                                                                             |
| `no_progress.action`                | `park`                                            | What happens when the loop is not converging: `stop` or `park`.                                                                              |
| `park_timeout`                      | `7d`                                              | How long a parked pull request waits for a command.                                                                                          |

### `external_review`

| Key         | Default | Meaning                                                                                                                       |
| ----------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `reviewers` | `[]`    | Ids from the top-level `reviewers`. Empty: no external review, unless `review.external` asks for one, which is then an error. |
| `mode`      | `all`   | `all`: every reviewer must approve. `any`: one is enough. `quorum`: at least `quorum` must.                                   |
| `quorum`    | none    | Required in `quorum` mode; not larger than the number of reviewers.                                                           |

In every mode, a reviewer that asks for changes on the current commit blocks approval.

### `approval`

| Key                   | Default | Meaning                                                                                                                                            |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `human_approvals`     | `0`     | Approvals by humans required on the current commit. **Not built yet:** any value above 0 blocks every merge with a notice that names this setting. |
| `carry_on_base_merge` | `true`  | Keep an approval across a clean merge of the base branch whose files do not overlap the pull request's. **No effect yet.**                         |

### `gate`

The merge gate is a fixed, ordered list of conditions: `consent`, `trusted-author`, `hold`, `review-at-head`, `external-review`, `threads-resolved`, `checks-green`, `secrets-clean`, `vulns-within-policy`, `mergeable`, `not-draft`, `up-to-date`, `merge-window`, `budget`. Configuration can make the gate stricter, never looser: a condition cannot be removed.

| Key             | Default | Meaning                                                                                                                                                                                                                                                                                              |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on_unreadable` | `{}`    | A map from a condition to `refuse` or `wait`: what to do when its input cannot be read. `pass` is not accepted. **Not built yet:** a condition set to `refuse` blocks every merge with a notice that names this setting. An input that cannot be read is waited for, and refused when the wait ends. |
| `max_attempts`  | `5`     | Evaluations of a waiting gate before it stops with one notice.                                                                                                                                                                                                                                       |
| `retry_delay`   | `2m`    | The delay between those evaluations.                                                                                                                                                                                                                                                                 |

### `rules`

The optional rules of the repository: host-computed conditions that need no model call, each off unless named here. [rules.md](rules.md) describes every rule, its parameters and how the rules differ from the built-in gate conditions.

Each key is a rule id. Its value is a mode (`off`, `advisory` or `required`) or a mapping with `mode` and the rule's parameters. An unknown rule id or parameter stops loading.

| Key                               | Parameters                         |
| --------------------------------- | ---------------------------------- |
| `conventional-title`              | `types`, `require_scope`, `scopes` |
| `description-not-empty`           | `min_length`                       |
| `linked-issue`                    | `require_keyword`                  |
| `required-labels`                 | `labels`, `match`                  |
| `branch-naming`                   | `patterns`                         |
| `human-approvals`                 | `count`                            |
| `tests-changed-with-source`       | `source`, `tests`                  |
| `changelog-fragment-required`     | `paths`, `exempt`                  |
| `forbidden-paths`                 | `paths`                            |
| `dependency-added-needs-approval` | `manifests`, `approvals`           |
| `lockfile-only-change`            | `lockfiles`, `manifests`           |
| `no-new-skip-markers`             | `patterns`, `paths`                |
| `commit-signoff`                  | `ignore_merges`                    |

```yaml
rules:
  conventional-title: required
  changelog-fragment-required: { mode: advisory, exempt: ["docs/**"] }
```

### `checks`

| Key                     | Default       | Meaning                                                                                                                                      |
| ----------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `required`              | `[]`          | Checks required in addition to the forge's own. Each is a name or glob, or `{name, source}`; see below.                                      |
| `ignore`                | `[]`          | Checks that never block, even when the forge requires them.                                                                                  |
| `use_branch_protection` | `true`        | Also wait for the checks the forge requires for the base branch, reported or not. See [Checks](checks.md).                                   |
| `allow_no_checks`       | `false`       | Treat a commit with no required check at all as green.                                                                                       |
| `skipped_passes`        | `false`       | Count a required check that was skipped as green.                                                                                            |
| `wait_timeout`          | `1h`          | How long to wait for pending checks before stopping with one notice.                                                                         |
| `rerun.infrastructure`  | `2`           | Automatic re-runs of a check that failed for an infrastructure reason, was cancelled or timed out.                                           |
| `rerun.flaky`           | `[]`          | Checks known to be flaky; each is re-run once before it counts as a failure.                                                                 |
| `failure_log_limit`     | `32KB`        | The most log text of failing checks handed to the fixer in one round, after redaction. See [checks.md](checks.md#the-log-of-a-failed-check). |
| `publish.enabled`       | `true`        | Publish Hail's own checks on the pull request, where the forge allows. **No effect yet.**                                                    |
| `publish.review`        | `hail/review` | The name of the check that shows the review state. **No effect yet.**                                                                        |
| `publish.gate`          | `hail/gate`   | The name of the check that shows the gate state. **No effect yet.**                                                                          |
| `setup`                 | `[]`          | Commands run once in a fresh workspace, such as installing dependencies.                                                                     |
| `commands`              | `[]`          | Commands run to verify a fix or a resolved conflict before it is pushed, such as lint and tests.                                             |

A required check that never reported is missing, and missing is not green. Checks count only for the current commit. In `{name, source}`, `source` is the stable id of the account or app that must have reported the check: `app:<id>`, `app:<id>:workflow:<path>` or `user:<id>` on GitHub (see [forges/github.md](forges/github.md)). Anything able to post a status can use any name, so a requirement written as a name alone is never satisfied, and the merge stops with a notice that asks you to bind it.

Each entry of `setup` and `commands` has a `name`, a `run` argument list and a `timeout` (default `15m`).

**Checking a fix before the push.** With `fix.verify_checks` on, Hail runs `setup` and then `commands`, in order, on the commit it is about to push. The first one that fails ends the run.

- **A failed command:** nothing is pushed. The fixer gets the command's name and the end of its output (at most `failure_log_limit`) and corrects its commits. That is one more fix round, so the limits of the fix loop decide how often it happens (`limits.fix.max_rounds_per_head`, by default 2 rounds at one commit, so one correction). At the limit Hail stops with one notice.
- **A command that cannot start or runs into its `timeout`, or a failed `setup` command,** says nothing about the fix. Hail does not push, keeps the work and posts one notice.
- In shadow mode the same checks run on a fix that is stored in place of a push. One that fails is corrected in the same way and is not stored.
- **A conflict that a model resolved** is checked in the same way, on the merge commit. No agent gets the output: a failed command, or one that could not run, ends in one notice and nothing is pushed. The attempt stays counted, and a `retry` command starts another. A merge without a conflict, which Hail makes alone, is not checked here.
- **No `commands`:** nothing runs before the push. The worker prints a warning when it starts, and `hail config check` prints a note. Set `fix.verify_checks` to `false` to accept this without the warning.
- The commands run in a clean copy of the commit (files only, without a `.git` directory), from its top directory, with the environment allowlist of the agents and no credentials. A command that needs the git history cannot be used here. The code they run is the pull request's, with the account of the worker and without a sandbox.
- A check that already failed before the fix fails here too, and the fixer is asked to repair it. Configure commands that pass on the base branch.

**Checking a fix claim.** Hail does not take the fixer's word that a finding is fixed. A claim names one test by file and name. Hail runs that test, and only its result in the runner's own report counts. `checks.claim_tests` says how; without a matching entry the claim is `unproven`.

**What an `unproven` claim means for the merge.**

- **A finding of Hail's own review** needs no person. That review is one comment and opens no review thread, so nothing is left to resolve. After the fix Hail reviews the new commit, and that review decides: when it passes, the finding no longer blocks. This is the normal case when `claim_tests` is empty. What you lose is the evidence of a test: the fix rests on the review alone.
- **A review thread of a person or an external reviewer** stays open until somebody resolves it, whatever the claim was judged. A resolved thread also needs an answer, and Hail's reply to an `unproven` claim is not one. See [reviewers.md](reviewers.md#threads-that-an-external-reviewer-opens).

`hail config check` prints a note for every repository with a fixer and no `claim_tests`. [`examples/full.yaml`](../examples/full.yaml) shows the setting in a whole configuration.

```yaml
checks:
  setup:
    - { name: install, run: [pnpm, install, --frozen-lockfile] }
  claim_tests:
    - files: ["**/*.test.js"]
      report: junit
      run:
        - node
        - --test
        - --test-reporter=junit
        - "--test-reporter-destination={report}"
        - "--test-name-pattern={name_pattern}"
        - "{file}"
```

| Key       | Default | Meaning                                                                                                                                                                                            |
| --------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `files`   | none    | Required. Globs of the test files this entry can run. The first entry that matches is used.                                                                                                        |
| `run`     | none    | Required. The command as an argument list. `{file}` is the test's file, `{name}` its name, `{name_pattern}` the name escaped for a regular expression, and `{report}` the file the report goes to. |
| `report`  | none    | Required. `junit` (JUnit XML) or `jest-json` (the JSON of Jest and Vitest).                                                                                                                        |
| `timeout` | `10m`   | Time limit of one run.                                                                                                                                                                             |

- The run happens in a clean copy of the claimed commit (files only, without a `.git` directory), after `setup`, from the nearest directory that is a package.
- Files in `fix.harness_paths` (manifests, runner configuration, task files) are the base branch's version, not the pull request's. When the pull request changes any of them, only a pass counts; anything else is reported as "could not tell".
- A test that fails is run on the base branch too. When it fails there as well, the result says nothing about the fix.
- **The test must fail without the fix.** Hail runs it a second time on the commit the fix started from, with the test files of the claimed commit (`fix.test_paths`) on top. If it passes there as well, the claim is `unproven`: a test that passes either way shows nothing.
- A test file that cannot be loaded on the old code, for example because it imports a function the fix adds, counts as failing only when the runner reports that test or that file as failed. When the runner did not start, wrote no report, or names neither, Hail cannot tell and the claim is `unproven`.
- Each claim is a run of its own, `setup` included, so a slow `setup` is paid once per claim.
- **This is evidence, not proof.** The test runs the pull request's own code with the account of the worker, without a sandbox, and that code could write a false report. The fixer may also have written the test. What Hail rules out is a claim without a test, a test that was never run, a test that passes without the fix, and a fixer that changes how the tests run. A test that fails on the old code only because it imports something new still counts, whatever it checks.

### `security`

Everything here is done by Hail itself with fixed rules; no model is involved. The scan of what Hail is about to push cannot be turned off: a hit means the push is refused and one notice names the file, line and rule, never the value.

| Key                                 | Default                        | Meaning                                                                                                     |
| ----------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `secret_scan.scan_pull_requests`    | `true`                         | Also scan the pull requests Hail reviews. A hit is a blocking finding.                                      |
| `secret_scan.entropy`               | `true`                         | Flag random-looking values assigned to names such as `token` or `password`.                                 |
| `secret_scan.forbidden_files`       | `[.env, .env.*, *.pem, *.key]` | Files that must not be added at all.                                                                        |
| `secret_scan.allow`                 | `[]`                           | Allowances: each has a `path` glob, a `rule` id, or both, and a required `reason`.                          |
| `secret_scan.inline_pragma`         | `hail:allow-secret`            | A comment that allows one line. Honoured only when the line is already on the base branch.                  |
| `vulnerabilities.sources`           | `[]`                           | Where vulnerability findings come from; see below. Empty: no vulnerability check.                           |
| `vulnerabilities.block_severity`    | `high`                         | A vulnerability the pull request introduces blocks at or above this: `low`, `moderate`, `high`, `critical`. |
| `vulnerabilities.block_preexisting` | `false`                        | Also block on vulnerabilities that were already on the base branch. By default they are only reported.      |
| `vulnerabilities.required`          | `true`                         | A scanner error or timeout blocks the merge.                                                                |
| `vulnerabilities.max_age`           | `24h`                          | How long a scan result counts. After that the same commit is scanned again, because advisories change.      |
| `risky_changes`                     | `[]`                           | Classes of change that need a human or raise a finding; see below.                                          |

Allowances come from this file only. A pull request cannot allow-list itself.

A vulnerability source has a `type`:

| `type`              | Keys                                                                                          | Meaning                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `forge-alerts`      | none                                                                                          | The forge's own dependency alerts, where it has them.                            |
| `dependency-review` | none                                                                                          | The forge's dependency review of the pull request.                               |
| `command`           | `name`, `run`, `format` or `mapping`, `timeout` (default `5m`), `config_files` (default `[]`) | An audit command run by Hail. Exactly one of `format` and `mapping` is required. |

`format` names an output Hail can read directly: `pnpm-audit`, `npm-audit`, `pip-audit`, `cargo-audit` or `osv-scanner`. For any other tool that prints JSON, `mapping` gives dotted paths into the output: `items` (the list of findings), and within one finding `id`, `severity` and optionally `package`.

The first element of `run` is a program name or an absolute path. A relative path would name a file of the pull request and is refused. `config_files` lists globs of files in the repository that configure the tool, such as its ignore list: Hail takes them from the base branch, so a pull request cannot change them. The files of common package managers are treated this way without being listed.

Each entry of `risky_changes`:

| Key        | Default | Meaning                                                                                                      |
| ---------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `id`       | none    | Required and unique. Appears in findings and notices.                                                        |
| `paths`    | none    | Globs. The rule matches a change to any matching file.                                                       |
| `detect`   | none    | A built-in detector: `lockfile-without-manifest` or `dependency-added`. Exactly one of `paths` and `detect`. |
| `action`   | none    | Required. `require-approval` (a human must approve) or `finding` (raise a finding).                          |
| `severity` | `MAJOR` | The severity of the finding.                                                                                 |

### `merge`

| Key                            | Default  | Meaning                                                                                                                                                                                                                                                      |
| ------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strategy`                     | `squash` | `squash`, `merge`, `rebase` or `fast-forward`. It must be one the forge and the repository allow.                                                                                                                                                            |
| `mode`                         | `direct` | Who merges and how; see below.                                                                                                                                                                                                                               |
| `title_template`               | forge's  | The commit title.                                                                                                                                                                                                                                            |
| `body_template`                | forge's  | The commit body.                                                                                                                                                                                                                                             |
| `allow_emulated_head_guard`    | `false`  | Merge on a forge that cannot bind a merge to a commit itself, where Hail re-reads the head immediately before and verifies after. Weaker than a native guard, so off unless you opt in; without it Hail refuses to merge on such a forge. **No effect yet.** |
| `allow_unreviewed`             | `false`  | Allow merging while neither `review.internal` nor `review.external` is `required`. Without it such a configuration does not load, unless `mode` is `manual` or `dry-run`.                                                                                    |
| `co_author_trailers`           | `true`   | Add co-author trailers to the merge commit. **No effect yet.**                                                                                                                                                                                               |
| `delete_branch`                | `false`  | Delete the head branch after the merge. Never a branch another open pull request targets.                                                                                                                                                                    |
| `ready_label`                  | none     | In `manual` mode: the label that marks a pull request ready. **No effect yet.**                                                                                                                                                                              |
| `windows`                      | `[]`     | When merging is allowed. Empty: always. Each has `days` (`mon` to `sun`), `from` and `to` (`"09:00"`).                                                                                                                                                       |
| `timezone`                     | `UTC`    | The IANA time zone the windows are in.                                                                                                                                                                                                                       |
| `freeze`                       | `[]`     | Periods in which nothing merges. Each has `from`, `to` (timestamps with an offset) and a `reason`.                                                                                                                                                           |
| `close_linked_issues`          | `false`  | Close issues the pull request says it resolves. **No effect yet.**                                                                                                                                                                                           |
| `notify_on_red_default_branch` | `false`  | Post one notice when the default branch goes red after a merge. Hail never reverts by itself. **No effect yet.**                                                                                                                                             |

Modes:

| `mode`       | Meaning                                                                     |
| ------------ | --------------------------------------------------------------------------- |
| `direct`     | Hail merges through the forge's API, naming the commit it expects to merge. |
| `auto-merge` | Hail arms the forge's own auto-merge.                                       |
| `queue`      | Hail adds the pull request to the forge's merge queue.                      |
| `manual`     | Hail only marks the pull request ready; a human merges.                     |
| `dry-run`    | Hail logs what it would do and merges nothing.                              |

Templates may use the placeholders `{number}`, `{repo}`, `{title}`, `{author}` and `{head_sha}`, and no others. A window whose `to` is earlier than its `from` runs past midnight.

### `sync`

What to do when the base branch has moved. An update is always a merge of the base into the pull request's branch: never a rebase, never a force-push.

| Key                  | Default      | Meaning                                                                                                                                                                                   |
| -------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`             | `merge-base` | `merge-base`: Hail updates the branch. `require-human`: one notice asks a human. `never`: leave it.                                                                                       |
| `require_up_to_date` | `false`      | The branch must contain the tip of the base before a merge.                                                                                                                               |
| `resolve_conflicts`  | `true`       | Hand a real content conflict to the `resolve` role.                                                                                                                                       |
| `max_attempts`       | `3`          | Attempts to update a branch before stopping with one notice.                                                                                                                              |
| `backoff`            | `10m`        | The delay between those attempts.                                                                                                                                                         |
| `lockfiles`          | `[]`         | Lockfiles rebuilt by a command, never merged as text. Each has a `path` glob, a `regenerate` argument list and a `timeout` (default `10m`). See [below](#lockfiles-rebuilt-by-a-command). |

#### Lockfiles rebuilt by a command

When a merge of the base branch conflicts in a lockfile, or both sides changed one, the host rebuilds it with the command you configure. The first entry whose `path` matches is used; a `path` without a `/` matches the name in any directory. Without an entry, a conflict in a file that Hail knows as a lockfile is left to a person, and no model is asked about it.

```yaml
sync:
  lockfiles:
    # npm
    - path: package-lock.json
      regenerate: [npm, install, --package-lock-only, --ignore-scripts, --no-audit, --no-fund]
    # pnpm
    - path: pnpm-lock.yaml
      regenerate:
        [pnpm, install, --lockfile-only, --ignore-scripts, --ignore-pnpmfile, --no-frozen-lockfile]
    # Yarn 2 and later
    - path: yarn.lock
      regenerate: [yarn, install, --mode=update-lockfile, --no-immutable]
```

Yarn 1 has no option that only writes the lockfile. `[yarn, install, --ignore-scripts, --non-interactive]` installs into the throwaway tree and works when `node_modules` is in `.gitignore`.

How it runs:

- **The command is yours.** It is an argument list, started without a shell, and nothing from the pull request becomes part of it. The program must be installed for the worker: write its name, or its full path. It is looked up once, when the worker starts, in the full directories of the worker's `PATH`, never in a checkout. A path relative to the repository is not accepted, and neither is any program while `PATH` holds a directory below the work roots. A program that is not found is logged as `lockfile.program-missing`, and its lockfile is left to a person.
- **In a clean copy of the merged files,** in the directory of the lockfile. There is no `.git`, and nothing that git ignores. The lockfile starts as the base branch's version, or as git merged it when its lines did not conflict.
- **With the agents' environment allowlist and an empty home directory.** It gets no code-host credential, no agent key and no registry login, so a lockfile that needs a private registry cannot be rebuilt this way.
- **It may use the network.** Hail does not block it, and a package manager needs its registry to resolve versions. The names it asks for come from the pull request's manifests, and so can the addresses: a manifest may name a URL as a dependency. If that matters, limit what the worker's host can reach.
- **Under `timeout`.** The whole process tree is ended with it, and the copy is removed.
- **Only that lockfile is taken back.** When the command changes, adds or deletes any other file that git would track, nothing is used.
- **Not when the pull request changes the package manager's settings.** A setting that chooses a program, a plugin, a hook or a registry must be the base branch's. Otherwise nothing is started and a person is asked. See [below](#which-settings-are-compared).

Whenever it does not work out, a person is asked, with one notice.

Choose a command that runs no code from the repository. The options above switch off package scripts. They do not cover everything: a tool can run code to learn what a package depends on, such as the build backend of a Python package named by its path or address. The command has the rights of the worker's account. With `--ignore-pnpmfile` the lockfile is built without your pnpm hooks; if the repository relies on them, leave the option out and trust the hooks of the base branch.

##### Which settings are compared

Hail compares the merged files with the base branch, in every directory. When it cannot read a file with certainty, or a settings file is a symbolic link, it asks a person.

| Tool                | Any change asks a person                                                                                                     | Only these parts ask a person                                                                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pnpm                | `.npmrc`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `package.json5`                                                                  | `pnpm-workspace.yaml`: everything but `packages`, `catalog`, `catalogs`, `overrides` and `patchedDependencies`, and every file the settings name. With `include`, always. `pnpm-lock.yaml`: the versions of pnpm and of its config dependencies |
| npm, Yarn, Corepack | `.npmrc`, `.yarnrc`, `.yarn/`, `yarn.config.cjs`, `.corepack.env`, `.env` and `.env.*`                                       | `.yarnrc.yml`: as `pnpm-workspace.yaml`, so also the file `yarnPath` names                                                                                                                                                                      |
| All of these, Bun   | `bunfig.toml`                                                                                                                | `package.json` and `package.yaml`: `packageManager`, `packageManagerMigration`, `devEngines`, `engines.runtime`, `dependenciesMeta`, `trustedDependencies`, the scripts an install runs, and `pnpm` without its dependency data                 |
| uv, Poetry          | `uv.toml`, `poetry.toml`, `.python-version`, `.python-versions`, `setup.py`                                                  | `pyproject.toml`: everything outside `[project]`, `[dependency-groups]` and the dependency tables of Poetry                                                                                                                                     |
| Cargo               | `.cargo/config.toml`, `.cargo/config`, `rust-toolchain.toml`, `rust-toolchain`                                               |                                                                                                                                                                                                                                                 |
| Go                  |                                                                                                                              | `go.mod` and `go.work`: the `go` and `toolchain` lines                                                                                                                                                                                          |
| NuGet               | `NuGet.config`                                                                                                               |                                                                                                                                                                                                                                                 |
| Composer            |                                                                                                                              | `composer.json`: `config`, `repositories` and `scripts`                                                                                                                                                                                         |
| Bundler, Gradle     | `Gemfile`, `gems.rb`, `*.gemspec`, `.bundle/`, `*.gradle`, `*.gradle.kts`, `gradle/wrapper/`, `gradlew`, `gradle.properties` |                                                                                                                                                                                                                                                 |

What this means in practice:

- **pnpm fetches and runs another version of itself** when `packageManager` or `devEngines` names one, and so does Corepack. A version bump in a pull request therefore goes to a person.
- **A setting that is new in pnpm or Yarn asks a person too,** because everything but the named dependency data is compared.
- **The manifests of Bundler and Gradle are programs.** Their lockfiles are rebuilt only while the pull request leaves those manifests as they are in the base branch.

The limits:

- **A tool that is not in the table is not covered at all.** Hail does not know its settings, so a pull request can change them and the command uses them. Configure a command for such a tool only if you trust everyone who can open a pull request Hail works on.
- Other files that covered settings load are covered only for `pnpm-workspace.yaml` and `.yarnrc.yml`, and only the files named there. What a hook of the base branch imports, or what a Cargo configuration includes, is not followed.
- Version managers that choose a program by a file in the repository, such as asdf, mise or Volta, are not covered. Give the full path of the real program instead of their shim.
- Dependencies are data. A pull request can add a package from any address its manifest can name.
