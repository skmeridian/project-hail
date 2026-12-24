# forge

**Responsibility:** the code-host provider interface: one typed client for everything Hail reads from or writes to a code host (pull requests, commits, comments, review threads, labels, checks, merges), plus webhook event normalisation into host-neutral events.

**Allowed dependencies:** `src/core` (types only), `src/util`. Providers live in subdirectories (`github/` first) and must not be imported directly by anything except the composition code in `src/cli` and `src/webhook`; everyone else uses the interface.

**Rules:**

- Every write is check-then-act and idempotent.
- No provider-specific type leaks through the interface.
- An in-memory fake of the interface lives under `test/fakes`.

Status: contracts only. The interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)); nothing is implemented yet.
