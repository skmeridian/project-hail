# runners/direct

**Responsibility:** the direct runner family. A direct runner is an `InProcessRunner` that calls a model API itself, with no agent CLI in between. It speaks two wire formats over an injected `fetch`:

- **OpenAI-compatible chat completions**, for a hosted API, a gateway, or a local model server.
- **Anthropic Messages.**

**Allowed dependencies:** `src/core` (types only), `src/util`, the contracts in `src/runners/types.ts`. No SDK and no new package: plain `fetch`.

## What is here

| File                          | What it does                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `types.ts`                    | Provider-neutral conversation shapes and the `ProviderClient` interface                      |
| `openai.ts`, `anthropic.ts`   | The two clients: request building, whole and streamed replies, tool-call wire formats, usage |
| `sse.ts`                      | Server-sent event parsing; LF, CRLF and CR safe, any chunking                                |
| `http.ts`                     | One request, typed failures, option checks                                                   |
| `errors.ts`                   | Error types and the pure failure classification                                              |
| `session.ts`                  | One conversation: turns, summed usage, events to the host                                    |
| `resultCheck.ts`, `settle.ts` | The structural result-block check and the single repair turn                                 |
| `toolHost.ts`                 | The `ToolHost` interface: the tools a model may ask the host to run                          |
| `paths.ts`                    | Pure path confinement for model-supplied paths                                               |
| `workspaceToolHost.ts`        | The real tool host: the file system, confined to one workspace                               |
| `commandPolicy.ts`            | Pure allow-list rules: which programs may be entries, whole-vector matching, placeholders    |
| `commands.ts`                 | The command tool: one bounded process for a matched command, through the sandbox wrapper     |
| `hostTransport.ts`            | Routes requests through the host-mediated model client when the host supplies one            |
| `tools.ts`                    | Tool definitions per profile, argument validation, result formatting                         |
| `toolLoop.ts`                 | The bounded tool loop                                                                        |
| `runner.ts`                   | `createDirectRunner`                                                                         |
| `config.ts`                   | Maps a parsed `type: direct` agent from the configuration file to runner options             |

## Rules

- **No model name in source.** The model id comes from configuration or the request. A run with no model fails before any network call.
- **The host's model client is preferred.** When the run context carries the host-mediated model client, every request goes through it, the host attaches the credential, and this code reads no secret. The rest of this rule covers hosts that supply only a raw `fetch`.
- **The key is read by name, once.** Only the one variable the request's auth names is read, through the host's `secret` function. It is sent in the provider's auth header and appears in no event, log line or error. A header configured with a credential-shaped value is refused at start-up.
- **No verdict is inferred.** The runner returns the model's text. Whether it holds a valid result is decided by the host from the delimited result block.
- **At most one repair turn.** When the block is missing or invalid, the model is told the validation error once. If that does not help, the original answer is returned unchanged and counts as no result.
- **No retries here.** A failed request is classified and thrown; retry and backoff belong to the job queue.
- **Usage is never dropped.** Token counts are summed over every request of a run and reported even when a later request fails.

- **Tools run on the host, inside the workspace.** Every model-supplied path is checked lexically and again after symbolic links are resolved; version-control metadata is off limits; a read-only run is never offered a write tool. Every tool output is capped and redacted.
- **Edits never reach shared content.** No write under a dependency store (`node_modules` and the like), none to a file with more than one hard link, and an existing file is replaced by a temporary file and a rename, never written in place.
- **A command matches a whole argument vector.** An allow-list entry is the complete shape of an invocation, with `{path}`, `{paths}` and `{text}` for the variable arguments; it is never a prefix, and a placeholder value never starts with `-`. Commands run from an argument array, never through a shell.
- **The command tool is not a sandbox.** An allowed command is an ordinary process running as the host user. Shells, interpreters, package-manager and build script runners, test runners and launchers are refused as entries unless a sandbox wrapper is configured, because a model that edits the workspace and then starts one of them runs its own code. That refusal is a list of known names and cannot be complete.
- **Enforcement is declared, not assumed.** `tool-loop` is `tool-policy`. `single-shot` is `sandboxed` only with `hostMediatedModel`, where a run without the host's model client is refused; otherwise it is `tool-policy`.
- **The tool loop always ends.** Model requests, tool calls per turn and total tokens are bounded, every bound has a default, and none can be turned off.

## Status

Both modes are implemented for both providers: `single-shot`, and `tool-loop` with the workspace tool host. Nothing composes this runner into a worker yet, and it has only been exercised against a scripted `fetch`, an in-memory tool host and temporary directories: no request has been sent to a real endpoint. The command tool needs a `ProcessHost`, which composition code supplies.

User documentation: [docs/open-models.md](../../../docs/open-models.md).
