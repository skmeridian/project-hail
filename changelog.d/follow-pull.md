Added: Hail follows the pull request of a build until it is merged or closed, also when building was switched off meanwhile. The builder stays switched off until the steps after it exist.
Added: a pull request that a person opens again goes on without a new label, unless its split has ended.
Added: the next part of a split waits until the default branch shows the merge of the part before it, and says so when that takes longer than `build.unread_wait`.
