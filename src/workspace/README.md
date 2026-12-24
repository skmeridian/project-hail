# workspace

**Responsibility:** checkouts and host-side git. This module prepares a working tree of a pull request head for a job, removes it when the job ends, and runs every `git` command the host itself needs.

**Allowed dependencies:** `src/core` (types only), `src/forge` (types only), `src/util`.

**Rules:**

- **Ephemeral by default.** A workspace lives for one job: it is registered in the resource ledger, created, used and removed. Keeping one checkout per thread is an explicit policy with a time-to-live.
- **Register before create, release in `finally`.** `WorkspaceManager.acquire` registers the container directory before anything exists on disk; `release` removes it and never throws. A removal that fails keeps its ledger row so the janitor retries.
- **A workspace is at the exact commit the job names,** verified after checkout. A different remote head is a `HeadMovedError`; an unreachable remote is an ordinary failure, never a quiet end.
- **Speed comes from a shared object cache,** not from kept checkouts: one bare mirror per repository under the work root. A workspace hard-links (or copies) the mirror's objects and never borrows them, so removing a mirror cannot corrupt a workspace. Each mirror is a ledger resource with a time-to-live, and `MirrorCache.prune` bounds the count and total size.
- **Credentials reach `git` only through the child environment,** as an HTTP header scoped to the remote's origin. Never in a URL, an argument, a config file or a log line. No credential helper and no helper file is ever written.
- **Host git never runs what a workspace could have planted:** hooks, the file-system monitor, credential helpers, prompts, and user or system configuration are switched off for every call. Arguments are arrays; branch names, refs and commit ids are validated before any process starts.
- **Removal stays inside the work root,** never deletes through a symbolic link or junction, retries busy entries and clears read-only bits.

| File         | What it provides                                                                |
| ------------ | ------------------------------------------------------------------------------- |
| `types.ts`   | The contract handlers use: `WorkspaceManager`, `Workspace`, policies, errors    |
| `manager.ts` | `GitWorkspaceManager`: ephemeral and per-thread workspaces                      |
| `cache.ts`   | `MirrorCache`: the bounded shared object cache                                  |
| `git.ts`     | `GitRunner`: hardened, credential-safe `git` invocation; `GitError`             |
| `exec.ts`    | `Exec`: the process boundary, with process-tree kill on timeout or abort        |
| `lock.ts`    | `KeyedLock`: in-process queue per directory plus an injected cross-process lock |
| `paths.ts`   | Work root layout, safe directory names, containment check                       |
| `refs.ts`    | Validation of branch names, refs and commit ids                                 |
| `remove.ts`  | `removeTree`, stale git lock cleanup                                            |

Layout under the work root:

```
<work root>/jobs/<name>/      one container per job: repo/ (working tree), home/, tmp/
<work root>/threads/<name>/   one container per thread, only with the per-thread policy
<work root>/cache/<name>.git  one bare mirror per repository
```

Tests under `test/workspace` use real temporary git repositories and fail if a test leaves its temporary directory behind.

Status: workspaces, the object cache and the git runner are implemented. Base merges, conflict detection, guarded pushes, preserved-work capture and the approval-carry proof are not in the tree yet.
