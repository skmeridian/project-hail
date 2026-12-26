Fixed: `merge.delete_branch` no longer deletes a branch that `merge.base_branches` lists. A merged pull request from such a branch, `develop` into `main` for example, keeps it.
