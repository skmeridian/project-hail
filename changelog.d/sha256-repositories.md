Added: Hail works on repositories that use SHA-256 commit ids. Before, the first fetch failed and no review or fix ran. The commit a job is about decides the format; there is no setting. Tried with local repositories, not on a code host.

Changed: A worker that takes agent jobs (`--capabilities agent`) needs git 2.38 or later and does not start with an older one. Before, it started, and merges of the base branch and every push of a fix failed.
