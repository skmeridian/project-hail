# changelog.d

Changelog fragments. A pull request with a user-visible change adds one small file here instead of editing [`CHANGELOG.md`](../CHANGELOG.md). Two pull requests then never touch the same lines, so the changelog stops being a source of merge conflicts.

## Writing a fragment

- One file per pull request, named `<short-slug>.md`: lower-case letters, digits and hyphens (for example `widget-cache.md`). Pick a slug nobody else is likely to pick; the area and the topic of the change is usually enough.
- The first line starts with the category and a colon, then the entry as it should read in the changelog:

  ```
  Added: Widget cache (`src/widgets`): a bounded cache for rendered widgets. Nothing reads from it yet.
  ```

- The categories are those of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`.
- There is no front matter and no leading `-`. Lines that follow continue the same entry, up to a blank line. A change that needs a second entry (say an `Added` and a `Fixed`) puts it after a blank line, again starting with a category.
- Write what a user or operator would want to know, in full sentences. Say what is not wired or not verified yet; an entry must not describe more than the tree holds. Mark a behaviour change with `**Behaviour change:**`.
- No fragment is needed for a change nobody outside the code would notice (a refactoring, a test, a typo).

## Checking and folding

| Command                  | What it does                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `pnpm changelog:check`   | Checks that every fragment here is valid. Changes nothing.                                                |
| `pnpm changelog:collect` | Folds every fragment into `CHANGELOG.md` under Unreleased, in file-name order, and deletes the fragments. |

A maintainer runs `pnpm changelog:collect` when preparing a release, or whenever the directory has grown, and commits the result as its own pull request. That is also the moment to refresh the status page with `pnpm status:write`. If any fragment is invalid, nothing is folded and nothing is deleted.

CI (the `changelog` job) runs the check on every pull request and refuses one that edits `CHANGELOG.md` directly. The only change to `CHANGELOG.md` it accepts is one that also removes fragments, which is what folding does. To reword an entry that was already folded, a maintainer makes that edit in the pull request that folds the next batch.

The folding logic is in [`scripts/changelog/fold.ts`](../scripts/changelog/fold.ts), which is pure and unit-tested in `test/scripts/changelog.test.ts`; [`scripts/changelog-collect.ts`](../scripts/changelog-collect.ts) is the thin shell that reads and writes the files. Neither adds a dependency.
