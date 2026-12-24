# runners

**Responsibility:** agent CLI adapters. A runner starts a coding agent (Claude Code, Codex CLI, Gemini CLI, or any CLI described by a declarative adapter) in a prepared workspace, supervises it (timeout, heartbeat, process-tree kill), captures its hand-off and reports token usage.

**Allowed dependencies:** `src/core` (types only), `src/util`.

**Rules:**

- Agents are credential-starved: the child environment is built from an allowlist, never inherited wholesale.
- Process spawning, `.cmd` shim handling and process-tree kill are abstracted so the same code runs on Linux, macOS and Windows.
- Every process and workspace is registered in the resource ledger before it is created and released in `finally`.

Status: contracts only. The interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)); nothing is implemented yet.
