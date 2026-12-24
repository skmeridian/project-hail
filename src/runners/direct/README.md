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
| `runner.ts`                   | `createDirectRunner`                                                                         |
| `config.ts`                   | The zod schema of a direct runner's configuration block and its mapping to options           |

## Rules

- **No model name in source.** The model id comes from configuration or the request. A run with no model fails before any network call.
- **The key is read by name, once.** Only the one variable the request's auth names is read, through the host's `secret` function. It is sent in the provider's auth header and appears in no event, log line or error. A header configured with a credential-shaped value is refused at start-up.
- **No verdict is inferred.** The runner returns the model's text. Whether it holds a valid result is decided by the host from the delimited result block.
- **At most one repair turn.** When the block is missing or invalid, the model is told the validation error once. If that does not help, the original answer is returned unchanged and counts as no result.
- **No retries here.** A failed request is classified and thrown; retry and backoff belong to the job queue.
- **Usage is never dropped.** Token counts are summed over every request of a run and reported even when a later request fails.

## Status

`single-shot` mode is implemented for both providers. The tool loop and the workspace tool host are not in the tree yet. Nothing composes this runner into a worker yet, and it has only been exercised against a scripted `fetch`: no request has been sent to a real endpoint.
