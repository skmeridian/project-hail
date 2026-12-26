Fixed: Merging: on GitHub, `sync.require_up_to_date` and the `fast-forward` strategy no longer hold back every pull request. GitHub's merge status never says that a branch is up to date, and names "behind" only when nothing else blocks the merge. When a merge needs the answer, Hail now compares the base branch with the judged commit itself (one more read, `Contents`). An unreadable answer is still a wait.

Fixed: Merging: a code host that refuses to delete the merged branch no longer makes the finished merge a failed job. The merge is recorded as done first and the deletion is tried once; the log says why the branch stays (`merge.branch`). Where the base branch uses a merge queue, a branch that is only behind is not updated any more: the queue does that itself.

Fixed: Reviews: a git failure while looking for names the base branch has already given away no longer fails the review. The hint is left out and logged (`review.names-unread`).
