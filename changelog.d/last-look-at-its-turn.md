Fixed: a merge that waits behind other writes looks at the checks, the reviews and the threads again when its turn comes, as it already did for holds, consent and comments. When something changed, nothing is sent and the gate judges the commit again (`facts-changed`); after five times for one commit one notice names what kept changing. In `merge.mode: manual` the comment that the pull request is ready gets the same look, so a hold placed meanwhile stops it.

Fixed: with `merge.delete_branch`, the branch stays when somebody wrote `off`, took the opt-in away, or pointed another pull request at the branch while the deletion waited for its turn.

Fixed: Hail asks again whether others work from a branch when its commits are about to leave, not only before they are inspected. An update or a conflict fix is not pushed when another pull request was based on the branch in between, and nothing is pushed to a pull request that was closed in between.
