Fixed: `merge.delete_branch` no longer deletes a branch from which another open pull request comes, nor the default branch of the repository.

Added: `merge.protected_branches`, names or globs of branches that are never deleted. It was documented, but did not exist.

Changed: the setting `cleanup.delete_merged_branches`, which never had an effect, is gone. A configuration that names it is refused and pointed to `merge.delete_branch`.
