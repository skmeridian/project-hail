# workspace

**Responsibility:** checkouts and host-side git. This module prepares a working tree of a pull request head for a job, removes it when the job ends, and runs every `git` command the host itself needs.

**Allowed dependencies:** `src/core` (types only), `src/forge` (types, and the write guard in `writeGuard.ts`), `src/util`.

**Rules:**

- **Ephemeral by default.** A workspace lives for one job: it is registered in the resource ledger, created, used and removed. Keeping one checkout per thread is an explicit policy with a time-to-live.
- **Register before create, release in `finally`.** `WorkspaceManager.acquire` registers the container directory before anything exists on disk; `release` removes it and never throws. A removal that fails keeps its ledger row so the janitor retries.
- **A workspace is at the exact commit the job names,** verified after checkout. A different remote head is a `HeadMovedError`; an unreachable remote is an ordinary failure, never a quiet end.
- **Speed comes from a shared object cache,** not from kept checkouts: one bare mirror per repository under the work root. A workspace hard-links (or copies) the mirror's objects and never borrows them, so removing a mirror cannot corrupt a workspace. Each mirror is a ledger resource with a time-to-live, and `MirrorCache.prune` bounds the count and total size.
- **Credentials reach `git` only through the child environment,** as an HTTP header scoped to the remote's origin. Never in a URL, an argument, a config file or a log line. No credential helper and no helper file is ever written.
- **Host git uses a git directory the host owns.** A workspace has two directories under two different roots. The **work root** holds the agent's directory: the working tree, a home and a temporary directory. The **host root** is a separate configured directory outside the work root; it holds the host's git directory and scratch space for each workspace, and the shared object cache. Both directories are registered in the resource ledger before they are created. Only directories under the work root are handed to a runner. `repo/.git` in the agent's directory is a throwaway repository written for the agent, sharing the host's objects read-only. Every host git call names the host's directory explicitly and never discovers a repository from a working directory, so configuration, hooks, filters, merge drivers, proxies or URL rewrites an agent writes into its repository are never read by host git. Hooks, the file-system monitor, credential helpers, prompts, and user or system configuration are also switched off on every call. What an agent committed is read back as data, and never through a link: a ref file is parsed, and the loose objects and packs are copied into a new, empty repository of the host. Git reads that copy, never the agent's object store. The new objects are re-packed, re-indexed with strict checks, and only then used. A commit is refused (`workspace.commit.refused`, with a reason; one that could not be read is looked at twice) when the store is no plain directory, when it holds more than 100,000 files or 2 GB, when an object is missing or not what its name says, and when looking through the history takes more than a minute or lists more than 32 MB of object ids, and when the commit needs an object that neither the agent made nor the history of the host's head or of the checked-out head holds. That look reads every object of the history, so in a very long one a commit that puts an old file back at a new path is refused as well.
- **A command gets the working tree only when it is on a list,** `TREE_COMMANDS` in `treeCalls.ts`. A tree an agent or a dependency's install script has written to can hold other repositories, with settings of their own. `GitRunner` refuses any other command that names a working tree, and every fetch and push that does; `treeCalls.test.ts` runs every host operation on a tree full of such repositories, and fails when the list and the commands it saw differ. Settings of the machine are not read either, git-lfs among them.
- **Work an agent left is staged file by file** (`stage.ts`): the host lists what differs and names each file to git. A repository inside the tree is left out, and a submodule entry stays as it was committed. Files that ignore rules hide are left out too. How many the change's own new rules hide, how many repositories were left out, and how many submodules are at another commit than the recorded one, is logged as `workspace.leftovers.skipped`. No filter runs, so a file of git-lfs that an agent replaces is committed as it lies there, not as a pointer.
- **The host's git directory is sealed.** Replacement refs and grafts are switched off for every host git call. A digest of the directory's configuration, hooks (and what the `hooks` entry is), attributes, alternates, grafts, shallow file, replacement refs, and the `remotes`, `branches`, `worktrees` and `modules` directories is taken when the workspace is prepared and checked before every host git operation, not only before a push. A mismatch stops the operation before any git process starts.
- **The object format follows the commit.** A head of 64 digits means a SHA-256 repository. The mirror, the host's git directory and the agent's repository are made in that format, which is never a setting. It is fixed for the life of a directory: a mirror or a kept checkout of the other format is removed, with its row in the ledger, and made again.
- **Arguments are arrays;** branch names, refs and commit ids are validated before any process starts.
- **A push is a guarded write.** `push` takes the write-guarded `CodeHost` of the repository and sends through `sendWhenLive`: in `live` the push runs, in `shadow` every local check still runs but the remote is not contacted, `effect.would` is logged and the outcome is `shadowed`, and with writes `off` (or a host that was never wrapped by `guardWrites`) it throws `WriteRefusedError` before any work. It requires the credential the guard itself issued for the repository (`isIssuedPushCredential`): no credential, a fetch credential, a copy or a hand-made object, and shadow mode's stand-in are refused. A remote URL that carries credentials of its own is refused in every mode.
- **History only grows.** The host merges, never rebases, and pushes without any force flag. A push of a base merge names the merged base (`mergedBase`): it must be exactly that one merge commit, and the policy judges only what the commit changes beyond the merge git makes by itself. Before every push the diff policy runs (`evaluatePushPolicy`): the new head must descend from the head the run started on; changes to protected paths, deleted tests or removed test lines, added skip or only markers and early returns in tests, changed file modes, a lockfile change without a manifest change, secret-shaped added lines (binary files included) and oversized changes stop the push. A push is reported only after the remote was read back at the new head; a remote that moved is reported, never overwritten.
- **The base is merged as git objects,** not in the working tree. How files are merged is decided by the `.gitattributes` of the base branch, which the host writes into a directory of their own for the merge, never by those of the pull request. The working tree is moved to the result only when the merge will be committed; a file there that the merge changes and that holds uncommitted work stops the merge before anything is changed. A prediction, an approval carried over a merge and the comparison before a push use the same merge, so they agree with it.
- **Lockfiles are regenerated, never merged as text,** by a configured command run through an injected function.
- **Interrupted work is preserved** as one patch that records its base commit and is applied only to that commit, and only when it applies completely.
- **An approval is carried across a base merge only when that is provable** (`decideCarry`): every commit between the approved commit and the head is a two-parent merge with exactly one parent on the base, its tree equals a clean merge of its parents, the base's files and the pull request's files are disjoint, the chain is bounded, and it starts at a commit an external review approved, never at an internally approved or a carried one. The facts are read in the host's git directory with no working tree, so attributes in the pull request cannot run a merge driver or forge a clean merge.
- **Shared dependency stores are bounded.** A package manager's store may be shared between ephemeral workspaces through `DependencyStore`; each store is a ledger resource with a time-to-live and a size limit, and is removed whole when over it.
- **Removal stays inside the work root,** never deletes through a symbolic link or junction, retries busy entries and clears read-only bits.

| File                  | What it provides                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `types.ts`            | The contract handlers use: `WorkspaceManager`, `Workspace`, policies, errors                                                         |
| `manager.ts`          | `GitWorkspaceManager`: ephemeral and per-thread workspaces                                                                           |
| `cache.ts`            | `MirrorCache`: the bounded shared object cache                                                                                       |
| `git.ts`              | `GitRunner`: hardened, credential-safe `git` invocation; `GitError`                                                                  |
| `gitVersion.ts`       | The oldest git a worker can make checkouts with, and what to say about an older one                                                  |
| `objectFormat.ts`     | Which object format a commit id, a git directory and a new bare repository have                                                      |
| `exec.ts`             | `Exec`: the process boundary, with process-tree kill on timeout or abort                                                             |
| `lock.ts`             | `KeyedLock`: in-process queue per directory plus a required cross-process lock                                                       |
| `paths.ts`            | Work root layout, safe directory names, containment check                                                                            |
| `preflight.ts`        | `checkRootIsolation`: startup check that agents cannot write the host root                                                           |
| `refs.ts`             | Validation of branch names, refs and commit ids                                                                                      |
| `remove.ts`           | `removeTree`, `withScratch`, stale git lock cleanup                                                                                  |
| `agentRepo.ts`        | The host/agent repository split: the agent's throwaway repository, reading its head as data, the seal                                |
| `quarantine.ts`       | `importAgentCommit`: copies the objects of an agent's commit and takes over only what the agent made                                 |
| `plainFile.ts`        | Reads files below a directory an agent can write, without following a link                                                           |
| `hostGit.ts`          | `GitHost`: adopting agent commits, base merge, lockfile regeneration, committing leftovers, pending diff, push dry run, guarded push |
| `treeMerge.ts`        | `mergeTrees`: two commits merged without a working tree; moving the working tree to the result                                       |
| `treeCalls.ts`        | Which git commands may be given a working tree, and what every call says about submodules                                            |
| `stage.ts`            | `stageTree`: stages a working tree file by file; counts what new ignore rules hide                                                   |
| `restoreTree.ts`      | `restoreTree`: puts a working tree back to its index, never through a link; ignored files stay                                       |
| `submodules.ts`       | `countMovedSubmodules`: which submodules are at another commit, read as data                                                         |
| `policy.ts`           | `evaluatePushPolicy`: the pure diff policy applied before every push                                                                 |
| `defaultBranch.ts`    | The last look before a push: where the branch is, and that it is not the default one; unknown is a refusal                           |
| `remoteRefusal.ts`    | Why the remote refused a push, read from what git printed; a closed list, everything else is tried again                             |
| `history.ts`          | `readHistory`: each commit object of a range (message, names, headers) and what each commit adds, as text                            |
| `scanTrees.ts`        | `writeScanTree`: the files of a commit for a scanner, without links, with scanner settings from the base branch only                 |
| `ciFiles.ts`          | `readCiFiles`: the files a pull request changes and the CI definitions of the base branch, for the scan of the scripts that CI calls |
| `scanBase.ts`         | `sameScanInput`: whether a scan against a moved base would be given nothing new, so that a clean result can be kept                  |
| `inspect.ts`          | Reads the policy's facts from git; scans added lines for secrets and disabled tests                                                  |
| `lostBase.ts`         | Files in which a change of the base branch is missing after the run merged it                                                        |
| `ownChange.ts`        | What a push is compared with (less what a merge of the base brought in), and what it does to the tests                               |
| `testChanges.ts`      | Pure: tells new tests from changes to existing ones, and finds the files test scripts name                                           |
| `imports.ts`          | Pure: reads what a JavaScript or TypeScript file imports                                                                             |
| `resolve.ts`          | Pure: finds the file an import means, from the paths, manifests and compiler settings of a tree                                      |
| `testSubject.ts`      | Pure: whether a test is named after a file, which makes the file its subject and no helper                                           |
| `testHelpers.ts`      | Finds changed files that only tests import, within limits on files, bytes and time                                                   |
| `cleanTree.ts`        | `withCleanTree`: the files of one commit in a directory no agent has seen, removed afterwards                                        |
| `links.ts`            | `linksLeadingOut`: which symbolic links of a commit lead out of its own files                                                        |
| `capture.ts`          | `captureWork` and `applyPreservedWork`: saving and restoring interrupted work                                                        |
| `glob.ts`             | Path patterns for policy rules                                                                                                       |
| `carry.ts`            | `decideCarry` (pure) and `readCarryFacts`: the approval-carry proof                                                                  |
| `store.ts`            | `DependencyStore`: bounded shared directories for package-manager stores                                                             |
| `changeFacts.ts`      | `readChangeFacts`: lines, file lengths, base attributes and manifests of a change, for the size limits                               |
| `baseChanges.ts`      | `readBaseChanges`: what the base branch did meanwhile to the files a pull request changes                                            |
| `takenNames.ts`       | `readTakenNames`: new files of a pull request whose path, or whose number in the same folder, the base has given away                |
| `commitBundle.ts`     | `bundleCommit` and `unbundleCommit`: a commit that was never pushed, carried from one checkout to another and checked on arrival     |
| `commitChange.ts`     | `commitChange`: what a commit that was never pushed changes, as a list of files and a patch a person can apply                       |
| `unpushedCheckout.ts` | `placeCommit` and `changeAgainst`: a checkout moved to such a commit, and its change against the base branch                         |

Layout under the work root:

```
<work root>/jobs/<name>/      the agent's directory of one job: repo/ (working tree), home/, tmp/
<host root>/jobs/<name>/      the host's directory of the same job: git/ (its git directory), tmp/
<work root>/threads/<name>/   the agent's directory of a kept checkout (per-thread policy only)
<host root>/threads/<name>/   the host's directory of the same kept checkout
<host root>/cache/<name>.git  one bare mirror per repository
<host root>/transcripts/<name>/ one directory of agent run logs per pull request
<work root>/deps/<name>/      one bounded shared store per package manager
```

Tests under `test/workspace` use real temporary git repositories and fail if a test leaves its temporary directory behind. `HAIL_TEST_OBJECT_FORMAT=sha256` runs them against SHA-256 repositories.

**What isolates the host's repository, and when it does not.** The separation of the two roots is the only thing the host relies on. It isolates in two cases: the runner is `sandboxed` (it confines an agent's writes to the directories it was handed, and none of them is under the host root), or agents run as a different operating-system account that has no write permission on the host root.

**An agent that runs as the host's own account, under a runner below `sandboxed`, can write the host root.** Nothing stops it: the runner does not, and the file permissions are the host's own. In that setup the seal and the object check before a push **detect** a change to the host's repository; they do not **prevent** one, and an agent that can write the directory can in principle also write what the checks read. `checkRootIsolation({ workRoot, hostRoot, runnerEnforcement, agentIdentity })` reports this at startup as a list of typed problems (`roots-overlap`, `host-root-missing`, `host-root-writable-by-agent`, `cannot-verify`), using only `stat` and `access`. Composition is expected to refuse roles that get a writable workspace while the list is not empty, unless the operator explicitly accepts running with detection only. An empty list means no problem was found, not a proof: access control lists, a writable parent directory and privileged agents are outside what it sees.

Because of that, the host does not believe what it finds in its own git directory beyond the seal. `HEAD` must name the workspace branch, and the branch must be on the commit the host last placed it on (or on the commit the agent's repository names, which is checked as untrusted input). A remote branch's commit is never read from a ref kept there: the remote is asked for the id, the branch is fetched into a ref that lives for one call, and the two must agree. The index is rebuilt from the commit's tree before a merge. A mismatch is `WorkspaceTamperedError`, and a push is refused.

The agent's repository reads the host's objects through an alternates file, so the agent needs read access to `<host root>/**/git/objects`, never write access.

Status: workspaces, the object cache, the git runner, host merges, guarded pushes, preserved-work capture and the approval-carry proof are implemented. The durable store behind `ArtifactWriter` belongs to the usage and budget module and is not implemented here.
