Security: A hold in the description no longer ends when just anybody who can edit the description takes its line out. Hail records it, and it ends when a person who may `unhold` removed the line, or with `bot:unhold`.

Fixed: A hold in a comment counts before its event was handled: Hail reads the comments again right before it pushes a fix, merges or puts a pull request into the merge queue. A changed or hidden comment holds too, and the limit on commands no longer refuses a hold.
