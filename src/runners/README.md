# runners

**Responsibility:** agent CLI adapters. A runner starts a coding agent (Claude Code, Codex CLI, Gemini CLI, or any CLI described by a declarative adapter) in a prepared workspace, supervises it (timeout, heartbeat, process-tree kill), captures its hand-off and reports token usage.

**Allowed dependencies:** `src/core` (types, and pure helpers with no IO), `src/util`.

**Rules:**

- Agents are credential-starved: the child environment is built from an allowlist, never inherited wholesale.
- Process spawning, `.cmd` shim handling and process-tree kill are abstracted so the same code runs on Linux, macOS and Windows.
- Every process and workspace is registered in the resource ledger before it is created and released in `finally`.
- A runner declares the enforcement it can show, not the one its flags aim for: `tool-policy` and `sandboxed` are claimed only for behaviour that was observed, and anything else is `prompt-only` until an operator verifies it and raises the level in configuration. A command an operator allow-lists for a model is an ordinary process on the host, not a sandbox.

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented and tested: the process host with tree kill and stray-process sweep, and the agent executor with its environment policy and transcript (`process/`), the declarative adapter interpreter (`spec/`) with bundled adapter specs (`adapters/`), the direct runner for OpenAI-compatible and Anthropic APIs in single-shot and tool-loop modes (`direct/`), the runner registry, role assignment (`chooseRole` applies a `when` rule: a rule that names agents uses their own models and no pin) and breaker handling. `hail worker` starts runs through them. `claude-code`, `codex` and the Grok example were run in live sessions on Linux, see [docs/runners.md](../../docs/runners.md#what-was-verified-and-how); the other adapters and the direct runner were not.
