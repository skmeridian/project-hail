Fixed: **Safety:** a line of the description that starts with the hold tag (`bot:hold-merge`) now holds the merge and the fixer, whatever follows it. Only the hidden `<!-- ... -->` form counted, so such a pull request could merge. Other case, spaces, list markers, emphasis and backticks around the tag are accepted, in a comment as well. The notice names the line or the comment.

Fixed: a description or comment full of code spans no longer keeps the tag reader busy for seconds.
