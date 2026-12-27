# Open and API models

Project Hail can run a role on a model API directly, with no agent CLI in between. That is what makes open and self-hosted models first-class: anything that speaks one of two wire formats can review or fix a pull request.

- **OpenAI-compatible chat completions**: Ollama, vLLM, LM Studio, the llama.cpp server, hosted gateways, and any other server with a `/chat/completions` endpoint.
- **Anthropic Messages.**

Hail is pre-alpha. The direct runner is in the tree (`src/runners/direct`) and tested against a scripted HTTP boundary. **It has never been run against a real endpoint**, but `hail worker --capabilities agent` builds it from the configuration file. So treat the configuration on this page as a starting point that nobody has tried, not as a proven setup. What was checked against vendor documentation, and what was not, is listed [at the end](#what-was-verified).

## Two modes

| Mode          | What the model gets                                                                   | Profiles                                              | Use it for                                            |
| ------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| `single-shot` | One prompt holding everything the host pre-computed (diff, findings, files). No tools | `read-only`, `tool-policy` (see below)                | Review and classification. The default and cheapest.  |
| `tool-loop`   | The prompt plus a small set of tools the **host** runs inside the workspace           | `read-only` and `workspace-write`, both `tool-policy` | Fixing, conflict resolution, review of a large change |

A `single-shot` run is declared `sandboxed` only when the host gives the run its own model client: a network door pinned to the configured endpoint, with the key attached by the host. Until a host does that, the run holds a general `fetch` and reads its key by name, so the only thing confining it is the runner's own code, and it is declared `tool-policy`. A role that sets `min_enforcement: sandboxed` therefore does not accept a direct runner today.

`single-shot` needs no tool calling at all, so it works with any chat model. `tool-loop` needs a model and a server that support tool calls.

In both modes the answer must end with the delimited result block (see [protocol.md](protocol.md)). The runner never infers a verdict; it returns the model's text and the host decides.

## Running fully on local models

The examples use the agent settings of the configuration file. A complete configuration is in [`examples/open-models.yaml`](../examples/open-models.yaml), and every setting is described in [configuration.md](configuration.md). Model ids are placeholders: Hail has no built-in model name, and a run with no model configured fails before any request is sent.

A local endpoint needs no key. Leave `api_key_env` out and no credential is read or sent.

### Ollama

```yaml
agents:
  local-review:
    type: direct
    api: openai-compatible
    base_url: http://localhost:11434/v1
    model: <a model you have pulled>
    mode: single-shot
    local: true
```

- Pull the model first (`ollama pull <model>`); an unknown model is an ordinary failed run, not a transient one.
- Ollama's OpenAI-compatible endpoint cannot set the context size per request. A review prompt that carries a diff needs more than a small default window: build a model with a larger `num_ctx` in a Modelfile and name that model here.
- Ollama does not accept `tool_choice`. Hail never sends it.

### vLLM

```yaml
agents:
  local-fix:
    type: direct
    api: openai-compatible
    base_url: http://localhost:8000/v1
    model: <the model vLLM serves>
    mode: tool-loop
    local: true
```

For `tool-loop`, start the server with tool calling enabled, for example `vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser for your model>`. Without those flags the server has no tool-call parser and the model's tool requests arrive as plain text.

### LM Studio, llama.cpp server and others

Any server with an OpenAI-compatible `/v1/chat/completions` endpoint is configured the same way: set `base_url` to the server's API root, including the `/v1` segment, and `model` to the id the server expects. Check the server's own documentation for its address and for whether it supports tool calls; this page's authors did not verify those servers.

If a server rejects `max_completion_tokens`, the runner can send the older `max_tokens` instead (see [options without a configuration key](#options-without-a-configuration-key)). If a server reports no token usage, the host estimates it from the prompt and transcript size and marks the figure as an estimate.

### Hosted gateways

A hosted OpenAI-compatible endpoint is the same block with a key variable and `local: false`:

```yaml
agents:
  hosted-fix:
    type: direct
    api: openai-compatible
    base_url: https://gateway.example.com/v1
    model: <model id at the gateway>
    mode: tool-loop
    auth: { mode: api-key, api_key_env: [EXAMPLE_GATEWAY_KEY] }
```

### Anthropic Messages

```yaml
agents:
  hosted-review:
    type: direct
    api: anthropic-messages
    model: <model id>
    mode: single-shot
    auth: { mode: api-key, api_key_env: [EXAMPLE_API_KEY] }
```

`base_url` defaults to the vendor's API. The key is sent in the `x-api-key` header. No sampling parameters are sent, because the current API version rejects them.

## Mixed setups

Mixing is normal and is the point of per-role assignment: review rounds, which happen many times per pull request, run on a local model; fixes, which need to edit code correctly, run on a stronger one.

```yaml
defaults:
  roles:
    review:
      agents: [local-review]
      failover: [hosted-review]
    fix:
      agents: [hosted-fix]
      min_enforcement: tool-policy
```

A local endpoint that is down or still loading its model is reported as `capacity`: transient, retried with backoff, and a reason to fail over when a failover is configured. It never trips a usage breaker.

## What quality to expect

**These are expectations, not measurements.** Hail has no benchmark of models per role yet, and this page will be replaced by numbers when it has.

- **Review, single-shot.** The task is reading a diff and listing findings, with all context supplied. This is the role most likely to work on a mid-sized open model. The common failure is format, not judgment: a missing marker line, a code fence around the JSON, a trailing comma. The single repair turn exists for that. A pass counts only when the model still had the change in view: after an `answer-only` repair, findings count and a pass does not, and the review runs again in full.
- **Classification.** Short input, short output. The lowest bar.
- **Fix, tool-loop.** The model must call tools reliably and produce edits whose old text matches the file exactly. Small models often fail at exactly that. Expect to need a strong model, local or hosted. A failed edit costs a turn; the loop is bounded so a model that cannot converge stops instead of spending without limit.
- **Conflict resolution.** As demanding as fixing.

Whatever the model, the host verifies what it can without one: the result block is validated against the role's schema, a review binds to the commit it names, a fixer's commits and checks are inspected by the host before anything is pushed. A weaker model produces more "no result" rounds and more declined fixes; it does not get to merge anything on its say-so.

## The tools of a tool-loop run

The model is given no shell and no credential, and the file tools do not leave the workspace. It may ask for these tools, and the host runs them:

**This is not the same as "the model cannot run code".** `run_command` starts real programs as the host user, with no operating-system sandbox. A model that can edit a file and then start a program that executes that file runs whatever it wrote. The allow-list rules below exist to keep that from happening by accident; read [what the allow-list does not do](#what-the-allow-list-does-not-do) before you add an entry.

| Tool          | Profile           | What it does                                                           |
| ------------- | ----------------- | ---------------------------------------------------------------------- |
| `read_file`   | both              | Returns numbered lines of a text file, optionally a line range         |
| `list_dir`    | both              | Lists a directory                                                      |
| `search`      | both              | Finds lines containing a literal text. Never a regular expression      |
| `apply_edit`  | `workspace-write` | Replaces one exact, unique occurrence of a text, or creates a new file |
| `run_command` | `workspace-write` | Runs a command whose whole command line is on the allow-list           |

A tool the run may not use is not offered to the model, and a call to it is refused anyway.

Rules the host enforces on every call:

- **Paths stay inside the workspace.** Absolute paths, `..` climbs, drive letters and backslash variants are refused before the file system is touched. Then the path is resolved through symbolic links and must still be inside the real workspace root. A write never goes through a symbolic link.
- **Version-control metadata is off limits**, for reads and writes, in every spelling a case-insensitive file system would accept. Writing there could plant a hook that runs on the host.
- **Edits stay out of installed dependencies.** No write goes under `node_modules`, `.pnpm-store`, `.pnpm`, `.yarn`, `bower_components`, `jspm_packages`, `.venv`, `venv`, `site-packages`, `.bundle`, `.gradle`, `.m2` or `.cargo`, at any depth, in any letter case, or through a link that leads there. Package managers fill those directories with links into a store shared by every checkout on the host, so one edit could change every other workspace.
- **A hard-linked file is never edited.** A file with more than one link shares its content with a file somewhere else. An existing file is also never written in place: the new content goes to a new file beside it, which is then renamed over it, so a failed write leaves the old file whole.
- **Commands come from an allow-list that fixes the whole command line.** An entry is a command and the complete list of arguments, such as `["git", "diff", "--stat"]`. A call with other, extra or missing arguments is refused: an entry is never a prefix. Variable arguments are named explicitly:

  | Placeholder | Stands for                                               |
  | ----------- | -------------------------------------------------------- |
  | `{path}`    | Exactly one path inside the workspace                    |
  | `{paths}`   | One or more such paths; only as the last element         |
  | `{text}`    | Exactly one free-text argument, such as a commit message |

  A placeholder value never starts with `-`, so it cannot become an option, and a path value must be relative, stay inside the workspace and outside version-control metadata. There is no placeholder for "any arguments". There is no shell, so nothing in an argument is interpreted.

- **Programs that run code are refused as entries.** A shell, an interpreter, a package manager or build tool, a test runner, a launcher such as `env` or `xargs`, or a relative path to a program cannot be on the allow-list: `["pnpm", "test"]` and `["python", "{path}"]` are rejected when the runner is built. The exception is a runner configured with an operating-system sandbox wrapper (see [options without a configuration key](#options-without-a-configuration-key)), where every command is started inside the wrapper.
- **Everything is capped**: file size, output per call, directory entries, search matches, files scanned, command run time. A cap is reported to the model, never applied silently.
- **Tool output is redacted** for secret-shaped text before it is sent to the provider, and file content is always presented to the model as data.

### What the allow-list does not do

Enforcement is `tool-policy`, not an operating-system sandbox. Stated plainly:

- **An allowed command is an ordinary process running as the host user**, with the environment the host gives it. The allow-list decides which program starts and with which arguments. It does not confine what that program then does.
- **The refusal of code-running programs is a list of well-known names, and no such list is complete.** Any program you allow may have a way to execute a file, load a plugin or read a configuration file from the workspace, all of which the model can write. That includes `git` itself, which runs hooks and configured helpers; the entries in the example fix its subcommand and leave no room for an option. Check each program you add, and prefer none.
- **A sandbox wrapper is taken on trust.** Hail starts commands through the wrapper you name and cannot check what it confines. Naming one does not raise the declared enforcement level.
- **Do not run the repository's tests here.** Tests are code from the pull request. Run them through the host's own check commands, where the host decides what runs and with which permissions.
- Another process changing the workspace between a path check and its use could defeat the check; inside a run the only such processes are the allow-listed commands.

### Bounds of the loop

| Bound                        | Default                                      | What happens at the bound                                                            |
| ---------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| Model requests (`max_turns`) | 24; the configuration file defaults it to 20 | The last request tells the model to answer. If it asks for tools again, nothing runs |
| Total tokens                 | 1,000,000                                    | The run stops before the next request and fails with the usage spent so far          |
| Tool calls per turn          | 8                                            | Further calls in that turn are answered with an error                                |
| Characters per tool result   | 30,000                                       | The result is cut and marked                                                         |
| Repair turns                 | 1                                            | An answer that is still unusable counts as no result                                 |

Every bound has a default and none can be switched off: a value that is zero, negative, fractional or infinite is rejected when the runner is built.

## Spending few tokens

- **Prefer `single-shot`.** The host already knows the diff, the changed files and the open findings; handing them over costs less than letting a model rediscover them through tool calls.
- **The repair turn sends the validation error, not the task again.** In its default form the conversation continues with one short message. For a model with a small context window there is a cheaper form (the `answer-only` repair, see [options without a configuration key](#options-without-a-configuration-key)) that sends only the unusable answer and the error, without the original context; it fixes format mistakes and nothing else, and a review that passes only after it does not count as passed.
- **No retries inside the runner.** A failed request is classified and handed back; retry and backoff are the job queue's decision.
- **Usage is reported per run**, summed over every request including the repair, and reported even when a later request fails. For the Anthropic Messages API the input figure is the sum of the uncached, cache-write and cache-read counters, with the cache-read part also reported separately.

## Keys and what leaves your machine

- A key is referenced by the **name** of an environment variable. Where the host supplies its own model client, the host attaches the key and the runner's code never holds it. Otherwise the runner reads exactly the one variable the agent names, sends it in the provider's auth header, and puts it in no event, log line or error message.
- Only the headers `accept`, `anthropic-beta`, `anthropic-version` and `content-type` can be set for a direct agent. Any other name is refused at start-up, and so are a value that looks like a credential and a `base_url` with embedded credentials. A key is given only through `auth.api_key_env`.
- Error text from a provider is cut short and redacted before it is stored.
- **A hosted endpoint receives your code.** The prompt carries the diff and, in a tool loop, whatever files the model reads. With a local endpoint nothing leaves the machine. Choose per role accordingly.

## How failures are classified

Classification uses the HTTP status and the provider's structured error code. Message text is never matched.

| What the provider did                                               | Class             | What follows                                                       |
| ------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| 401, 403, or the named key variable is not set                      | `auth`            | The runner is paused until a human fixes the key                   |
| 402, or 429 with a spend-limit or quota code                        | `usage-exhausted` | The exhaustion policy applies (fail over, pause, or stop)          |
| Any other 429, 408, any 5xx, refused or dropped connection          | `capacity`        | Transient. Retried with backoff; the stated retry time is honoured |
| A 5xx the provider marked as not retryable                          | `failed`          | An ordinary failed run                                             |
| Any other 4xx, an unreadable reply, an aborted run, the token bound | `failed`          | An ordinary failed run                                             |

For an endpoint marked `local`, `usage-exhausted` is never reported; the same responses count as `capacity`.

## What was verified

Checked against the vendors' published documentation on **2026-12-24**. "Verified" means the documentation was read and the code follows it. Nothing here was confirmed by sending a request.

| Item                                                                                                                                                                    | Status                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Anthropic Messages: request fields, `anthropic-version` and `x-api-key` headers, content blocks                                                                         | Verified in the API reference                                                      |
| Anthropic Messages: tool use (`tool_use` blocks, `tool_result` with `tool_use_id` and `is_error`, results first in one user message, assistant turn replayed unchanged) | Verified                                                                           |
| Anthropic Messages: streaming events, partial JSON for tool input, cumulative usage, error events inside a stream                                                       | Verified                                                                           |
| Anthropic Messages: stop reasons, usage counters, error types, the spend-limit error code, `retry-after`                                                                | Verified                                                                           |
| Anthropic Messages: API version `2026-10-21` removes the sampling parameters                                                                                            | Verified; none are sent                                                            |
| OpenAI chat completions: request and response objects, `tools`, tool messages, `finish_reason`, usage                                                                   | Verified in the API reference                                                      |
| OpenAI chat completions: stream chunks, tool-call fragments by `index`, `stream_options.include_usage`, the end marker                                                  | Verified                                                                           |
| OpenAI: error codes for rate limits, spent credit and spend limits; `Retry-After`                                                                                       | Verified in the error guide                                                        |
| Ollama: base URL, supported request fields, no `tool_choice`, ignored key                                                                                               | Verified in its compatibility page                                                 |
| vLLM: flags that enable tool calling, example base URL                                                                                                                  | Verified in its tool-calling page                                                  |
| Ollama and vLLM error bodies (for example an unknown model)                                                                                                             | **Not documented, not verified.** Classification falls back to the HTTP status     |
| Reasoning text in OpenAI-compatible streams (`reasoning_content`, `reasoning`)                                                                                          | **Not in the reference.** Read when present, as several open-model servers send it |
| LM Studio, llama.cpp server and other servers                                                                                                                           | **Not verified**                                                                   |
| Behaviour against any live endpoint                                                                                                                                     | **Not verified**                                                                   |

## Options without a configuration key

The runner (`createDirectRunner` and `directRunnerFromSettings` in `src/runners/direct`) understands more than the configuration file can express today. Until the configuration schema grows these keys they are reachable only from code:

| Runner setting                        | What it does                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repair: answer-only`                 | The cheaper repair turn described above                                                                                                                |
| `max_tokens_field`                    | Send `max_tokens` instead of `max_completion_tokens` (OpenAI-compatible)                                                                               |
| `system_role`                         | Send instructions as `developer` instead of `system` (OpenAI-compatible)                                                                               |
| `api_version`                         | The `anthropic-version` header                                                                                                                         |
| `stream`                              | Turn streaming off for a server that does not support it                                                                                               |
| `send_effort`                         | Pass the effort tier to the provider (`reasoning_effort` or `output_config.effort`)                                                                    |
| `headers`, `extra_body`               | The protocol headers named above, and extra top-level request fields                                                                                   |
| `tools.max_total_tokens` and the caps | The token bound of a run (default 1,000,000) and the per-tool caps                                                                                     |
| `tools.sandbox_wrapper`               | The argument list that starts an operating-system sandbox; every command is appended to it. Required before a code-running program can be allow-listed |
| `tools.protected_dirs`                | Further directory names no edit may write under                                                                                                        |
| `hostMediatedModel` (composition)     | States that the host supplies its model client to every run; only then is `single-shot` declared `sandboxed`, and a run without the client is refused  |

## Known gaps

- The provider's structured-output feature is not used. The delimited result block is the only contract, and it works with every model.
- A spend limit that an account holder set for themselves is reported by the Anthropic API as a plain 400 that only its message identifies. Hail does not match message text, so that case is an ordinary `failed` run rather than `usage-exhausted`.
- A request for more than one repair turn is treated as one.
- Prompt-cache controls are not set by the runner. Extra top-level request fields can be passed through for a provider that needs them.
- The command tool depends on the process host; without one it is not offered.
- The host's own model client is a contract that Hail does not implement yet; `hail worker` uses the direct request path. Through it the request path, the body and the protocol headers (such as the API version) are passed on, and the host adds the key. A streamed reply arrives whole there, so it gives no activity signal while it is being generated.
