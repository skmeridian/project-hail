# runners

**Responsibility:** agent CLI adapters. A runner starts a coding agent (Claude Code, Codex CLI, Gemini CLI, or any CLI described by a declarative adapter) in a prepared workspace, supervises it (timeout, heartbeat, process-tree kill), captures its hand-off and reports token usage.

**Allowed dependencies:** `src/core` (types only), `src/util`.

**Rules:**

- Agents are credential-starved: the child environment is built from an allowlist, never inherited wholesale.
- Process spawning, `.cmd` shim handling and process-tree kill are abstracted so the same code runs on Linux, macOS and Windows.
- Every process and workspace is registered in the resource ledger before it is created and released in `finally`.

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented and tested: the process host with tree kill and stray-process sweep (`process/`), the declarative adapter interpreter (`spec/`) with bundled adapter specs (`adapters/`), the direct runner for OpenAI-compatible and Anthropic APIs in single-shot and tool-loop modes (`direct/`), the runner registry, role assignment and breaker handling. Nothing starts a run yet: the pipeline handlers that would are not in the tree, and no adapter has been verified against a live agent CLI.
