Fixed: In `queue` mode Hail now follows a merge-queue entry that somebody else made. When it leaves the queue without a merge, one notice says so, and Hail does not queue that commit by itself.
Fixed: The job that carries out a merge is told apart by commit, so one queued for an older commit cannot stand in for a new pass.
Changed: The log event `merge.done` of a merge held back in shadow mode names the planned mode (`direct`, `auto-merge` or `queue`).
