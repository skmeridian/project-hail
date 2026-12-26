# 0014. A review binds to its base branch as well

- Status: Accepted
- Date: 2026-12-25

## Context

A pull request can be pointed at another base branch without a new commit. The commits stay the same, but what the pull request would change does not: a pull request stacked on another one shows only its own part, and the parent's changes appear in it once it points at the default branch. Until now a review was bound to the head commit alone. A pass given on the old base therefore went on counting on the new one, for a change that nobody had looked at. The same held for an external approval and for a pass that rests on declined findings.

## Decision

A review counts for the head commit it names **and** for the base it was made on.

- Every review of Hail's own records the base branch by name and a hash of the exact diff that was reviewed, next to the branch's newest commit where that could be read (`detail.base`: `branch`, `diff`, `tip`). A pass from declined findings takes over the record of the review it rests on.
- It counts while the pull request points at that branch. On another branch it counts only when the diff read there now has the same hash. A review that found the change superseded, because its base branch already does the work, counts on that branch only: the finding is about what the branch holds, not about the diff.
- A record without a base does not count.
- When Hail sees another base at a known head, it treats that head as new, unless the diff is the same: earlier notices no longer stand for it, the external reviewers are asked again, and the loop starts with a review. An answer of an external reviewer that is not newer than that moment does not count, because nobody tells Hail which base the reviewer looked at.
- A base that changes while a review runs does not stop the review. Its result is kept for the diff it began with, without a branch name, and the pull request is reviewed again for the new base. The same holds when it was pointed at another branch and back again meanwhile: when somebody touched the pull request during the review, Hail reads the diff once more at the end, and one that differs from the reviewed diff, or cannot be read, counts as a change.
- Requests for changes follow the same rule. They are not carried to a base they were not made on; the new review decides. Open review threads and a person's request for changes stay in force as before.

## Approvals by people

A person who approved saw one change, and a change of the base can make it another one. So the same rule holds for people, and it is stricter:

- A change of the base branch voids every approval given before it, also when the pull request would change the same on the new branch. Hail says so once: the base changed from one branch to another after the approval, please approve again.
- An approval on the code host names no base, so the time decides. It counts only when it was given after the moment Hail saw the change. One given between the change and that moment has to be given again.
- Hail writes down the base branch per pull request, not per commit, because some code hosts keep an approval across commits. A change from before Hail first saw the pull request is not known.
- The `approve` command records an approval, and no condition reads that record yet. When one does, the record needs the base branch and the hash of the diff, like a review.
- What cannot be read does not count.
- A person's request for changes stays. What stops a merge is not lifted by a change of the base.
- While the base is the branch of another open pull request, Hail asks nobody for an approval.

**Possible later, not decided here:** keeping an approval when the pull request changes exactly the same as before. It would need a pull request of its own and all of these conditions:

- The change of the base and the merge of the new base into the pull request are judged as one step: the diff of the approved head against the old base equals the diff of the new head against the new base. After a squash merge of the parent the two are not equal at the moment the base changes, only after that merge.
- The new head is a merge without conflicts that Hail made, or that Hail can make again with the same result.
- The files that come in with the base do not overlap the files of the pull request.
- A conflict that was resolved, a read that failed or any difference voids the approval.

## The second way to name both

In shadow mode Hail cannot merge the base into a pull request. A review there can run on a trial merge instead: a merge commit that Hail makes locally from the head and the newest commit of the base, with the same id every time for the same two commits. Such a verdict names head and base by itself. It is kept in the same record (`detail.base`, with the base commit it was made on), so there is one place that says what a review was made on and one rule that decides whether it counts. This record comes first; the trial merge is built on it and is not part of this decision's first change.

## Why a hash of the diff

The hash is stricter than git's patch id, which ignores line numbers and white space. It also differs when only the context moved: another change on the base shifted the lines, or changed a line next to the pull request's own. Then Hail reviews again although the change itself may be the same. That costs one review and is the safe side. The usual case still holds without a new review: the parent was merged with a merge commit, and the child's diff is the same text as before. After a squash merge the parent's changes show up in the child's diff, so it is reviewed again.

## Consequences

- The rule "a review binds to a commit" becomes stricter. Nothing that did not count before counts now.
- New commits on the same base branch change nothing here. Whether the head has to contain them is decided elsewhere (`sync`).
- Pull requests that were reviewed before this change are reviewed once more.
- Keeping an approval when the base branch was merged into the pull request (`approval.carry_on_base_merge`) is a separate rule for a new head. It uses the same record, `detail.base`, and asks for the same branch name.
- A diff that cannot be read proves nothing: nothing merges on it, and the read is tried again. It is needed only when a review of the same commit names another branch.
- Hail knows only the base branches it saw. A change from before it first looked at a commit leaves no trace, and the external answers of that time count.
- An external answer that was begun before the change and posted after it counts. Nothing on the code host tells the two apart.
- Built in three parts: Hail's own reviews first, then the answers of external reviewers and the fresh start after a change of the base, then the approvals by people. Until the last part is in, an approval by a person still counts after a change of the base.
