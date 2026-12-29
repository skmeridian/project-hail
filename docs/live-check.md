# Live check of the GitHub adapter

A tool for contributors. It tries every kind of write that Hail makes, and a few reads, on the real GitHub in a test repository made for nothing else, and compares the answers with those of the fake code host our tests use.

It is not part of `hail`, not run in CI, and not in the package or the image. The source is in `scripts/live-check/`. It was run three times with `--write` on 2026-12-26, against github.com, on a private repository made for that: once in each of [the three set-ups](#the-three-set-ups). Every step ended as Hail expects, in all three. A faultless run, with the ruleset below in place, exits 0.

## What it refuses

- The repository is named twice, as the argument and in an environment variable, and its name ends in `-testbed`.
- The repository holds a file `.hail-testbed` with a fixed text, which names the repository and its id.
- It holds nothing the tool did not make: no other file on the default branch, no other branch, tag, release, issue or pull request, closed ones included. A fork, an archived and a renamed repository are refused too.
- Without `--write` it only reads. `--write` and `--clean` also need a variable.
- Every request passes a gate that knows this one repository and a closed list of writes. Every git process passes a second one. What a gate refused is listed at the end, and the run then counts as failed.

## Prepare

A person does this once.

1. Make a repository whose name ends in `-testbed`, **without a README, a licence or a `.gitignore`**: the tool refuses a repository that holds them. Its first commit adds one file, `.hail-testbed`, with this text and your own values. The id is what `gh api repos/octo-org/widgets-testbed --jq .id` prints.

   ```text
   Hail live check: this repository was made for tests and holds nothing else.
   repository: octo-org/widgets-testbed
   id: 5001
   ```

   For the merge queue it must be a public repository of an organisation, or one of an organisation on GitHub Enterprise Cloud. Elsewhere the queue steps are "not tried".

2. Make a GitHub App for this alone and install it on this repository alone, with exactly these repository permissions:

   | Permission      | Access         |
   | --------------- | -------------- |
   | Contents        | Read and write |
   | Pull requests   | Read and write |
   | Issues          | Read and write |
   | Commit statuses | Read and write |
   | Checks          | Read           |
   | Actions         | Read           |
   | Metadata        | Read           |

   **No Workflows and no Administration.** One step expects GitHub to refuse a workflow file because the first is missing.

3. Store the App's private key in a file that belongs to you alone (mode 600). The tool refuses it otherwise. On Windows it cannot check this and says so: look at the file's permissions yourself.
4. Run `pnpm install` in your clone of Hail, then the tool once, as shown [below](#run). It only reads. If it refuses the repository, it says why.
5. For the merge queue, make the branch `live-check-rules` from the default branch, and a ruleset with these settings:

   - Target only the branch `live-check-rules`.
   - Require a pull request, with 0 required approvals.
   - Require the status check `live-check`.
   - Require a merge queue: method squash, at least 1 entry, no waiting time.

   With a required approval the App's own pull request could not enter the queue. The tool reads that this check is required before it queues anything. It reports the check for the commit the queue built, then waits for the queue to merge.

## Run

```sh
export HAIL_LIVE_CHECK_REPOSITORY=octo-org/widgets-testbed
export HAIL_LIVE_CHECK_APP_ID=1001
export HAIL_LIVE_CHECK_APP_KEY_FILE=/path/to/key.pem

# Reads only, and lists what it would write
pnpm exec tsx scripts/live-check/main.ts octo-org/widgets-testbed

# Tries the writes, then cleans up
HAIL_LIVE_CHECK_WRITE=yes pnpm exec tsx scripts/live-check/main.ts octo-org/widgets-testbed --write

# Only cleans up, after a run that was cut off
HAIL_LIVE_CHECK_WRITE=yes pnpm exec tsx scripts/live-check/main.ts octo-org/widgets-testbed --clean
```

- **One run at a time.** Two at once would clean up each other's branches.
- **Not behind a proxy.** With a proxy variable in the environment the tool starts no git, and names the variable.
- Ctrl-C stops after the current step, and the cleanup still runs.

A read-only run exits 0 when the reads passed. It lists the write steps and does not try them; that is not a failure. It exits 1 when a read failed. With `--write`, the exit code is 0 when every step is as expected, and 1 when a step is not, was not tried, or a gate refused a request. The exit code is 2 when nothing was checked.

A step whose verdict is `not tried` makes the exit code 1. That is what the merge-queue steps do when `live-check-rules` has no merge queue, which is the case on a repository that is not a public repository of an organisation, or a repository of an organisation on GitHub Enterprise Cloud. The listed operations without live-check steps are always printed and do not change the exit code.

To run the read-only issue-source check, set `HAIL_LIVE_CHECK_ISSUE_NUMBER` to an existing issue number in the named test repository that has at least one comment. It reads the issue comments and their GraphQL editors by node id and writes nothing. A missing comment node is handled when GitHub returns both `null` in `nodes` and a top-level `NOT_FOUND` whose path is inside `nodes`; the unit test uses an invented response for that case.

## Read the result

The command without `--write` prints a table with the columns Capability, Call, Result and Detail. Result is `pass`, `fail` or `skip`, then a count of each, then the writes it would try. A `skip` does not fail that run: the exit code is 0 when no row is `fail`. The words `as expected`, `UNEXPECTED`, `FAKE DIFFERS` and `not tried` appear only after `--write`.

With `--write`, one row for each thing that was tried: what GitHub answered, what our fake answers, and the result.

| Result       | Meaning                                                                            |
| ------------ | ---------------------------------------------------------------------------------- |
| as expected  | GitHub answered as Hail expects, and so does the fake                              |
| UNEXPECTED   | GitHub answered something else. Hail's adapter or what we expect is wrong          |
| FAKE DIFFERS | GitHub answered as expected and the fake does not. Correct the fake, not the table |
| not tried    | An earlier step or a preparation is missing, or the row says why no step exists    |

The pushes have no fake, as our tests push with real git. Their rows say so and are judged by GitHub's answer alone.

The output holds no token, no account name and no text from GitHub, only fixed words, counts and names of settings.

GitHub answers "May push there" only where classic branch protection is in force: on 2026-12-26 it said no for the token for reads and yes for the token for writes there, and with a ruleset alone both lines were `not told`.

**Not proved by this tool:** the refusal of a workflow file is tried with an ordinary commit only. A merge that brings in a workflow file from the base is expected to be refused the same way.

## The three set-ups

Some fields about bypassing rules are documented thinly. Run the tool once in each set-up of `live-check-rules`. It says which one it found and what to switch for the next:

1. a ruleset, with the App not on its bypass list
2. a ruleset, with the App on its bypass list as "always"
3. classic branch protection and a ruleset together, with the App off the list again

The tool cannot know what you meant to set up. If it names another set-up than yours, GitHub's answer differs from what Hail expects, and that is a finding.

It also counts for how many reviews GitHub says that the author may push. For this, let a person with write access and an outsider each review one of the tool's pull requests. Closed ones will do.

## What stays

The cleanup runs at the end, also after a failure and after Ctrl-C. It takes the tool's open pull requests out of the queue first, then closes them, and deletes its comments, branches and labels. A failure while leaving the queue is reported and does not stop the rest.

- Pull requests stay, closed: GitHub cannot delete them. A merged one leaves nothing on the default branch.
- **All labels under `live-check/` are deleted,** whoever made them: GitHub does not say who made a label.
- A branch under `live-check/` is deleted when the App made its last commit, when the name belongs to this run, or when the name is exactly one a run of the tool makes and the tip is the default branch's last commit. Any other name under the prefix is left alone and reported, including one that only points at that commit.
- `live-check-rules` stays. Each run that writes merges one commit onto it, and only the queue does that writing: the file `live-check/queue.txt`, whose single line the next run replaces. The tool does not push to that branch.
- A branch named `gh-readonly-queue/live-check-rules/pr-<number>-<commit>` is the queue's temporary branch. It is not counted as a branch the tool did not make, and the tool does not delete it. A stop between the check and the merge leaves the pull request queued; the next cleanup takes it out, and a later run still accepts the repository.
- `.hail-testbed` stays for the next run.

## The passage through the queue

After the earlier queue steps, a run that writes does this. On 2026-12-26 it went through on the real GitHub, on a private repository made for that. The queue built its commit some seconds after the entry was made.

The same runs showed that GitHub's answer about a merged pull request does not name the merge commit any more in the API version Hail asks for. Only the answer to a merge does. Hail decides nothing by it.

1. It puts the pull request in the queue again and looks for exactly one branch `gh-readonly-queue/live-check-rules/pr-<number>-<commit>`. The tip of that branch is the commit the queue built. The pull request's own head is not that commit.
2. It checks that the entry is in the queue and the pull request is not merged yet. That is the moment Hail relies on: the check is not reported before then.
3. It reports `live-check` as passed for that commit alone, the same way the set-up reports a check.
4. It waits up to three minutes for the merge. It then wants: merged, `live-check-rules` is at the very commit the queue built, the entry is gone, and the queue's last removal does not say `manual`. Notes say which word the removal uses and whether the read of the merged pull request names its merge commit.
