# reviewers

**Responsibility:** external reviewer adapters: optional second-opinion reviewers that are requested through the code host or an API and whose verdict arrives later as a posted hand-off.

**Allowed dependencies:** `src/core` (types only), `src/forge` (the interface), `src/util`.

**Rules:**

- A verdict is read only from an explicit posted hand-off bound to a commit SHA; silence or a timeout is never a pass.

Status: contracts only. The interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)); nothing is implemented yet.
