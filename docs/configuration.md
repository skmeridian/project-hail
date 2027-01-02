# Configuration

Project Hail (HAIL: Human AI Loop) is configured by one YAML file, `hail.config.yaml`. This page is the reference for every setting.

**Status: pre-alpha.** The schema, the loader and the per-repository resolution described here exist and are tested (`src/config`). `hail worker` runs with it. A repository is in shadow mode unless it says `mode: live`, which only a GitHub repository can. A setting that is marked "No effect yet" is read and ignored. [Try Hail in shadow mode](try-shadow-mode.md) has a complete file. Settings may still change before v0.1.

Two examples, both checked by the test suite:

- [`examples/minimal.yaml`](../examples/minimal.yaml): one forge, one agent, one repository, one test command, defaults for the rest.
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

Wherever the configuration names an account that holds trust (`trust.maintainers`, `trust.command_authors`, `trust.bot_authors`, `authz.roles.<role>.users`, `authz.blocked`, `forges.<id>.foreign_bots`, `forges.<id>.bot_id`, `reviewers.<id>.accounts`), it takes the forge's **stable account id**, never a login. A login can be renamed, and a deleted login can be registered again by someone else; the id cannot. Write an entry in one of two ways:

```yaml
maintainers:
  - "1001" # the id alone, as a quoted string
  - { id: "1002", login: bob } # the id, with the login for people reading the file
```

The id decides. The login is display only: it grants nothing, Hail never looks an id up from it, and it may be out of date without any effect. (One exception, which only takes away: the `login` of `foreign_bots` and `bot_login`.) A bare login is refused when the file is loaded.

An id is digits (GitHub, GitLab, Gitea and Forgejo) or a UUID, with or without braces, exactly as the forge reports it (Azure DevOps, Bitbucket). Quote it, so YAML reads it as text. To find one, ask the forge's user API for the account (on GitHub, `GET /users/<login>` returns `id`), or read the `sender` of a webhook delivery from that account. See [authorization.md](authorization.md).

## Checking a configuration

`hail config check [<file>]` validates a configuration exactly as Hail does at start and prints the result. Without a file it reads what Hail itself would read: `HAIL_CONFIG` (inline YAML or base64), else the file named by `HAIL_CONFIG_FILE`, else `hail.config.yaml` in the working directory. It exits 0 when the configuration loads and nothing in it keeps `hail worker` from starting, else 1; with `--strict` a warning also exits 1. A usage error exits 2. The logic is `checkConfig` in `src/config/check.ts`. It reports:

- **Problems**: everything that stops the configuration from loading, all at once. Unknown keys are refused, exactly as when Hail starts.
- **`hail worker` does not start with it**: settings that load and that a worker refuses, all at once: no `routing.instance_id`, no `workspace.root` or `workspace.host_root`, agents that write without a sandbox while `workspace.accept_detection_only` is `false` and `workspace.run_as` is not set, a live repository on another code host than GitHub, no repository to serve, or a merge Hail would send with `auto-merge` or `fast-forward`. The worker asks the same lists (`src/config/checks/workerStart.ts`, `src/config/checks/unbuiltMerge.ts`), so the two cannot disagree. A worker without `--capabilities agent` needs no directories. Machine-dependent checks of files, programs, accounts, database access, WSL and `run_as` run at worker start.
- **Warnings**: things that do not stop loading, such as a declared secret that nothing refers to, a listed repository that `routing.owned_repos` leaves out, or an account with a role that is also in `foreign_bots`.
- **Notes**: choices worth seeing that are not problems, such as a command word that is still the default while `foreign_bots` names another bot. They never fail `--strict`.
- **Stages**: for each repository, which reviews run, whether the fixer runs, which security scans run and who merges. See [stages.md](stages.md).
- **Agents**: for each repository, one line per role with its agents, whether they rotate, and what keeps the roles apart.
- **Effective values**: for the installation and for each repository, one `path = value` line per setting, with every default and every override applied. This is the answer to "what will Hail actually do for this repository?".

With `--online` it then asks the code host of every served repository whether Hail could work there. It uses the configured credentials and sends reads only; whether a credential can write is never tried. Without the flag no secret is resolved and nothing is sent. It needs no database.

| Question                                                                                                           | When the answer is no                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Does the code host show the repository to Hail?                                                                    | problem                                                                                   |
| Can `git` read it with what a worker would use? (`git ls-remote`, run on this machine)                             | problem                                                                                   |
| Is `auth.read_token` read-only? Asked as a worker does at its start; see [github.md](forges/github.md)             | problem, or a warning when it is not proven and `accept_unproven_read_token` accepts that |
| Can the rules of the default branch be read, and do they let Hail merge at all?                                    | warning with the reason of the merge gate, which refuses every merge into that branch     |
| Does the opt-in label exist, in the letter case of the configuration?                                              | problem                                                                                   |
| Is every id of a maintainer, contributor, operator, external reviewer and `bot_id` an account?                     | problem; a login beside the id that is another one now is a warning                       |
| Can any maintainer opt a pull request in? (not a bot, not in `authz.blocked`; teams and forge roles are not asked) | problem                                                                                   |

A problem exits 1. What could not be asked, for example because the code host did not answer, is a warning. Only when the code host does not even answer the first question, nothing is known about that repository, and that is a problem. It cannot see which App permissions for writing are missing.

With `--here` it looks at the machine it runs on. Use it where the worker will run, as the same user and with the same variables. Nothing is started or written:

| Question                                                                                                            | When the answer is no                                         |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Are `workspace.root` and `workspace.host_root` there, and kept from the agents? Asked as a worker does at its start | problem, or a warning when `accept_detection_only` accepts it |
| Is the program of every agent that a role names on `PATH`, or at the full path in `command`?                        | problem                                                       |
| Is the program of every command in `sync.lockfiles` there?                                                          | warning                                                       |
| Are the workspace directories kept out of `PATH`?                                                                   | warning                                                       |
| Is a variable with its API key set?                                                                                 | problem                                                       |
| For a subscription: is the variable set that says where its sign-in is?                                             | warning                                                       |

It does not try whether a sign-in or a key is still valid, and it does not look at the database.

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
| `accounts`      | no       | How many runs may share one vendor sign-in.                  |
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
| `website`       | no       | Optional status site publishing or local serving.            |
| `defaults`      | yes      | Per-repository settings applied to every repository.         |
| `repos`         | yes      | The repositories Hail serves, each with its own overrides.   |

## `version`

Must be `1`. A file without it, or with a version this build does not know, is rejected.

## `website`

Optional. Configure `push` to publish snapshots to the Cloudflare site, or `local` to serve the site from Hail with `hail site`. Both can be set. The Cloudflare Worker exists in `deploy/cloudflare`; it has not been uploaded or run there.

`website.changes` says what people may change on the website. The website shows them under Settings to the people who may change them. With `enabled: true`, the report to the website also holds these: the settings of the closed list that can be changed there, with their values, where each comes from, and who changed it; the names of your agents and the models they may get; your limits; the accounts that may change something and their repositories; and what became of each change of the last day. No other setting leaves the machine. When this is larger than 64 KiB, only the accounts and the results go. `hail publish-status` needs a login of `hail_publisher` for it ([Ask Hail](ask-hail.md)).

When a change arrives, it is checked every minute: the person has to be on `changes.accounts` and be `maintain` or `admin` of the repository on the code host, or `admin` of every served one for a change that reaches them all; the settings have to be the ones the person saw; and the file has to allow the value. It is followed as a whole or not at all, and refused after an hour. The same people may move an issue or a pull request in the line: next, a position, not now, or back to the automatic place. That needs no restart, and it is refused when somebody else moved it meanwhile or when it is finished. Every command that has the database reads the file, lays stored changes on top, and judges both together. When one change does not fit, none is used, the file counts alone, and no worker starts an agent until it is corrected. `hail config check --stored` shows the changes, and `hail config reset-website --yes` takes them all away. `hail status` uses the file.

A running `hail worker --mode loop` and `hail serve` look for changes every 15 seconds. They take them up by ending, and their service starts them again: a minute after the last change, five minutes after the first at the latest, and at the next look when a change with an end is over. The worker takes no new long job from then on and ends when the running ones are done; short jobs go on meanwhile. A worker whose changes were refused ends as soon as the file and the changes fit again. A process that is not a service has to be started again by you.

To shut the website out at once, set `enabled: false` and restart the worker and `hail serve`: they read the file only when they start. When the stored changes cannot be read while a worker runs, it goes on with the settings it started with and logs `config.site-look.error`.

```yaml
website:
  changes:
    enabled: true
    accounts: ["1001"]
    max:
      build.attempts: 4
    loosen: [build.oversized]
    models:
      helper: ["example-model"]
```

| Key                   | Default | What it does                                                                                                                                                                 |
| --------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changes.enabled`     | `false` | Whether changes made on the website count. While it is off, nobody looks for any.                                                                                            |
| `changes.public_keys` | `[]`    | The public keys of the website (`ed25519-public:` and the key in base64url), at most two, so that a key can be replaced. Without one no change can arrive.                   |
| `changes.accounts`    | `[]`    | Account ids of the people who may. They also need the rights on the code host.                                                                                               |
| `changes.max`         | none    | How far a limit can be raised, by its path. Without an entry it can only be lowered.                                                                                         |
| `changes.loosen`      | none    | Which of `build.enabled`, `build.oversized`, `build.plan_approval.mode` and `build.plan_approval.labels` can ask a person less than the file says. They can always ask more. |
| `changes.models`      | none    | The models an agent may get, by agent. An agent and a model that the file brings together already need no entry.                                                             |

What can be changed is a closed list: for each role the agents, the model, the effort and the backups; for `build` whether it is on, what happens with work that is too big, the approval of plans, the order of labels, and its limits; the limits on rounds and on running time. Nothing else can ever be changed there, among it commands, sign-ins, repositories, people, `mode` and `merge`. The list is written so that a website in the wrong hands cannot do more than the file allows.

```yaml
website:
  push:
    url: https://status.example.com/snapshot
    every: 2m
    readers:
      - accounts: ["1001"]
        repos: all
  local:
    origin: http://localhost:8081
    readers:
      - accounts: ["1001"]
        repos: all
```

| Key                       | Default | What it does                                                                                                                                                                         |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `push.url`                | none    | Where `hail publish-status` sends the report. HTTPS only, without user, password, query or fragment.                                                                                 |
| `push.every`              | `2m`    | How often a report comes, from `2m` to `30m`. The page uses it to say when a report is late. It starts nothing: `hail-publish.timer` does, every 2 minutes, so change both together. |
| `push.readers`            | none    | Who may see what. 1 to 100 entries, and each is one view of its own. Whoever is taken out sees nothing from the next report on.                                                      |
| `push.readers[].accounts` | none    | 1 to 200 account ids (digits), all of one code host: the one the page signs people in with. An account can be in one entry only.                                                     |
| `push.readers[].repos`    | none    | `all`, or a list of repositories under `repos`. `all` are the ones that are enabled and whose `mode` is not `off`; the others are left out of a list too.                            |
| `local.origin`            | none    | The address people open. HTTPS, or `http://localhost:<port>` on this computer. See [the set-up](deployment.md#the-site-on-the-computer-that-runs-hail).                              |
| `local.readers`           | none    | Who may see what, as in `push.readers`. The two lists are separate.                                                                                                                  |

`hail publish-status` needs `HAIL_READ_DATABASE_URL`, the [account that only reads](ask-hail.md), and `HAIL_WEBSITE_PUSH_SECRET`, at least 32 characters, which signs each report. `hail site` needs `HAIL_READ_DATABASE_URL` and `HAIL_WEBSITE_SESSION_SECRET`, `HAIL_WEBSITE_GITHUB_CLIENT_ID`, and `HAIL_WEBSITE_GITHUB_CLIENT_SECRET`. To let people change settings there it also needs `HAIL_WEBSITE_CHANGES=on`, `HAIL_WEBSITE_CHANGE_KEY` with the private line of the key, and a login in `hail_publisher`; without that login it shows the status and no settings. The origin is read from `website.local.origin`, never from the environment.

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

| Key                       | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                    | none    | Required. `github`, `gitlab`, `azure-devops`, `bitbucket` or `gitea`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `base_url`                | cloud   | The API base URL of a self-hosted instance. An http(s) URL without credentials.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `auth`                    | none    | Required. How Hail proves its identity; see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `bot_login`               | none    | The bot account's login. Needed for `reviewer` consent and shown in logs. It identifies nothing for authorization.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `bot_id`                  | none    | Required. The bot account's stable id (digits or a UUID, quoted). Hail recognises its own writes, comments and review requests by this, never by `bot_login`.                                                                                                                                                                                                                                                                                                                                                              |
| `operator_token`          | none    | A secret reference to a human account's token, used only where a forge or an external reviewer ignores bot accounts.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `allow_ci_reruns`         | `false` | GitHub only. Lets Hail start the failed jobs of a run again when checks failed in a merge queue for a reason outside the code. Needs the permission Actions: write, which allows more than that; see [Re-running checks](forges/github.md#re-running-checks).                                                                                                                                                                                                                                                              |
| `foreign_bots`            | `[]`    | Accounts of other bots on this forge, each by its stable id (see [Accounts](#accounts)). Each entry is an id, or a mapping with `id` and an optional `login`. Their comments are never commands, nothing they post is trusted, and their approvals count for nothing. A push by one of them is a new commit and is reviewed like any other. That holds as well when such a bot works from the account of a person who is listed as a maintainer. The `login` is a second net: an account with it is taken for the bot too. |
| `webhook.enabled`         | `true`  | Receive webhooks from this forge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `webhook.secret`          | none    | A secret reference. Required while webhooks are enabled: a request that cannot be verified is never parsed.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `webhook.previous_secret` | none    | A secret reference. The secret before a rotation: deliveries signed with it are accepted too. See [Receiving webhooks](deployment.md#receiving-webhooks).                                                                                                                                                                                                                                                                                                                                                                  |
| `polling.enabled`         | `false` | Poll the forge for recently updated pull requests instead of, or in addition to, webhooks.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `polling.interval`        | `2m`    | How often to poll. For more than 500 open pull requests, see the request counts in [the polling README](../src/pipeline/poll/README.md#requests-per-poll).                                                                                                                                                                                                                                                                                                                                                                 |
| `polling.lookback`        | `1h`    | Every poll lists every open pull request, whatever its age. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `polling.checks_interval` | `5m`    | Without webhooks: how soon a merge that waits for checks asks for them again. Less than a minute counts as a minute, more than an hour as an hour. Each look costs about 20 to 25 requests on GitHub.                                                                                                                                                                                                                                                                                                                      |
| `pacing.write_spacing`    | `1s`    | Minimum gap between two writes of one account to the forge. A merge may wait for its turn 10 seconds plus twice this gap; after that everything is checked again.                                                                                                                                                                                                                                                                                                                                                          |
| `pacing.min_remaining`    | `100`   | Requests of the hourly limit that are kept for finishing what was begun: at least this many, at least 5 % of the limit, at most half of it. With fewer left, no review, fix or poll starts until the reset; results, holds, notices, the gate and merges go on.                                                                                                                                                                                                                                                            |

Each forge needs `webhook` or `polling` enabled; otherwise no event would ever arrive.

`auth` has a `type`:

| `type`              | Keys                                                                                                                                                                                                                                                                                                                                                                                                   | Available for  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `app`               | `app_id`, `private_key` (secret reference), `installation_id` (optional, no effect yet)                                                                                                                                                                                                                                                                                                                | `github`       |
| `token`             | `token` (secret reference), `username` (optional), `read_token` (optional secret reference: a read-only token of the same account; when set, reads and clones use it and `token` is used for writes only; [checked at start](forges/github.md#a-token-that-can-only-read)), `accept_unproven_read_token` (`false`; `true` lets a worker clone with a `read_token` that nothing proves to be read-only) | every kind     |
| `service-principal` | `tenant_id`, `client_id`, `client_secret` (secret reference)                                                                                                                                                                                                                                                                                                                                           | `azure-devops` |

`app_id`, `installation_id`, `tenant_id` and `client_id` may be written directly or as a reference. Only GitHub is a reference adapter; the other kinds are planned and will be labelled experimental until verified against a live instance.

## `agents`

A map from an agent id of your choosing (lowercase letters, digits, `-`) to one runner. At least one is required. An agent has a `type`: `cli` runs an agent command-line tool through an adapter; `direct` calls a model API from inside Hail, with no CLI, which is how open and self-hosted models are used.

Keys for both types:

| Key                    | Default  | Meaning                                                                                                                                                             |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                | none     | The model id. Optional for `cli` (the CLI's own default applies), required for `direct`.                                                                            |
| `effort`               | none     | `low`, `medium`, `high` or `max`. Adapters map it to their own setting.                                                                                             |
| `auth.mode`            | see text | `subscription` or `api-key`; see below.                                                                                                                             |
| `auth.api_key_env`     | none     | Names of the environment variables that hold API keys. Names only.                                                                                                  |
| `auth.config_home_env` | none     | The variable that points a CLI at its configuration home, when it has one.                                                                                          |
| `timeout`              | `2h`     | The last bound on one run, however busy it is. See below.                                                                                                           |
| `idle_timeout`         | `20m`    | A run that shows no sign of life for this long is stopped. See below.                                                                                               |
| `family`               | none     | The vendor or model family behind the agent, in your own words. `hail config check` compares it between the fixer and the external reviewers. Nothing else uses it. |
| `env_passthrough`      | `[]`     | Other environment variables the agent may inherit, such as a proxy setting. Never a code-host credential.                                                           |
| `local`                | `false`  | The endpoint is local: no usage breaker applies, and "model not loaded" is treated as temporary.                                                                    |
| `max_output_tokens`    | none     | Upper bound on output tokens, for runners that can enforce one.                                                                                                     |

The two time limits do different jobs. `idle_timeout` is the normal way a stuck run ends: a run counts as alive for as long as it produces output, however long it takes. A quiet test or install counts as alive too, as long as a process under the agent uses the processor (2 seconds in a minute). A command that only waits, for a container or a server, does not: set `idle_timeout` above the longest such wait. Where Hail cannot see the processes (an image without `ps`), a tool call the agent waits for counts as alive for up to 60 minutes. After its final answer an agent gets two minutes of silence, whatever `idle_timeout` says. `timeout` is only the last bound, for a run that prints for ever; it is always on. A run that reaches it is reported as timed out and never counts as a review verdict or a finished fix, even when it had printed an answer. A process that is stopped from outside sooner than `timeout` (a container job's own time limit, a unit's stop timeout) cuts agent runs short, so give it more time than `timeout`, or lower `timeout`.

Authentication (`auth`):

- `subscription`: the CLI's own signed-in session. API-key variables are removed from the agent's environment so the CLI cannot silently bill an API account. Only for `cli` agents, and it cannot be combined with `api_key_env`.
- `api-key`: the variables named in `api_key_env` are passed through. With none named, the agent gets no credential at all, which is the normal case for a local endpoint.

A `cli` agent must state `auth` explicitly, because it decides who is billed. A `direct` agent defaults to `api-key` with no key.

Keys for `type: cli`:

| Key          | Default | Meaning                                                                                                            |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `adapter`    | none    | Required. The id of an agent CLI adapter, or a path to one.                                                        |
| `command`    | adapter | The executable, when it is not the adapter's default. A name on `PATH` or a full path; a relative path is refused. |
| `extra_args` | `[]`    | Extra arguments appended to the adapter's own.                                                                     |
| `account`    | none    | The entry of [`accounts`](#accounts) this agent's sign-in belongs to. Only with `subscription`.                    |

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

## `accounts`

A map from a name of your choosing to one vendor account that agents use through their sign-in (`auth.mode: subscription`). An agent joins it with `account: <name>`.

| Key         | Default  | Meaning                                                                                                                                                            |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `max_runs`  | see text | Agent runs of this account at the same time, over all hosts. Omitted: `1` when the CLI of one of its agents renews its sign-in file (`codex`), otherwise no limit. |
| `when_busy` | `wait`   | `wait`: a job waits until a place is free. `failover`: the role's failover agent takes the run, and the job waits only when none can.                              |

```yaml
agents:
  codex-fast: { type: cli, adapter: codex, auth: { mode: subscription }, account: team-codex }
  codex-deep: { type: cli, adapter: codex, auth: { mode: subscription }, account: team-codex }
accounts:
  team-codex: { max_runs: 1 }
```

- **Without an `account`,** the subscription agents of one host that use the same sign-in directory variable (`CODEX_HOME`, for example) count together, with the default limit, and wait.
- **A sign-in used on more than one host needs a name.** Hail cannot see that two hosts share it, so without a name each host counts only its own runs.
- **Hail counts its own runs only.** A session you start yourself with the same sign-in is not seen. Give Hail a sign-in directory of its own (see [runners.md](runners.md#runs-that-share-a-sign-in)).
- **After a crash of a worker** its run gives the place back once `jobs.lease` has passed and its agent is known to have ended. **When its host never comes back,** nobody can confirm that, and the place stays taken until the run's `timeout` plus one hour have passed since the run started: 3 hours with the default `timeout` of `2h`. This holds for the other hosts too when they share the `account`.
- A waiting job spends no attempt. It looks again after 30 seconds, and less often the longer it waits, up to every 10 minutes. It counts against `jobs.max_deferrals`.

## `reviewers`

A map from a reviewer id to one external reviewer: a second opinion outside the agent loop. Repositories choose reviewers in `external_review`. A reviewer has a `type`:

| `type`            | Keys                                                                                                                     | What it is                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `comment-pattern` | `accounts`, `approve_pattern`, `commit_pattern`, `changes_pattern`, `decline_pattern`, `summon_comment`, `summon_marker` | An account whose comments follow recognisable patterns. |
| `native-review`   | `accounts`                                                                                                               | An account that leaves the forge's own reviews.         |
| `status-check`    | `check`, `source`                                                                                                        | A status check whose result is the verdict.             |
| `agent`           | `agents` and the other keys of a role, `distinct_from_fixer`, `distinct_from_reviewer`                                   | An agent that Hail runs itself, read-only.              |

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
| `family`                    | none    | The vendor or model family behind the reviewer, in your own words. See `family` under [`agents`](#agents).                     |

A reviewer of type `agent` takes only the first two of these keys, and these of its own:

| Key                                                                               | Default       | Meaning                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents`                                                                          | none          | Required. Agent ids from `agents`, in order of preference.                                                                                                                                                                                                                                                                                        |
| `rotate_every_rounds`, `pinned`, `failover`, `min_enforcement`, `model`, `effort` | as for a role | The same as under [`roles`](#roles).                                                                                                                                                                                                                                                                                                              |
| `distinct_from_fixer`                                                             | `require`     | `require`: an agent that wrote the commit never reviews it; when no other can, or when the author is not known, the review is unavailable, which is never a pass. `prefer`: only when no other agent can run. `off`: no rule. While the external review is `required`, `require` holds whatever is written here, and `hail config check` says so. |
| `distinct_from_reviewer`                                                          | `prefer`      | The same choice, for the agent that did the internal review of the commit.                                                                                                                                                                                                                                                                        |

A `failover` entry may be an agent id or `{ agent, model, effort }`, with the same meaning as under [`roles`](#roles). A worker with `--capabilities agent` runs such a reviewer. Each run counts against every budget like the runs of the other roles. No model has ever produced a review this way: it is tested with a scripted agent only.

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

A limit with scope `thread` holds for an issue as well, while Hail plans and builds it. When Hail opens the pull request, the runs that planned and built it count for that pull request too, since the opt-in and without their rounds. So a costly build leaves less for the reviews and fixes. Limits of a repository or a day count every run once.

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

| Key                     | Default     | Meaning                                                                                                                                                                                                                   |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root`                  | none        | The work root: an existing directory for checkouts. Needed by a worker with `--capabilities agent`.                                                                                                                       |
| `mode`                  | `ephemeral` | `ephemeral`: one checkout per job, removed when the job ends. `per-thread`: kept per pull request for `ttl`.                                                                                                              |
| `ttl`                   | `24h`       | How long a `per-thread` checkout is kept.                                                                                                                                                                                 |
| `host_root`             | none        | Where Hail keeps what agents must never write (the git object cache, seals, transcripts). It must not be the work root, inside it or around it. Checked at worker start.                                                  |
| `accept_detection_only` | `false`     | `true` accepts running write roles although the start-up check could not show that agents are kept out of the host root: a change there is then detected, not prevented. Not required when `run_as` is set.               |
| `accept_windows_access` | `false`     | Under WSL, `true` accepts that agents or pull request code can read Windows drives or start Windows programs. Hail warns at every start. Without it, a detected or uncheckable Windows access path refuses start.         |
| `run_as`                | none        | Run agents and the commands that run a pull request's code as another Linux user. `user` is the account name and `via` is `sudo`. Absent: the worker's own account. See [runners.md](runners.md#running-as-another-user). |
| `max_disk`              | `20GB`      | The most disk Hail's directories may use. Over it, as measured by the last cleaning, no job that needs a checkout is started.                                                                                             |
| `min_free_disk`         | `2GB`       | With less free disk than this, no job that needs a checkout is started; it waits in the queue.                                                                                                                            |
| `cache.enabled`         | `true`      | Keep a shared git object cache so fresh checkouts are fast.                                                                                                                                                               |
| `cache.max_size`        | `5GB`       | The most disk the cache may use.                                                                                                                                                                                          |

Local disk is cache and scratch only. All state is in the database, so anything under the work root may be deleted at any time without losing work.

## `worker`

| Key         | Default | Meaning                                                                                                                                                         |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduled` | `false` | Set `true` only when a service or scheduler intentionally starts workers intermittently. `hail doctor` accepts a clean stop as expected only with this setting. |

## `cleanup`

| Key                          | Default | Meaning                                                                                                                                           |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on_worker_start`            | `true`  | A long-running worker cleans its host when it starts. `false`: only when cleaning is due, every 15 minutes ([cleanup.md](cleanup.md#running-it)). |
| `orphan_grace`               | `1h`    | Anything under the work root that Hail has no record of is removed once it is this old.                                                           |
| `transcripts.max_file_size`  | `20MB`  | The most the [log of one agent run](observability.md#the-log-of-an-agent-run) may grow to. After that only its end is written.                    |
| `transcripts.max_age`        | `3d`    | Logs of agent runs older than this are removed. The log of a run still going and the newest log of each open pull request stay.                   |
| `transcripts.max_total_size` | `1GB`   | The most disk all these logs may use; the oldest go first.                                                                                        |
| `batch_size`                 | `500`   | Rows or resources handled per pass.                                                                                                               |

## `retention`

How long finished rows are kept in the database. All are durations.

| Key                    | Default | Rows                                                                                                                                                                                                |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deliveries`           | `14d`   | Received webhook deliveries.                                                                                                                                                                        |
| `jobs`                 | `30d`   | Finished jobs, and the generations of supervised workers.                                                                                                                                           |
| `agent_runs`           | `30d`   | Finished agent runs.                                                                                                                                                                                |
| `effects`              | `90d`   | Side effects already performed; one of unknown outcome stays, and so does [which words of people were acted on](cleanup.md#closed-pull-requests). Running times and conflict attempts stay as sums. |
| `audit`                | `365d`  | Audit rows.                                                                                                                                                                                         |
| `shadow_commits`       | `7d`    | Commits a fix made in [shadow mode](cleanup.md#commits-of-shadow-mode). They hold content of your repository.                                                                                       |
| `shadow_patches`       | `14d`   | What those commits change, for you to read, counted from the time the pull request closed.                                                                                                          |
| `usage`                | `400d`  | The usage ledger. A value shorter than the window of a budget (31 days for `per_month`) is refused.                                                                                                 |
| `preserved_work`       | `30d`   | Patches of interrupted agent runs ([cleanup.md](cleanup.md#patches-of-interrupted-runs)).                                                                                                           |
| `closed_pull_requests` | `180d`  | What Hail knows about a pull request, counted from its closing. See [Closed pull requests](cleanup.md#closed-pull-requests).                                                                        |

## `jobs`

| Key                      | Default | Meaning                                                                                                                                                                                          |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `concurrency`            | `2`     | Heavy jobs one worker runs at a time: agent runs, security scans and measuring a change.                                                                                                         |
| `max_heavy_jobs`         | `8`     | Heavy jobs all workers together run at a time, over all repositories. Adding a worker does not raise it.                                                                                         |
| `short_concurrency`      | `4`     | Short jobs (routing, gate, merge, notices) one worker runs at a time.                                                                                                                            |
| `stuck_after`            | `1d`    | `hail doctor` reports a pull request or an issue that stands still this long although it waits for no person. It looks at the 1,000 newest of each. `0` turns this off; otherwise `1h` to `14d`. |
| `min_free_memory`        | `2GB`   | Memory that must be free before a worker that already runs a heavy job starts another. Short jobs are never held back. See [Memory](deployment.md#memory).                                       |
| `lease`                  | `5m`    | A claimed job with no heartbeat for this long is taken back. An agent run is ended as lost when its job and the run itself have both been silent for this long.                                  |
| `heartbeat`              | `30s`   | How often a worker renews its claim. Must be shorter than `lease`.                                                                                                                               |
| `max_attempts`           | `6`     | Attempts for a temporary failure before the job fails with one notice.                                                                                                                           |
| `max_deferrals`          | `200`   | Re-queues that spend no attempt (rate limit, paused agents) before the job stops with one notice. Waiting for a used-up budget to reset is not counted.                                          |
| `backoff_base`           | `45s`   | The retry delay grows by this much per attempt.                                                                                                                                                  |
| `backoff_max`            | `5m`    | The longest retry delay.                                                                                                                                                                         |
| `notify_no_worker_after` | `30m`   | How long a step waits while no worker that can take it is running, before the pull request says so. See [A step that no worker starts](deployment.md#a-step-that-no-worker-starts).              |
| `notify_busy_after`      | `2h`    | The same while such workers run and none is free, or the sign-in of the agent is in use by other runs.                                                                                           |

**A worker that stalls past `lease`** has lost its job to another worker. It asks for its claim again right before every write to the code host, the push of a fix included, and sends nothing when the claim is gone or cannot be read. A write that waits behind others is asked about again when its turn comes.

**A worker that keeps renewing its claim while its work hangs** is not replaced by this. What a job waits for ends by itself: an agent by its `idle_timeout` and `timeout`, a configured command by its `timeout`, git after 5 minutes (20 for a fetch or push), a request to the code host when it gets no answer for 5 minutes. For a hang anywhere else, restart the worker; the job is then taken back after `lease`. Hail does not take back a job only because it is quiet: a long command that prints nothing would run twice.

## `reconcile`

| Key        | Default | Meaning                                                                                                               |
| ---------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `enabled`  | `true`  | Once an hour, look for open, opted-in pull requests nobody works on and plan them again, to recover from lost events. |
| `lookback` | `24h`   | A pull request Hail has never seen is looked at only when it changed within this time.                                |
| `settle`   | `2m`    | Leave a pull request alone for this long after it last changed.                                                       |

A pull request counts as lost only when no job, wait, hold, pause or notice carries it and no step has run at this commit. Hail plans it once per commit, without posting anything, and logs `reconcile.planned`. If the work is lost again at the same commit, Hail posts one notice, which says what it would do next, and logs `reconcile.lost-again`. The notice stops nothing: later events go on as usual. Both are counted in `hail_reconcile_total`; a number that grows points to webhooks that do not arrive or to a defect.

Where a step ran at this commit and no job, wait or notice followed it, Hail cannot tell a lost job from a wait for something outside. So it plans nothing. When the next look, an hour later, still finds that step the last one, Hail posts one notice for this commit and logs `reconcile.idle`. It stops nothing either.

The same look finishes a `bot:off` that Hail recorded and whose work was then lost: the opt-in is still open, or the one answer on the pull request is missing. It works from the record, so the comment may be gone, and logs `reconcile.off-resumed`. An answer that cannot be posted is tried once per look, only while the pull request is open. When the opt-in itself was taken away before the `bot:off` was handled, no answer is due any more.

One run plans at most 10 pull requests per repository, those longest without activity first, and `reconcile.done` says how many it left for the next run. Each planned one then passes the same limits and budgets as any other work. Each pull request that is left alone although no job and no wait carries it has a line `reconcile.skipped-pr` with the reason: `handled` (a step ran at this commit; the notice about it comes at the second look), `stopped`, `finished`, `held`, `paused`, `no-consent`, `settling`, `too-old`, `told` (its work was lost twice), `unreadable`, `too-many-jobs` (1,000 or more are stored for it) or `left`. A webhook that arrives at the very moment of planning can lead to two jobs; they run one after the other, and the second finds what the first did. A label that was taken off, a hold and, where consent is given by command, `bot:off` stay in force at a new commit; a stop that was announced holds for its commit only.

## `notices`

| Key             | Default | Meaning                                                                                                                                                                                                     |
| --------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_size`      | `48KB`  | The largest comment Hail posts. **No effect yet.**                                                                                                                                                          |
| `quote_limit`   | `4KB`   | The most untrusted text quoted into one notice. **No effect yet.**                                                                                                                                          |
| `post_attempts` | `3`     | Retries when a notice could not be posted. **No effect yet.**                                                                                                                                               |
| `stop_reminder` | `3d`    | After how long Hail reminds people once of a hold by comment that still stands on an open pull request. `0`: never. `hail status` and `hail_pull_requests_off_for_long` count each `bot:off` that is older. |

Everything Hail posts also passes through its secret redactor.

## `observability`

Structured JSON lines on stdout always work and are the default. Everything else is optional and uses no vendor library.

| Key                   | Default              | Meaning                                                                                                             |
| --------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `logs.level`          | `info`               | `debug`, `info`, `warn` or `error`. **No effect yet.**                                                              |
| `logs.sinks`          | `[{ type: stdout }]` | Where log lines go; at least one. Each has a `type`: `stdout`, `file` or `otlp`. **No effect yet.**                 |
| `metrics.exporter`    | `none`               | `none`, `prometheus`, `otlp` or `statsd`. Each exporter accepts only its own options. See [metrics.md](metrics.md). |
| `traces.enabled`      | `false`              | Record one trace per job and export it over OTLP/HTTP. **No effect yet.**                                           |
| `traces.endpoint`     | none                 | Required while traces are enabled. **No effect yet.**                                                               |
| `traces.headers`      | `{}`                 | Extra request headers; a value may be a secret reference. **No effect yet.**                                        |
| `traces.sample_ratio` | `1`                  | The share of new traces that are recorded, from 0 to 1. **No effect yet.**                                          |

A header whose name says that it carries a credential (`authorization`, `x-api-key` and the like) must be a secret reference. Text in its place stops loading.

Log sinks: `file` takes `path`, `max_size` (default `50MB`) and `max_files` (default `5`) and rotates; `otlp` takes `endpoint` and `headers`.

Metrics exporters: `prometheus` takes `host` (default `127.0.0.1`; the endpoint has no login), `port` (default `9464`; `--metrics-port` replaces it for one process) and `path` (default `/metrics`); `otlp` takes `endpoint`, `headers` and `interval` (default `60s`); `statsd` takes `host` (default `127.0.0.1`), `port` (default `8125`), `dialect` (`statsd` or `dogstatsd`) and `prefix` (default `hail`).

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

The lease belongs to the repository's immutable id on the code host, not to its name. A worker reads the id at start and again every ten minutes, or at the next lease renewal when a pull request shows another id. An id that was contradicted and cannot be read again is not used: jobs for that repository wait in the queue until it can.

#### When a repository name changes hands

Hail stores which repository each listed name stood for when it first read it. If the name later belongs to another repository (the old one was deleted and made anew, or another one was renamed to it), **Hail holds the name**: it runs no job for the new repository and writes and posts nothing there, because nobody opted that repository in. This holds at a restart too. Polling reads the new repository once and then leaves it alone (`poll.repo.held`), so no jobs pile up; the first poll after the confirmation finds what happened meanwhile. An event that arrives by webhook does no harm either: its job stays in the queue, and no worker takes it. After the confirmation such jobs run, and each checks the opt-in label again before it does anything.

- **How you learn it:** the log says `ownership.identity-held` once per process, the gauge `hail_repositories_held` is above zero (where metrics are exported), and `hail repo list` shows the name with both ids.
- **To serve the new repository,** run `hail repo confirm <forge>:<name> <id>` with the id from the list. A running worker takes it up at its next lease renewal, and what waited in the queue goes on. The audit table records who confirmed it.
- **To stop serving it,** remove the name from `repos`.
- A renamed or transferred repository keeps its id, so nothing is held as long as its old name still leads to it, or you list the new one.

## `repos`

A map from a repository's path on its forge (`owner/name`, a nested `group/sub/project`, `org/project/repo`) to its entry. At least one is required. **Hail acts only on repositories listed here.**

| Key                               | Default         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forge`                           | `default_forge` | The id of the forge the repository lives on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `enabled`                         | `true`          | Shorthand: `false` is `mode: off`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mode`                            | `shadow`        | `live`: act. Hail writes only where this is said. `shadow`: take in events, decide, and log every effect Hail would take, but write nothing to the forge, except to take its own entry out of a merge queue. `off`: ignore the repository without deleting the entry. In `queue` mode set `shadow` first and `off` later, see [the merge queue](merging.md#the-merge-queue).                                                                                                                                                                                                            |
| `accept_agents_read_worker_files` | `[]`            | A list of `review`, `fix`, `resolve` and `external` (every agent reviewer of the repository). A worker does not start for a `live` repository when an agent of a role can read files outside its checkout, or when nobody has tried whether it can. Naming the role here accepts that: everything the worker's user can read may then end up in what Hail publishes there, and each start says so. It holds for this repository only, so `defaults` does not have it, and never for a public one. See [what an agent can read](runners.md#what-an-agent-can-read-outside-its-checkout). |

Every section listed under `defaults` below may also appear in a repository entry, where it overrides the default for that repository:

- Maps are merged key by key, at every depth.
- Lists and single values are replaced whole. A list in an override is the complete list, never an addition.
- `consent` is replaced whole, so the settings of one mode never mix with another.

A slug may be listed once; two entries that differ only by letter case are rejected.

## `defaults`

Per-repository settings, applied to every repository unless its entry overrides them. The sections are `trust`, `authz`, `consent`, `commands`, `markers`, `mentions`, `roles`, `review`, `fix`, `build`, `external_review`, `approval`, `gate`, `checks`, `security`, `merge`, `sync`, `queue` and `instructions`.

### `trust`

| Key               | Default       | Meaning                                                                                                                                                                                                                                   |
| ----------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maintainers`     | **none**      | Shorthand for `authz.roles.maintainer.users`: the accounts, by stable id, that hold the `maintainer` role. Each entry is an id, or a mapping with `id` and an optional `login` that is display only.                                      |
| `command_authors` | `maintainers` | Shorthand: accounts, by stable id, that hold the `contributor` role and may issue the review and fix commands.                                                                                                                            |
| `bot_authors`     | none          | Other bots, by stable id, whose pull requests Hail may work on in shadow mode after a trusted person opts each one in. Empty: nothing changes. The account holds no role. See [consent](consent.md#pull-requests-opened-by-a-listed-bot). |
| `body_trust`      | `last-editor` | Whose pull request description is trusted: `last-editor`, `author` or `none`. `author` is treated as `last-editor`, which trusts less. With `none` no `Spec:` line counts and a hold in the text cannot be lifted by editing it.          |

There is deliberately no default allowlist. A repository that ends up without any source of maintainers (`trust.maintainers`, `authz.roles.maintainer`, or a forge permission level mapped to `maintainer`) is rejected.

`bot_authors` is empty unless you set it. Hail's own account cannot be listed, and neither can an account that also holds a role. An id equal to a numeric `auth.app_id` is refused: that is the App, not the App's bot user. With `hail config check --online`, Hail reads each listed account and refuses one that is not a bot or whose login differs from the one written beside the id. A repository in `live` mode cannot have a non-empty list: this is for shadow mode until it was tried.

`maintainers` and `command_authors` are the short way to write the common case; [`authz`](#authz) is the full model, and both spellings are merged. A maintainer may always do what a contributor may. Setting `command_authors` lowers the minimum role of `command.review` and `command.fix` to `contributor` for that repository and nothing else; it cannot be combined with another source of contributors, where `authz.permissions` must say what contributors may do.

### `authz`

Who may make Hail do work. Deny by default: an account holds a role only when a source that could be read says so, and an unreadable source grants nothing. Roles, lowest first: `contributor`, `maintainer`, `operator`; a higher role includes the lower.

| Key                        | Default    | Meaning                                                                                                                                                                                                                                                       |
| -------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roles.<role>.users`       | `[]`       | Accounts that hold the role (`roles.contributor`, `roles.maintainer`, `roles.operator`), each by its stable id. See [Accounts](#accounts). Each entry is an id, or a mapping with `id` and an optional `login` that is display only.                          |
| `roles.<role>.teams`       | `[]`       | Forge teams or groups whose members hold the role, read live. Not read on GitHub: give the team a role in the repository and use `forge_permission`, or list the accounts.                                                                                    |
| `blocked`                  | `[]`       | Accounts, by stable id, that never hold a role, whatever another source says.                                                                                                                                                                                 |
| `forge_permission.enabled` | `false`    | Use the forge's own permission level as a source, read live. **Whoever has `maintain` or `admin` there may then also opt a pull request in, which starts paid work that may end in a merge.** See [authorization.md](authorization.md#where-roles-come-from). |
| `forge_permission.<level>` | see text   | The role for `admin` and `maintain` (default `maintainer`), `write` (`contributor`), `triage` (`none`). `read` accepts only `none`: on a public repository everybody has it. No level makes an operator.                                                      |
| `permissions`              | see text   | The minimum role per action.                                                                                                                                                                                                                                  |
| `edited_commands`          | `ignore`   | `ignore`: an edited comment is never a command. `trusted-editor`: it is when its last editor also holds the role.                                                                                                                                             |
| `fork_policy`              | `ignore`   | Pull requests from forks and from authors without a role: `ignore` or `review-only-after-maintainer-opt-in`.                                                                                                                                                  |
| `rate_limits.per_actor`    | 10 an hour | Commands per account: `max` and `window`.                                                                                                                                                                                                                     |
| `rate_limits.per_pr`       | 30 an hour | Commands per pull request: `max` and `window`.                                                                                                                                                                                                                |
| `denial_notice`            | `once`     | A refused command gets one terse notice per account and pull request (`once`) or none (`silent`).                                                                                                                                                             |

`permissions` defaults: `opt-in`, `command.review`, `command.fix`, `consent.on`, `consent.off`, `hold`, `unhold`, `retry`, `extend`, `approve-merge`, `override-finding` and `waive` need `maintainer`; `change-budget` and `resume-breaker` need `operator`. No action can be opened to everyone, and `opt-in`, `consent.on`, `unhold`, `extend`, `approve-merge`, `override-finding`, `waive`, `change-budget` and `resume-breaker` cannot be set below `maintainer`.

### `consent`

How a human opts one pull request in. Whatever the mode, consent is read fresh before every action, and an unreadable answer means "no consent".

| `mode`     | Keys                    | A pull request is opted in when                                                      |
| ---------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `auto`     | `label` (default `bot`) | Default. `label` where the forge has pull request labels, `reviewer` elsewhere.      |
| `label`    | `label` (default `bot`) | It carries the label.                                                                |
| `reviewer` | none                    | The bot account is a requested reviewer or assignee. Needs `bot_login` on the forge. |
| `command`  | none                    | A trusted author commented the `on` tag and no later `off` tag.                      |
| `branch`   | `pattern`               | Its head branch matches the glob.                                                    |

Every mode also takes `on` (default `bot:on`) and `off` (default `bot:off`), the words in a comment. `off` stops Hail in every mode. `on` gives consent with `command`; elsewhere it only lifts an `off`. Another word replaces the default one, which then does nothing. See [consent.md](consent.md#botoff-works-everywhere).

### `commands`

Command tags are plain words in comments, so they work on every forge. A tag counts only at the start of a line. All tags of a repository must differ, and none may begin with the word for `hold`, as `x:fix` does beside `hold: x`: it would place a hold as well.

| Key                  | Default                | Meaning                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fix`                | `bot:fix`              | Asks for a fix of what is open. Text after the command is not passed on to the fixer.                                                                                                                                                                                                                                                                               |
| `review`             | `bot:review`           | Asks for a review. At a commit whose review asks for changes: has that commit reviewed once more, and the new verdict counts. After a review that found the change superseded: says that it is still needed.                                                                                                                                                        |
| `hold`               | `bot:hold-merge`       | Holds the merge and the fixer, in the description or in a comment. See below.                                                                                                                                                                                                                                                                                       |
| `default_hold_words` | `true`                 | Whether `bot:hold` and `bot:hold-merge` hold beside a renamed `hold`. `false` only when `hold` names another word. See below.                                                                                                                                                                                                                                       |
| `unhold`             | `bot:unhold`           | Lifts a hold that a comment placed, and one of the description whose line was removed by somebody who may not lift it.                                                                                                                                                                                                                                              |
| `clear_review`       | `bot:clear-review`     | Clears a review that requests changes: the tag, then the id of the review or `account:` and the id of the account, as the notice about the blocked merge shows it. It needs the role for `unhold` and lifts no hold. See [merging.md](merging.md).                                                                                                                  |
| `accept_base_loss`   | `bot:accept-base-loss` | Accepts named paths of one merge of the base that left a change out: the tag, the merge commit, the paths, then `--` and a reason. The bare word `all` accepts a merge that lastingly cannot be compared. See [merging.md](merging.md#changes-of-the-base-a-merge-left-out).                                                                                        |
| `require_evidence`   | `bot:require-evidence` | In the pull request description: demands evidence from the fixer.                                                                                                                                                                                                                                                                                                   |
| `retry`              | `bot:retry`            | Asks for one more automatic attempt after a stop at the current head.                                                                                                                                                                                                                                                                                               |
| `extend`             | `bot:extend`           | Raises one limit once for this pull request, after a stop or park at a limit. See [limits.md](limits.md).                                                                                                                                                                                                                                                           |
| `approve`            | `bot:approve`          | Approves a risky change at the current head, where the forge has no approval bound to a commit. The commit must follow it, as in `bot:approve 1a2b3c4`. **No effect yet on a pull request;** see [authorization.md](authorization.md#when-a-command-counts). On an issue: approves the plan Hail shows there; a later plan needs its number, as in `bot:approve 2`. |
| `answer`             | `bot:answer`           | On an issue: answers a question of Hail. The words after it are the answer, and Hail plans again with it.                                                                                                                                                                                                                                                           |
| `waive`              | `bot:waive`            | Waives one optional rule for this pull request at the current head: the tag, then the rule id. **No effect yet.**                                                                                                                                                                                                                                                   |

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
- In the description a hold counts whoever wrote it, because it only stops. Hail records it at the first sight. **Removing the line lifts it only when a person who may `unhold` removed it,** by account id. Hail reads that from the versions of the description, and every removal of a hold line since it recorded the hold counts, not only the last one. Otherwise the hold stays, and the `unhold` word lifts it: everybody who can edit the description could remove the line, its untrusted author included. That is always so where the code host does not give the versions of the description: Bitbucket, GitLab, Gitea, Forgejo and Azure DevOps.
- **A line that was written and removed again before Hail read the description is not seen.** Everybody who can edit the description could do that. When it must hold, place the hold in a comment, which only its author and people with write access can change, or take the opt-in label off.
- In a comment the same forms work, and so does `bot:hold`. There the author must be allowed to `hold`, as for every command, and the `unhold` word lifts it. A changed or hidden comment holds too, and so does one from before the opt-in.
- **A hold in a comment counts from the moment Hail reads the comment.** Hail reads all comments again right before it starts or pushes a fix, merges, or puts a pull request into the merge queue, and once more directly before a push's commits leave. If it cannot read them, it does nothing. A comment that somebody deletes, or whose tag somebody edits out, before that is lost. When it must be certain, take the opt-in label off, or stop all merging with [`hail kill-switch on`](merging.md).
- **The default words hold as well.** `bot:hold` in a comment, and `bot:hold-merge` in a comment or the description, hold also when `hold` names another word. So beside another bot one hold stops both. `default_hold_words: false` switches that off; [coexistence.md](coexistence.md#one-hold-for-both-bots-or-one-each) says when. What lifts a hold is only the word under `unhold`. No other command may use one of the two, whatever `default_hold_words` says.
- The notice says on which line of the description, or in which comment, the hold stands, and how to lift it.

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

The mentions stand in one line at the end of the notice: `Needs an answer from: ...`. Only notices that wait for a person carry it, such as a stop, a park at a limit or a failed job. A budget warning, the message after a merge and other messages that only inform never do, with one exception: the comment about a [request for changes that does not block](merging.md#whose-request-blocks) ends with `Please look: ...`, because Hail goes on without an answer.

- **Only the names listed here are ever mentioned.** An `@name` in anything else Hail posts is made harmless, so text from a pull request cannot notify anybody.
- **People are mentioned once per pull request and reason.** When Hail stops for the same reason at a later commit, that commit gets its notice, but without a mention. Another reason mentions again; a failed job counts for each step. So does the same reason after a person took the pull request up again: with any command except `hold` and `off`, by opting it out and in again, or by closing and reopening it. It also does after an operator ended what had stopped it with `hail breaker clear` or `hail kill-switch off`. A push alone does not count.
- **Shadow mode mentions nobody,** because it posts nothing. A stop in shadow mode does not count as a mention: the first one after going live mentions.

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

Who does what. There are five roles: `review`, `fix`, `resolve` (resolving real merge conflicts; when omitted, the `fix` assignment is used while `fix.enabled`), `plan` and `build`. `review` is required unless `review.internal` is `off`, and `fix` while `fix.enabled`. Omitted, `plan` uses the `review` assignment and `build` uses the `fix` assignment. Nothing runs `plan` or `build` yet; where building is on, the agents of `plan` are checked like those of `review`.

What a role may do is fixed and cannot be configured: `review` and `plan` only read; `fix`, `resolve` and `build` write only inside their workspace. No role can push, merge or reach the code host.

| Key                   | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents`              | none     | Required. Agent ids in order of preference.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `rotate_every_rounds` | `0`      | Move to the next agent every N rounds. `0`: no rotation. See "Rotation and independence" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pinned`              | none     | Always use this agent. It must be one of `agents`. A `when` rule that names `agents` has no pin. A rule that does not name `agents` leaves it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `failover`            | `[]`     | Agents to try, in order, when the chosen one is paused or out of budget. An id, or `{ agent, model, effort }`. A plain id drops the role's `model` and keeps its `effort`. An object uses the model and effort written on it; a model left out is still dropped, and an effort left out keeps the role's. An agent also in `agents` uses this overlay only when chosen from `failover`; rotation and replacement of a barred first choice keep the role's settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `min_enforcement`     | none     | The weakest way of holding an agent to its role that is acceptable: `sandboxed`, `tool-policy` or `prompt-only`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `model`               | agent's  | Overrides the agent's model for this role. A `when` rule that names `agents` and no `model` does not keep it: those agents use their own models. A rule that does not name `agents` keeps it unless the rule names one. A plain failover id drops it. An object failover uses the model written on that entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `effort`              | agent's  | Overrides the agent's effort for this role. A `when` rule keeps it unless the rule names one, including a rule that names `agents`. A plain failover id keeps it. An object uses its own effort, or this one when left out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `allow_downgrade`     | see text | Whether `exhaustion` may downgrade this role. Omitted: no for `review` (it pauses instead), yes for the others. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `when`                | `[]`     | Ordered. The first rule whose `labels` include a label on the work item replaces the `agents`, `model`, `effort` or `failover` it sets (`plan` uses issue labels; the other roles use pull request labels). A rule that names `agents` and no `model` does not keep the role's model, and it has no pin; it keeps the role's effort, and the role's failover when it names none. A rule that does not name `agents` keeps the role's model, pin and failover unless it sets its own. Only a label set by someone who may command the role counts; if who set it cannot be read, the role's own list is used. The words in the assignment log use the label spelling from this file. A label never names an agent that is not in this file. With `distinct_from_fixer: prefer`, if a matching rule leaves only an agent that wrote the change, because it names no other or the others cannot run now, Hail first tries the role's own agents and failover; only when none can run does it accept the rule's agent. |
| `plan`                | review's | Reads only, like `review`. Omitted: the `review` assignment. Runs only where building is on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `build`               | fix's    | Writes only inside its workspace, like `fix`. Omitted: the `fix` assignment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

```yaml
roles:
  review:
    agents: [alpha]
    model: example-large
    effort: high
    failover:
      - agent: beta
        model: example-small
        effort: low
    when:
      - labels: [bug]
        agents: [gamma]
        model: example-tiny
  fix:
    agents: [gamma]
```

`plan` and `build` take the same keys. They run on an issue, so their `when` rules use the labels of the issue. Those of `review`, `fix` and `resolve` use the labels of the pull request.

**`resolve` does not rotate.** The first of its agents that can run takes every conflict. `rotate_every_rounds` has no effect there, and `hail config check` warns when it is set for this role.

**Rotation and independence.** Two settings keep roles apart: `review.distinct_from_fixer` (nobody reviews its own change) and `fix.distinct_from_reviewer` (nobody answers findings it raised). Both can be combined with rotation, and independence wins:

- An agent that may not take a round is replaced by the next one in the rotation, then by the `failover` list. It keeps its turn and takes the next round it is allowed in.
- An agent that is paused is replaced only by the `failover` list, and that uses up its turn. Without a `failover` list the round waits.
- With three or more agents in both roles, every agent keeps getting turns, whatever the order of the lists and however fast each role rotates.
- With only two agents in both roles there is nothing left to rotate: one keeps reviewing and the other keeps fixing. A pinned or single agent in one role likewise never appears in the other.
- Agents that a `when` rule names take turns inside that rule's own list, including an agent that is not in `agents`. Rotation and `distinct_from_*` judge the agent that ran. A rule that names `agents` on a pinned role has no pin, so that list rotates.

`hail config check` lists the agents of every repository and role, whether they rotate, the model and effort, the `when` rules and the backups, and what keeps them apart. It warns when a `require` can leave a round with nobody, and notes when a `prefer` has no other agent to prefer or a rotation never reaches one of its agents. It looks at each `when` rule on its own for that warning, for model families and for the same tool under two names, including an agent that appears only in a rule. A rule that names `agents` and no `model` is compared with those agents' own models. It warns when a known adapter or a direct agent cannot do the role: the profile is missing, the enforcement is below `min_enforcement`, or the role, a rule or a failover object sets an effort the agent cannot be given. It also warns when a plain failover id drops a model onto an agent that names none and whose adapter has a model argument. A path to an adapter spec is judged when a worker starts. `plan` and `build` settings are reported; only planner execution remains unwired.

**Two names for one tool.** The rules compare the names under `agents`, not what is behind them. Two agents with the same `adapter` therefore count as different, although the same program then judges its own work. `hail config check` and a starting worker warn about it and name the agents. Two models of one tool count as different only when both agents name one.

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
| `base_changes`          | see text                                      | What the reviewer is given when the base branch changed files of the pull request meanwhile: `enabled` (`true`), `max_files` (`20`) and `max_lines` (`200`).                                                                            |

**Is the change still needed?** While a pull request waits, its base branch can solve the same problem in another way. The diff under review does not show that. So before each review Hail compares both sides with the commit where they parted, with git and without a model. When the base changed none of the pull request's files, the prompt stays as it is. When it did, the reviewer also gets the base's diffs of those files and is asked whether the change is still needed. The review comment says that this was asked. `max_files` and `max_lines` bound the material: the files and hunks in which the base worked nearest to the pull request's own changes come first, and the prompt says which files are shown in part or only named. When the two branches have no commit in common, nobody can tell what the base changed since: the question is not asked, and the review comment says so. The question is asked once for each state of the base's files, not in every round. With the defaults the extra text and the question came to about 3,300 tokens in the median and 6,600 at most, estimated on 60 changes to this repository taken as ten commits behind. `enabled: false` switches the question off.

When the reviewer says that the base already does it, the finding has the category `superseded`. It is always a blocking one, and it goes to a person: no fixer starts at that commit, whatever else the review found, and one notice says what to do. Hail never closes the pull request. Close it yourself when it is no longer needed. When it is, a maintainer comments `bot:review`: Hail reviews the same commit once more without this question, and that review counts. The answer also holds for later commits, until the base changes these files again. It is no approval of the merge. Merging the base branch into the pull request works too: the new commit is reviewed against the base as it is now. An `advisory` review posts the finding and holds nothing up. A base that moves after the review does not start another one.

**New files with a name that is taken.** Two migrations with the same number clash although no file was changed on both sides, so neither the diff nor a merge shows it. Hail compares the new files of a pull request with the newest commit of the base branch. When the same path exists there, or another file in the same folder starts with the same number of two or more digits, the prompt says so and the review lists one `MINOR` finding of Hail's own, which blocks nothing. The reviewer may report more when the clash breaks something. Dates are not numbers, and a folder in which files share numbers as a rule is left out. Hail looks when a review runs: when the base takes the number after the review, nothing notices until the next one. This costs no model call and no more than a few lines of the prompt; `base_changes.enabled: false` switches it off too.

**One agent for both roles.** With `distinct_from_fixer: require` and a single agent, the first review after a fix stops with one notice, because nobody else may review it. Add a second agent to `roles.review` (`agents` or `failover`), or set `prefer` to accept a review by the change's own author when there is no other. `hail config check` warns about such a configuration. A head that a person pushed excludes nobody. When a fix changed hands during the run, every agent that worked on it is excluded. When the other agents are only paused, `require` waits for them; `prefer` does not, and logs `assignment.same-agent`.

### `fix`

The fixer commits in its workspace; Hail checks the commits and pushes them itself.

| Key                      | Default         | Meaning                                                                                                                                                                                                                                                                                                 |
| ------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                | `true`          | Run the fixer on findings. `false`: findings go to a person.                                                                                                                                                                                                                                            |
| `distinct_from_reviewer` | `prefer`        | Whether an agent may answer findings it raised itself: `require` (never), `prefer` (only when no other agent can run now) or `off`. A `failover` agent counts as another agent, so list only agents you want to see fixing.                                                                             |
| `auto_retry`             | `1`             | Automatic retries after a failed fixer run, counted per commit: a new commit starts again. **No effect yet.**                                                                                                                                                                                           |
| `decide_first`           | `false`         | Before the fixer edits, one read-only call says whether a blocking finding belongs in this repository. Off: the fixer is not preceded by that call.                                                                                                                                                     |
| `decide_first_models`    | `[]`            | Model names that call may run with, at most 32. Required, and not empty, when `decide_first` is true. The fixer's agent is asked only when its model is one of these; any other model skips the call.                                                                                                   |
| `decide_first_minutes`   | `10`            | Time limit of that call, in minutes, from 1 to 120.                                                                                                                                                                                                                                                     |
| `on_change_request`      | `false`         | Start the fixer when somebody who may use `bot:fix` requests changes, once per review. See [When a person requests changes](merging.md#start-the-fixer-by-itself).                                                                                                                                      |
| `max_queue_repairs`      | `2`             | Failures of another program's merge queue the fixer works on, over the life of a pull request, from 1 to 10. Then a person is told. Every repair makes a new commit, so a limit per commit would never end it. It counts where `checks.publish.clear` is set and Hail works live ([Checks](checks.md)). |
| `verify_checks`          | `true`          | Run `checks.commands` before pushing, and refuse the push when they fail.                                                                                                                                                                                                                               |
| `protected_paths`        | git's own files | Globs a fixer commit may never touch. A commit that does is not pushed. The default is `.gitattributes` and `.gitmodules`, in any directory: they tell git how to read, compare and merge the other files. A list of your own replaces it, so name them there too.                                      |
| `test_paths`             | common layouts  | Where tests, their snapshots and their data live. A fixer commit that changes, deletes or switches off an existing one is not pushed; a human decides. New files are free, and so are complete new tests added to an existing file.                                                                     |
| `harness_paths`          | common files    | What decides which tests run and how: `package.json`, runner configuration, task files, CI workflows, test environment files, automatic mocks. A fixer commit that touches one is not pushed; a human decides.                                                                                          |
| `allow`                  | `[]`            | Lift one of these for the fixer: `harness-changes` (all that `harness_paths` guards), `test-changes` (changing an existing test) or `test-helpers` (only the rule on helpers of the tests that hold working code; see below). Deleting or switching off a test always needs a human.                    |
| `max_changed_lines`      | none            | Older spelling of `limits.fix.max_changed_lines_per_round.max`. When set, the lower of the two applies.                                                                                                                                                                                                 |

**The read-only decision.** `decide_first` is off unless you turn it on, and then `decide_first_models` has to name at least one model. The fixer's own agent is asked only when its model is in that list. A round that still has blocking findings the step has not answered costs one more model call, in a read-only checkout, within `decide_first_minutes`. The call is counted in the token budget. It is not a fix round and it does not spend the fixer's retries. A passage the host can prove can withhold a finding you may still want fixed, and that refusal can be wrong. A readable "leave it" that Hail cannot prove is "fix it", and the fixer still runs. An answer that cannot be read (no block, several, or not valid) is asked once more in that same checkout, still within `decide_first_minutes`, and that second question is recorded before it is asked. If it is still unreadable, or the time is used up, Hail stops: one notice, nothing is pushed, and the fixer does not run. No decision is stored, nothing carries, and the finding is not treated as told. The notice names the open blocking findings and this repository's fix and retry commands. Commenting those commands is the way past the notice; that round skips the step, and a decision stored before the request is not used again. A later round may ask. When the call gives no answer at all, Hail waits and tries again, and does not start the fixer because the decision failed.

**Files of git-lfs.** Hail runs no filter, so in its checkouts such a file is the small pointer, and what the fixer writes there is committed as it is, not as a pointer. Put the paths of git-lfs files into `protected_paths`: then a fix that touches one is not pushed.

**When the fixer merges the base branch.** Before the push Hail merges the base's changes into the new commit once more. A file in which that adds something lacks a change of the base, and nothing is pushed (`base-change-lost`): one notice names the files, and a person decides. This holds for every merge of the base branch in what is pushed.

- A file in which both sides changed the same place was settled by hand. It is refused only when it still has exactly the content the branch had before. When only a part of the base's change is missing there, this check does not see it. The missing part then shows up as a removal in the pull request's own diff, which is reviewed again after the push. The log event `workspace.pushed.settled-by-hand` counts such files (`files`).
- A file the base changed and the fixer deleted is refused. One that the pull request had deleted before stays deleted; it is counted as settled by hand. A file that the pull request moved and largely rewrote looks the same to git, so nobody has looked for the base's change in its new place. The log event names such paths (`gone` counts them, `gone_paths` holds the first 20).
- A lockfile that Hail itself regenerated is not compared, as long as it holds exactly what the regeneration left.
- A file that the fixer moved or reordered can be named although nothing is missing. The same goes for a change of the base that was taken back on purpose.

**How the fixer is kept away from the tests that judge it.** Only the fixer's own changes count; what it merged in from the base branch does not.

- **When two branches added tests at the same place of one file,** an agent settles the conflict, and Hail pushes the result only when no line of either side is missing or changed and everything beyond a side is complete new tests. This too is recognised in JavaScript and TypeScript only. Anything else in such a file, a changed import included, goes to a person.
- A new test in an existing file is recognised in JavaScript and TypeScript, when it is a whole `it`, `test` or `describe` call outside every existing test. Anything else, such as an import, a hook, a mock or a line inside a test, counts as a change to the existing tests. In other languages any change to an existing test file does.
- When that is the only rule that refuses a push, the fixer gets one more round in the same checkout to put its new case in a test of its own. The round counts like any other. After that a person decides.
- With `harness_paths` set, a file that a test script in `package.json` names is guarded as well (`harness-changed`), and so is an existing file that looks like a helper of the tests (`test-helper-changed`): a test imports it and no other code does. All JavaScript and TypeScript tests of the start commit count, not only the changed ones. Relative paths, `baseUrl` and `paths` of `tsconfig.json`, the usual `@/`, packages of the repository and the entry points in `package.json` are resolved. A mention of the file in a text or a comment is no import. An index file that only tests import does not count as other code, nor does what lies behind it; the entry of a package marked `private` counts only when code uses the package.
- An import that cannot be resolved, or whose path is computed, is ignored unless a changed file may be its target; then a person decides, and the notice names both. The same goes for a repository with more than 20,000 files or 64 MB of code to read, or with a file that is nested too deeply to be read, or when reading takes longer than 20 seconds: "could not be determined".
- A file that only the tests named after it import is their subject and no helper: `route.test.ts` beside `route.ts` or in a `__tests__` folder beside it, or `test/a/b.test.ts` for `src/a/b.ts`. For names that many folders have, such as `index`, `route` or `page`, the folder must match too. The test must exist at the start commit. As soon as another test imports the file, it is a shared helper, also when it has a test of its own, and a person decides. A file that exports only data is never cleared this way. An entry point that no code names and no test is named after goes to a person.
- **File-based routing** is the usual reason to set `allow: [test-helpers]`. No code imports a route file, so a fix to one that another test than its own imports looks like a changed helper. The setting lifts that rule alone: workflows, test configuration and test scripts stay guarded, and so does everything that may hold what a test expects: data files, snapshots, fixtures, and modules that export only data or of which that cannot be told. What you lose: a fixer could change a real helper outside `test_paths`, such as a fake server, so that a test passes.
- A pull request that is meant to change tests still works: its author changes them, or the fixer's refused change goes to a person with one notice. To let the fixer do it, set `allow`.
- A new test runs code too, in the same process as the others. These rules make tampering visible; they are not a sandbox.

### `build`

Turning an opted-in issue into a pull request. Off until a repository sets `enabled`. [From an issue to a pull request](building.md) says what happens then.

| Key                   | Default                                                                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`             | `false`                                                                         | Off until a repository sets `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `label`               | `bot:build`                                                                     | The issue label a maintainer sets. It must differ from the pull request opt-in label. Only a maintainer's label counts.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `plan_approval`       | `mode: never`, `labels: []`                                                     | `mode` is `never`, `labels` or `always`. `labels` names at most 16 issue labels and must name one when `mode` is `labels`. An unclear or contradictory issue, or a plan with its own open question, always needs an answer, whatever this is set to. Approval answers a matching plan's `needsApproval`, split `ask`, and concerns.                                                                                                                                                                                                                         |
| `ask_first`           | labels `[]`, paths for sign-in, secrets, payment, migrations and CI, words `[]` | `labels` (at most 32), `paths` (at most 64) and `words` (at most 32). Paths are matched without regard to case. On the plan a concern is a question, and a maintainer's approval of exactly that plan clears it. After the build only a concern that approval did not already have holds the pull request. The agent may add a question and may not remove one. A list of your own replaces that part of the default. The default paths cover sign-in, an `auth` file, secrets (including a name containing `secret`), payment, database migrations and CI. |
| `oversized`           | `split`                                                                         | When the plan is too big for one pull request: `split` makes linked child issues and builds them in order, each after the previous one is merged, and a part is never split again; `ask` asks a person first; `propose` posts the parts and stops.                                                                                                                                                                                                                                                                                                          |
| `split_notice`        | `comment`                                                                       | `comment` posts a comment when a split happens. `none` splits without one. `ask` always asks, whatever this is.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `max_open_prs`        | `3`                                                                             | From 1 to 20. Open pull requests Hail created, plus builds in flight. One build runs at a time. An unreadable count starts nothing.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `attempts`            | `2`                                                                             | From 1 to 10, per opt-in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `corrections`         | `2`                                                                             | From 0 to 5. How often the agent may correct its own build when the checks of the repository fail or no test proves the change, per attempt. Each one is a paid run.                                                                                                                                                                                                                                                                                                                                                                                        |
| `max_replans`         | `2`                                                                             | From 0 to 10 per split part and round. When a moved base changes plan evidence or named files, this limits replanning. At the limit the build uses the base of its last plan and the check before push handles the move.                                                                                                                                                                                                                                                                                                                                    |
| `unread_wait`         | `1h`                                                                            | From 5m to 24h. Wait and read again while a required fact is unread; after this duration, stop with one notice naming the unread fact.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `place_notice_after`  | `2h`                                                                            | Duration from the start of a stored build wait for a place until one notice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pr_title`            | `{title} (#{issue})`                                                            | The title of the pull request, one line of at most 200 characters. `{issue}` is the number and must be there; `{title}` is the title of the issue without brackets, stars, account names and references, so that its words can switch off no check and close nothing. When the result has more than 200 characters, or a closing word stands right before the number, it is `Change for issue <n>`.                                                                                                                                                         |
| `never_documentation` | prompts, agent instruction files and rule folders                               | At most 64 glob paths that are never documentation for build proof, whatever their file type. The default excludes prompts, AGENTS.md, CLAUDE.md, GEMINI.md, SKILL.md, .cursorrules, .github/copilot-instructions.md, all files under .claude/ and .cursor/rules/, in any folder and letter case.                                                                                                                                                                                                                                                           |
| `max_share`           | `0.5`                                                                           | Greater than 0 and at most 1, taken to three decimal places. The share of `limits.pr` one plan, and each part of a split, may use.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `max_parts`           | `5`                                                                             | From 2 to 20. A split needs at least two parts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `order`               | see `order.priorities`                                                          | After a person's manual order (`next`, a position, or `not now`), which nothing can set yet: `top` (optional) first, then `priorities`, then `bug` (default `bug`), then the longest waiting, then the issue number. A label counts only when a maintainer applied it. The ranking labels must differ.                                                                                                                                                                                                                                                      |
| `order.priorities`    | `P0`, `P1`, `P2`, `P3`                                                          | Priority labels, highest first, at most 16.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### `limits`

Size limits and loop bounds. Every limit has a default and a hard ceiling; none can be set to zero or to "unbounded". The full table, with each ceiling and what a person can do at each stop, is in [limits.md](limits.md).

A limit is written `{ max: <number>, action: <action> }`: `max` is the limit and `action` is `stop`, `park` or, for size limits only, `warn`. `fix.max_growth` has a `percent`, a `floor_lines` and a `max_lines` in place of `max`: the larger of the first two applies, and never more than the third.

| Key                                 | Default                                                           | Meaning                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `excluded_paths`                    | `[]`                                                              | Path patterns left out of the size limits.                                                                                                   |
| `lockfiles`                         | built-in list                                                     | Lockfiles left out when their manifest is in the same directory, in the base branch too: entries with a `lockfile` name and its `manifests`. |
| `pr.max_changed_lines`              | `{ max: 600, action: stop }`                                      | Changed lines of the pull request.                                                                                                           |
| `pr.max_files`                      | `{ max: 60, action: stop }`                                       | Files changed by the pull request.                                                                                                           |
| `file.max_lines`                    | `{ max: 1000, action: warn }`                                     | Length of a file the pull request made too long, or longer.                                                                                  |
| `fix.max_changed_lines_per_round`   | `{ max: 300, action: stop }`                                      | Lines one fixer round may change.                                                                                                            |
| `fix.max_growth`                    | `{ percent: 50, floor_lines: 200, max_lines: 500, action: stop }` | Lines all fixer pushes together may change, by the size of the pull request before the first fix.                                            |
| `fix.max_rounds_per_head`           | `{ max: 4, action: stop }`                                        | Fixer rounds at one commit.                                                                                                                  |
| `fix.max_rounds_per_pr`             | `{ max: 8, action: park }`                                        | Fixer rounds over the life of the pull request.                                                                                              |
| `review.max_rounds_per_head`        | `{ max: 2, action: stop }`                                        | Internal review rounds at one commit.                                                                                                        |
| `review.max_rounds_per_pr`          | `{ max: 10, action: park }`                                       | Internal review rounds over the life of the pull request.                                                                                    |
| `external.max_rounds_per_head`      | `{ max: 3, action: stop }`                                        | External review rounds at one commit.                                                                                                        |
| `external.max_rounds_per_pr`        | `{ max: 8, action: park }`                                        | External review rounds over the life of the pull request.                                                                                    |
| `external.max_unanswered_per_head`  | `{ max: 3, action: stop }`                                        | Requests to external reviewers at one commit that ended without a verdict.                                                                   |
| `external.max_unanswered_per_pr`    | `{ max: 12, action: park }`                                       | The same over the life of the pull request.                                                                                                  |
| `update.max_attempts_per_file`      | `{ max: 2, action: stop }`                                        | Attempts of a model at one conflicting file since the last confirmed success on it.                                                          |
| `update.max_rounds_per_pr`          | `{ max: 5, action: park }`                                        | Conflict resolutions by a model over the life of the pull request, plus base-branch updates that led to a new review.                        |
| `max_elapsed`                       | `{ max: 12h, action: park }`                                      | Time in which its jobs were running, over the life of the pull request.                                                                      |
| `no_progress.max_repeated_findings` | `3`                                                               | Times a finding may come back after a fix round, whatever the fixer answered.                                                                |
| `no_progress.stalled_rounds`        | `3`                                                               | Rounds in a row without fewer findings, or with only findings that do not block.                                                             |
| `no_progress.flip_flop_rounds`      | `3`                                                               | Rounds in a row with a new, different finding on the same lines.                                                                             |
| `no_progress.action`                | `park`                                                            | What happens when the loop is not converging: `stop` or `park`.                                                                              |
| `park_timeout`                      | `7d`                                                              | How long a parked pull request waits for a command.                                                                                          |

### `external_review`

| Key                   | Default  | Meaning                                                                                                                                                               |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviewers`           | `[]`     | Ids from the top-level `reviewers`. Empty: no external review, unless `review.external` asks for one, which is then an error.                                         |
| `mode`                | `all`    | `all`: every reviewer must approve. `any`: one is enough. `quorum`: at least `quorum` must.                                                                           |
| `quorum`              | none     | Required in `quorum` mode; not larger than the number of reviewers.                                                                                                   |
| `rotate_every_rounds` | `0`      | `0`: every reviewer is asked. Above 0: the reviewers take turns, one per commit, and the next one takes over after this many reviewed commits. Only with `mode: all`. |
| `advisory_findings`   | `record` | What becomes of the findings while `review.external` is `advisory`: `record` them only, or have the fixer answer them (`fix`), once for a commit.                     |

In every mode, a reviewer that asks for changes on the current commit blocks approval. When reviewers take turns, only the one whose turn it is counts here. Two things still block the merge, whoever's turn it is: an open review thread, and a "Request changes" review by a trusted person.

### `approval`

| Key                   | Default   | Meaning                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `human_approvals`     | `0`       | Approvals required on the current commit, by people who may [`approve-merge`](authorization.md#whose-approval-counts). The same as the rule [`human-approvals`](rules.md) in mode `required` with this count. When nothing else is missing, Hail says so once in the pull request. It waits for up to 14 days, then stops with one notice. |
| `change_requests`     | `writers` | Whose "Request changes" review [blocks the merge](merging.md#whose-request-blocks), and whose [open comment thread](merging.md#whose-comment-thread-blocks): `writers` (write access on the code host, or a role in Hail) or `everyone`.                                                                                                   |
| `carry_on_base_merge` | `true`    | Keep an approval across a clean merge of the base branch whose files do not overlap the pull request's. **No effect yet.**                                                                                                                                                                                                                 |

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

`hail worker` checks all of them on GitHub. On another code host it cannot check `commit-signoff` yet: while that one is `required` it refuses every merge, and as `advisory` it reports nothing. `hail config check` warns about both.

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
| `visual-approval`                 | `paths`, `approvals`, `check`      |
| `lockfile-only-change`            | `lockfiles`, `manifests`           |
| `no-new-skip-markers`             | `patterns`, `paths`                |
| `commit-signoff`                  | `ignore_merges`                    |

```yaml
rules:
  conventional-title: required
  changelog-fragment-required: { mode: advisory, exempt: ["docs/**"] }
```

### `checks`

| Key                     | Default       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `required`              | `[]`          | Checks required in addition to the forge's own. Each is a name or glob, or `{name, source}`; see below.                                                                                                                                                                                                                                                                                                                                   |
| `ignore`                | `[]`          | Checks that never block, even when the forge requires them.                                                                                                                                                                                                                                                                                                                                                                               |
| `use_branch_protection` | `true`        | Also wait for the checks the forge requires for the base branch, reported or not. Required approvals and other rules about the merge hold either way. See [Checks](checks.md).                                                                                                                                                                                                                                                            |
| `allow_no_checks`       | `false`       | Treat a commit with no required check at all as green.                                                                                                                                                                                                                                                                                                                                                                                    |
| `skipped_passes`        | `false`       | Count a required check that was skipped as green.                                                                                                                                                                                                                                                                                                                                                                                         |
| `queue_only`            | `[]`          | Required checks, by exact name, that run only in the merge queue and are skipped on a pull request. They may be skipped when [the required checks have to prove a build](checks.md#what-the-checks-prove-about-a-build), if the base branch uses a merge queue. `hail config check --online` warns when one did not succeed on the newest commit of the default branch. A skipped check still counts as green only with `skipped_passes`. |
| `wait_timeout`          | `1h`          | How long to wait for pending checks before stopping with one notice.                                                                                                                                                                                                                                                                                                                                                                      |
| `rerun.infrastructure`  | `2`           | Automatic re-runs of a check that failed for an infrastructure reason, was cancelled or timed out.                                                                                                                                                                                                                                                                                                                                        |
| `rerun.flaky`           | `[]`          | Checks known to be flaky; each is re-run once before it counts as a failure.                                                                                                                                                                                                                                                                                                                                                              |
| `failure_log_limit`     | `32KB`        | The most log text of failing checks handed to the fixer in one round, after redaction. See [checks.md](checks.md#the-log-of-a-failed-check).                                                                                                                                                                                                                                                                                              |
| `publish.enabled`       | `false`       | Publish the result of the reviews as a check on the head commit, so that a rule can require it. Needs a GitHub App with "Checks: write" and `review.internal: required`. See [Hail's own check](checks.md#hails-own-check).                                                                                                                                                                                                               |
| `publish.review`        | `hail/review` | The name of that check.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `publish.clear`         |               | The name of a second check for a merger that is not Hail: the reviews passed and nobody holds the pull request. Not published when omitted. See [When something else merges](checks.md#when-something-else-merges).                                                                                                                                                                                                                       |
| `setup`                 | `[]`          | Commands run in a fresh workspace, such as installing dependencies: before the fixer starts, and before `commands`.                                                                                                                                                                                                                                                                                                                       |
| `commands`              | `[]`          | Commands run to verify a fix before it is pushed, such as lint and tests.                                                                                                                                                                                                                                                                                                                                                                 |
| `recheck_timeout`       | `30m`         | The most time for running a failed command again, and once more the same for running it without the fix. Each includes `setup`.                                                                                                                                                                                                                                                                                                           |
| `known_failures`        | `push`        | What becomes of a fix when only tests fail that fail without it too: `push` it, or `wait` for a person. Needs a `report`; see below.                                                                                                                                                                                                                                                                                                      |

A required check that never reported is missing, and missing is not green. Checks count only for the current commit. In `{name, source}`, `source` is the stable id of the account or app that must have reported the check: `app:<id>`, `app:<id>:workflow:<path>` or `user:<id>` on GitHub (see [forges/github.md](forges/github.md)). Anything able to post a status can use any name, so a requirement written as a name alone is never satisfied, and the merge stops with a notice that asks you to bind it. The same holds when the `source` is a name and not an id. `hail config check` warns about both.

Each entry of `setup` and `commands` has a `name`, a `run` argument list and a `timeout` (default `15m`). An entry of `commands` can have a `report` too: `junit` or `jest-json`, the format of the report of its tests. Then `run` holds `{report}`, and Hail puts the path of a new file there.

**Preparing the fixer's checkout.** With `fix.verify_checks` on, Hail runs `setup` in the fixer's checkout before the agent starts, once for each fix round, so the agent can run your tests without installing anything first. A correction after a failed check goes on in the same checkout and needs no second one.

- Afterwards Hail puts the checkout back to its commit, with the agent's git directory. Only files that your `.gitignore` names stay, such as `node_modules`. So a lockfile that `setup` rewrites never becomes part of a fix. A submodule is empty again.
- When a command fails, the ones after it do not run, and the agent starts all the same: the finding may be about just that. It is told the name of the command and not what it printed.
- When the checkout cannot be put back, or a command could not be ended, the agent gets a new checkout without `setup` (event `fix.setup.unusable`).
- A commit with a symbolic link that leads out of the repository gets no `setup` (event `fix.setup.refused`).
- The commands have the environment allowlist of the agents, no credentials, and a home directory of their own. What they install outside the checkout may be out of reach for an agent that runs in a sandbox. The time counts in `limits.max_elapsed`.

**Checking a fix before the push.** With `fix.verify_checks` on, Hail runs `setup` and then `commands`, in order, on the commit it is about to push. The first one that fails is looked at more closely, because a test can fail for reasons that are not the fix's:

1. `setup` and the commands up to that one run again, in a new clean copy of the same commit, so that nothing the first run left behind changes the answer. When the command passes now, it is not reliable: Hail goes on, and the summary of the fix names it (event `fix.check.unstable`), with the tests that failed first when `report` tells them.
2. When it fails again, the same runs in a clean copy of the commit the fix started from, without the fix. Each run waits for the one before, because load makes unreliable tests fail.

What Hail does then:

- **It passes without the fix:** the fix broke it, and nothing is pushed. The fixer gets the command's name and the end of its output (at most `failure_log_limit`) and corrects its commits. That is one more fix round, so the limits of the fix loop decide how often it happens (`limits.fix.max_rounds_per_head`, by default 4 rounds at one commit, so three corrections). At the limit Hail stops with one notice.
- **It fails without the fix too, and the command has no `report`:** Hail does not push, keeps the work and posts one notice. The fixer is not asked to repair it. Hail sees only that the command failed, not which test, so an old failure could hide a new one. Give the command a `report`, or configure commands that pass on the base branch.
- **It fails without the fix too, and the command has a `report`:** Hail compares the tests, as described below.
- **The comparison gave no answer,** because a command could not run, an earlier command failed in the second run although it had passed in the first, or `recheck_timeout` was over: nothing is pushed, the work is kept, there is one notice, and the notice names the command that kept Hail from finding out.
- **A command that cannot start or runs into its `timeout`, or a failed `setup` command,** says nothing about the fix. Hail does not push, keeps the work and posts one notice.
- One failed command can take about three times as long as a plain run. Set `recheck_timeout` to more than `setup` and all `commands` take together. The time counts in `limits.max_elapsed` like everything a job does. That limit is looked at before each round, so a round that has begun still ends its checks.
- In shadow mode the same checks run on a fix that is stored in place of a push. One that fails is corrected in the same way and is not stored.
- **No `commands`:** nothing runs before the push. `hail config check` and the start of a worker warn that fixes are pushed without any test. Set `fix.verify_checks` to `false` to accept this: the warnings end, and a note stays.
- The commands run in a clean copy of the commit (files only, without a `.git` directory), from its top directory. A commit with a symbolic link that leads out of the repository is refused: nothing runs, and the notice says so. They run with the environment allowlist of the agents and no credentials. A command that needs the git history cannot be used here. The copy is removed afterwards; when a command could not be ended, it counts as one that ran into its `timeout`, and `hail gc` removes the copy once the process is gone. The code they run is the pull request's, with the account of the worker and without a sandbox.

**Comparing test by test.** One test that is broken on the base branch would stop every fix, because its command always fails. With a `report` Hail tells the tests apart, by file and name:

A runner that writes JUnit, here the one of Node.js:

```yaml
checks:
  setup:
    - { name: install, run: [npm, ci] }
  commands:
    - name: unit
      run:
        - node
        - --test
        # What the fixer reads when a test fails.
        - --test-reporter=spec
        - --test-reporter-destination=stdout
        # What Hail compares.
        - --test-reporter=junit
        - --test-reporter-destination={report}
      report: junit
```

A runner that writes the Jest format:

```yaml
checks:
  setup:
    - { name: install, run: [npm, ci] }
  commands:
    - name: unit
      # --bail=0: also when the configuration of Jest says something else.
      run: [npx, jest, --bail=0, --json, "--outputFile={report}"]
      report: jest-json
```

**The command has to run all its tests and must not stop at the first failure** (`--bail`, `-x`, `--fail-fast`). Hail cannot see a test that never ran on either side, so a new failure behind the first one would go unnoticed until the checks on the code host.

Let the command print its failures as well: the fixer gets the output and not the report.

- **A test fails with the fix and not without it:** the fix's fault, however many old failures there are. The fixer gets the output, and its brief names the tests that are not its own. The same holds when the report names no test at all with the fix and some without it.
- **Every test that fails also fails without the fix:** Hail runs the commands that are left and then pushes. For that, the test of every finding the fixer calls fixed has to be in a report, and to have passed. Hail looks for the file by its path from the top of the repository. Where the report gives only a part of the path or only a class, the name has to belong to exactly one test in all reports. The summary of the fix names the old failures. With `known_failures: wait` Hail stops here with one notice and keeps the work.
- **A test fails in one of the two runs with the fix and passes in the other:** it holds nothing back. When it did not fail without the fix, the summary names it on a line of its own, because the fix may have made it unreliable.
- **In doubt Hail does not push.** It stops with one notice and keeps the work when:
  - a report is missing, cannot be read or names no failed test;
  - something failed that is no test: an error of a whole suite or file, or an exit code that is not the same with and without the fix;
  - several tests in one place share a name and ended differently;
  - a test that passes without the fix did not run with it;
  - the command failed twice, through other tests each time.
- **A coverage limit belongs in a command of its own.** When a test fails already, the limit gives the same exit code and stands in no report, so nobody can see it. The same holds for every other check that is no test. Vitest says nothing in its JSON about a hook that fails inside a `describe`, so such an error stays unseen beside a test that fails already.
- The merge gate is as strict as before: a required check that is red on the code host still blocks the merge.
- It is one file for each command, at most 16 MiB. A tool that writes a directory of reports cannot be used here, nor can a runner that starts once per package and writes the same file each time; configure one command per package.
- The report is written by code of the pull request. Hail reads it as data: it follows no link, loads nothing the file names, and passes the names of tests through the same filters as other untrusted text. What it says is evidence and no proof, like the exit code.

**Which programs may come from the repository.** Hail starts some programs with a checkout as their working directory. Only the commands you configure to work on the repository may run its files:

| Program                                                                       | How it is found                                                                                                                                      |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks.setup`, `checks.commands` and the `run` of `checks.claim_tests`       | Meant to run code of the pull request. A relative path (`./gradlew`) is a file of the repository. They get no credential.                            |
| The program of an agent (`agents.*.command`, or `command` in an adapter file) | A name on `PATH` or a full path. A relative path is refused, in `agents.*.command` when the file is loaded, in an adapter file when a worker starts. |
| An audit command (`security.vulnerabilities.sources`)                         | The same, and nothing under the workspace directories is accepted. Refused when a worker starts.                                                     |
| `git`                                                                         | On `PATH` only.                                                                                                                                      |

A name is never looked for in the working directory, and an entry of `PATH` that is empty or relative is left out. An agent decides itself what it runs in a checkout; see [runners.md](runners.md) for how each one is held.

**Checking a fix claim.** Hail does not take the fixer's word that a finding is fixed. A claim names one test by file and name. Hail runs that test, and only its result in the runner's own report counts. `checks.claim_tests` says how; without a matching entry the claim is `unproven`.

**What an `unproven` claim means for the merge.**

- **A finding of Hail's own review** needs no person. That review is one comment and opens no review thread, so nothing is left to resolve. After the fix Hail reviews the new commit, and that review decides: when it passes, the finding no longer blocks. This is the normal case when `claim_tests` is empty. What you lose is the evidence of a test: the fix rests on the review alone.
- **A review thread of a person or an external reviewer** that [counts](merging.md#whose-comment-thread-blocks) stays open until somebody resolves it, whatever the claim was judged. A resolved thread also needs an answer, and Hail's reply to an `unproven` claim is not one. See [reviewers.md](reviewers.md#threads-that-an-external-reviewer-opens).

`hail config check` prints a note for every repository with a fixer and no `claim_tests`. It is a warning when another program merges on `checks.publish.clear` and an external reviewer is switched on: every fix of an external finding then leaves its thread open, and a program that waits for open threads waits until a person closes it. [`examples/full.yaml`](../examples/full.yaml) shows the setting in a whole configuration.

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

- The run happens in a clean copy of the claimed commit (files only, without a `.git` directory), after `setup`, from the nearest directory that is a package. A commit with a symbolic link that leads out of the repository is not run and says nothing about the claim.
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

An entry with `require-approval` holds the merge until somebody who may approve merges has approved the current commit; [the security gate](security-gate.md#risky-change-rules) says how. When one of its `paths` names a place of CI definitions, it also covers the scripts these definitions call, and the repository needs a worker with a workspace. **An entry with `finding` has no effect yet.** `hail config check` warns about it.

Each entry of `risky_changes`:

| Key        | Default | Meaning                                                                                                      |
| ---------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `id`       | none    | Required and unique. Appears in findings and notices.                                                        |
| `paths`    | none    | Globs. The rule matches a change to any matching file.                                                       |
| `detect`   | none    | A built-in detector: `lockfile-without-manifest` or `dependency-added`. Exactly one of `paths` and `detect`. |
| `action`   | none    | Required. `require-approval` (a person who may `approve-merge` must approve) or `finding` (raise a finding). |
| `severity` | `MAJOR` | The severity of the finding.                                                                                 |

### `merge`

| Key                               | Default               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strategy`                        | `squash`              | `squash`, `merge`, `rebase` or `fast-forward`. `fast-forward` is not built yet. It must be one the forge and the repository allow.                                                                                                                                                                                                                                                                                                                                               |
| `mode`                            | `direct`              | Who merges and how; see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `title_template`                  | `{title} (#{number})` | The commit title. `{title}` is the title of the pull request when its last editor is trusted, else `Merge pull request #<n>`. Not used with `mode: queue`; see [merging.md](merging.md#the-commit-message).                                                                                                                                                                                                                                                                      |
| `body_template`                   | the head commit       | The commit body. Not used with `mode: queue`.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `allow_emulated_head_guard`       | `false`               | Merge on a forge that cannot bind a merge to a commit itself, where Hail re-reads the head immediately before and verifies after. Weaker than a native guard, so off unless you opt in; without it Hail refuses to merge on such a forge. **No effect yet.**                                                                                                                                                                                                                     |
| `allow_unreviewed`                | `false`               | Allow merging while neither `review.internal` nor `review.external` is `required`. Without it such a configuration does not load, unless `mode` is `manual` or `dry-run`.                                                                                                                                                                                                                                                                                                        |
| `co_author_trailers`              | `true`                | Add co-author trailers to the merge commit. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `base_branches`                   | `[]`                  | The branches Hail merges into besides the default branch, by exact name. The checks of a pull request into one are held to that branch's own workflow files, so protect it like the default branch; see [GitHub](forges/github.md#check-identity). A pull request on any other branch is reviewed and never merged; see [stacked pull requests](merging.md#stacked-pull-requests).                                                                                               |
| `delete_branch`                   | `false`               | Delete the head branch after the merge. Never the default branch, one listed in `base_branches`, nor one that another open pull request uses ([merging.md](merging.md#deleting-the-branch)).                                                                                                                                                                                                                                                                                     |
| `protected_branches`              | `[]`                  | Names or globs of branches that others work from, such as `develop` or `release/*`. `delete_branch` never deletes them, and Hail pushes no commit to one when it is itself the branch of a pull request. The same holds for the default branch and those in `base_branches`. **List your protected release branches here:** Hail does not take them from the code host's own protection, because such rules often match every branch and do not say which ones others work from. |
| `ready_label`                     | none                  | In `manual` mode: the label that marks a pull request ready. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                                                  |
| `windows`                         | `[]`                  | When merging is allowed. Empty: always. Each has `days` (`mon` to `sun`), `from` and `to` (`"09:00"`).                                                                                                                                                                                                                                                                                                                                                                           |
| `timezone`                        | `UTC`                 | The IANA time zone the windows are in.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `freeze`                          | `[]`                  | Periods in which nothing merges. Each has `from`, `to` (timestamps with an offset) and a `reason`.                                                                                                                                                                                                                                                                                                                                                                               |
| `close_linked_issues`             | `false`               | Close issues the pull request says it resolves. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                                                               |
| `lost_base_changes`               | `block`               | `block`: a merge of the base that plainly left out a change of the base refuses the merge, with one notice. `report`: the same finding is said once and stops nothing. A guess never blocks. See [merging.md](merging.md#changes-of-the-base-a-merge-left-out).                                                                                                                                                                                                                  |
| `lost_base_changes_second_person` | `false`               | When true, accepting a lost change counts only from somebody who is neither the author of the pull request nor an author or committer of the merge. When one of those accounts cannot be read, the command does not count.                                                                                                                                                                                                                                                       |
| `notify_on_red_default_branch`    | `false`               | Post one notice when the default branch goes red after a merge. Hail never reverts by itself. **No effect yet.**                                                                                                                                                                                                                                                                                                                                                                 |

Modes:

| `mode`       | Meaning                                                                     |
| ------------ | --------------------------------------------------------------------------- |
| `direct`     | Hail merges through the forge's API, naming the commit it expects to merge. |
| `auto-merge` | Hail arms the forge's own auto-merge. Not built yet.                        |
| `queue`      | Hail adds the pull request to the forge's merge queue.                      |
| `manual`     | Hail only marks the pull request ready; a human merges.                     |
| `dry-run`    | Hail logs what it would do and merges nothing.                              |

Templates may use the placeholders `{number}`, `{repo}`, `{title}`, `{author}` and `{head_sha}`, and no others. A window whose `to` is earlier than its `from` runs past midnight.

### `sync`

What to do when the base branch has moved. An update is always a merge of the base into the pull request's branch: never a rebase, never a force-push.

| Key                  | Default      | Meaning                                                                                                                                                                   |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`             | `merge-base` | `merge-base`: Hail updates the branch. `require-human` and `never`: a person updates it, and one notice says so.                                                          |
| `require_up_to_date` | `false`      | The branch must contain the tip of the base before a merge.                                                                                                               |
| `resolve_conflicts`  | `true`       | Let an agent settle a content conflict. `false`: one notice asks a person to. See below.                                                                                  |
| `max_attempts`       | `3`          | How often Hail looks again at one commit that it was asked to update and could not. After that it stops with one notice.                                                  |
| `backoff`            | `10m`        | The delay between those looks.                                                                                                                                            |
| `lockfiles`          | `[]`         | Lockfiles are regenerated, never merged as text. Each has a `path` glob, a `regenerate` argument list and a `timeout` (default `10m`). See [Lockfiles](#lockfiles) below. |

Hail looks at `policy` only when the branch has to contain the tip of the base (`require_up_to_date: true`, or the `fast-forward` strategy) and does not. It asks at the merge gate, never when somebody pushes to the base. In shadow mode `hail worker` makes and checks the merge and pushes nothing.

**An update asks for the approval again.** It is a new commit, so Hail reviews it anew, and an approval by a person for the commit before no longer counts. `approval.carry_on_base_merge` will change that and has no effect yet.

**A conflict is worked on when an update or the merge gate meets it,** not before a review. The host merges first. The agent of the `resolve` role gets the conflicted files, never the push and no credentials. The host then makes the merge commit from the files, runs `checks.commands` on it and pushes it. The new commit is reviewed like any other. A person is asked instead, with one notice, when:

- `policy` is not `merge-base`, or `resolve_conflicts` is `false`;
- `roles.resolve` is not set and `fix.enabled` is `false`, so nobody settles conflicts (`hail config check` names who does);
- a conflicted file is under `fix.protected_paths`, is a lockfile that could not be rebuilt, or is not text;
- the agent does not settle every file, changes another one, or a check fails on the merge;
- `limits.update` is reached: by default 2 attempts per file and 5 rounds per pull request (see [limits.md](limits.md#conflicts-in-the-same-file)).

A hold, an `off` or withdrawn consent stops it at any point. As with updates, nothing is pushed in shadow mode.

**Wrong content inside a conflicted file is caught only by the checks or by a later review.** Hail sees that no conflict marker is left and that no other file changed. It cannot see that an agent dropped or bent one of the two sides. Configure `checks.commands`: without them, only the review of the new commit looks at the result.

**The checks run code that an agent has just written.** Hail gives `checks.commands` no App key, no token and no database address in their environment. That is not a sandbox: the commands can reach the network and read every file the worker's account can read, so also Hail's configuration and its key file. The real protection is a separate user of the operating system for the worker's commands, or a sandbox around the worker.

#### Lockfiles

Hail never merges a lockfile as text and never gives one to an agent. It knows the usual names, those in `limits.lockfiles` and those you name in `sync.lockfiles`. **It cannot recognise a lockfile with any other name:** an agent gets a conflict in it as ordinary text. Name such a file here.

With a command, Hail rebuilds a lockfile that conflicts, and one that both sides changed. No agent is needed when nothing else conflicts. A conflict in a lockfile goes to a person only when it has no command, when the command fails, or when the pull request changes what the tool does (see below).

```yaml
sync:
  lockfiles:
    - path: "**/pnpm-lock.yaml"
      regenerate: [pnpm, install, --lockfile-only, --ignore-scripts]
```

| Package manager | `regenerate`                                                    |
| --------------- | --------------------------------------------------------------- |
| npm             | `[npm, install, --package-lock-only, --ignore-scripts]`         |
| pnpm            | `[pnpm, install, --lockfile-only, --ignore-scripts]`            |
| Yarn 2 or later | `[yarn, install, --mode=update-lockfile]`, which runs no script |

**Use a form that runs no scripts of packages.** The command runs on the worker, with the worker's account, on files of a pull request. Some tools run code of a package only to read its dependencies; for those, leave the command out.

- **Where it runs:** in a clean copy of the merged files, in the directory of the lockfile. It starts from the base branch's version, or from git's merge when the text did not conflict.
- **What it sees:** the environment an agent gets, without credentials and with an empty home directory. So a private registry that needs a login does not work.
- **What Hail takes:** the lockfile and nothing else. The log event `lockfile.rebuild` counts the other files the command changed (`other_files`); they are thrown away.
- **The program** is looked up once, when the worker starts, and never in a checkout. When it is missing, the log says `lockfile.program-missing`, and conflicts go to a person. `hail config check --here` names it beforehand.
- **The push policy** lets exactly the bytes through that the command wrote. A lockfile somebody changed afterwards is judged like any other file, and a rebuilt one is still reviewed after the push, like the rest of the commit.

**Nothing is run when the pull request changes what the tool does.** Hail compares the merged files with the base branch, and asks a person when one of these differs or cannot be read:

- a setting that chooses a program, a plugin, a hook or a registry, also in a file that such a setting names;
- a dependency that comes from no registry: a git address, a tarball, a directory, or a protocol such as `exec:` or `portal:`. A tool may run code of such a package only to learn what it depends on.

Hail knows the files of these tools: npm, pnpm, Yarn, Bun and Corepack; pip, uv, Poetry and Pipenv; Cargo and rustup; NuGet and .NET projects; Bundler; Gradle; Go; Composer; and the version managers asdf, mise, nvm and Volta. **For any other tool Hail cannot see such a change,** and a pull request could then decide what your command does. Leave the command out for those.

### `queue`

How much of one repository's work may run at the same time, counted over all workers, and in which order its pull requests merge. See [Limits across workers](deployment.md#limits-across-workers).

| Key               | Default   | Meaning                                                                                                                                                                                      |
| ----------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_working`     | `4`       | Pull requests with heavy work under way at the same time: an agent run, a security scan or measuring. Open pull requests that wait for something do not count.                               |
| `max_sync`        | `1`       | Background jobs (bringing branches up to date, reconciling) at the same time.                                                                                                                |
| `conflict_order`  | `overlap` | Which pull requests for the same base branch take turns to merge. `overlap`: those that change the same file. `serial`: all. `off`: none. See [The merge order](merging.md#the-merge-order). |
| `conflict_wait`   | `1h`      | The longest time one pull request holds others back, counted from when its turn came. Set it longer than your slowest checks plus one review. At least `1m`.                                 |
| `conflict_ignore` | `[]`      | Files that do not count as shared, as globs. Meant for files that everybody only adds lines to, such as `CHANGELOG.md`. A pattern without a `/` matches the file name in any directory.      |

### `instructions`

The repository's own rules for changes, given to the agents that review and fix. Off unless `file` is set.

| Key        | Default | Meaning                                                                                                                                                                                                                                                    |
| ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`     | none    | One text file of the repository, such as `AGENTS.md`, as a path from its root with `/`. Hail reads it from the base branch of the pull request if it merges into that one, otherwise from the default branch, and never from the head. GitHub only so far. |
| `max_size` | `32KB`  | The largest file that is used; at most `256KB`. A larger one is not used at all, and never cut.                                                                                                                                                            |

```yaml
repos:
  octo-org/widgets:
    instructions:
      file: AGENTS.md
```

**Why it is needed.** Hail does not let an agent program load such a file from the checkout by itself where the program can be told so, because the pull request may have changed it.

**What the rules can do.** They guide how an agent judges and writes code. Rules in the same file about the way of working (tags, comments, when to push, releases, other bots) are not for these agents: the prompt says to neither follow them nor report a finding about them. The prompt quotes them and says that they change no verdict rule, limit or permission. Nothing that Hail decides by itself reads them: consent, blocking severities, paths, budgets and the merge gate come from this configuration only. An agent can still be misled by a bad text, so whoever can merge into the branch that is read has some influence on what an agent finds. Protect the file as you protect your code.

**Symbolic links.** The code host may follow a symbolic link inside the repository and return the text of its target. That is still text of the maintainers, because Hail reads it from a branch it merges into or from the default branch.

**When they are not used.** A file that is missing, empty, larger than `max_size` or no text does not stop the review: it goes on without the rules, and its summary says so. When the code host fails to answer, the job tries again. The log event `instructions.file` names the state, the size, the branch and the commit of every run.

**A pull request that changes the file** is reviewed under the version on the branch that was read, and the summary says so. The new rules count for runs after the merge. They do not repeat a review that exists for a commit.

**Cost.** The text is sent with every run of the review and the fix. 32 KB are roughly 8,000 tokens each time, so keep the file short. The budget check before a run counts `max_size`, not the real size.

`hail config check --online` says whether the file is on the default branch. A pull request against a branch that Hail does not merge into (neither the default branch nor in `merge.base_branches`) gets the file of the default branch, because its author may be the only one who writes to that other branch; the summary says so.

The file named here is one file. Hail does not follow references in it, such as a line `@OTHER.md`. A `CLAUDE.md` that holds only such a line gives the agents that line and nothing else: name the other file here instead.
