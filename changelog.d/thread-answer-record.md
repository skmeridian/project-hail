Changed: Hail's decline or deferral in a review thread is recorded for the very reply and its commit, no longer for the thread. Another reply of Hail's does not count in its place, and at a later commit the answer counts only when that commit contains the earlier one and a review of it is required. A thread that Hail declined or deferred before this version needs a reply by a trusted person.

Changed: A comment by a trusted person after Hail's answer blocks the merge until a trusted person resolves the thread. A comment by another person who can write to the repository, or whose access Hail cannot read, blocks in the same way. Hail opens a thread again that it had resolved, once per comment, and one notice says what to do. The comment starts no fix round by itself. Azure DevOps does not say who resolved a thread, so there the comment itself is the decision.

Changed: A comment by the configured external reviewer after Hail's answer ends that answer, until the same reviewer passes the current commit.

Fixed: A comment written or changed in a review thread while a fix round runs is no longer overruled. When the fixer was not shown it, Hail records no answer and leaves the thread open.

Fixed: Hail can answer and resolve a review thread again after somebody opened it again. Before, it resolved each thread only once.
