Fixed: A command counts from when its comment was written, not from when Hail handles it. `bot:approve` and `bot:extend` no longer count for a commit that was pushed after them, and `bot:unhold` no longer lifts a hold that is newer than it. Where Hail cannot tell, nothing is recorded and one answer asks for the command again.

Added: `bot:approve <commit>` and `bot:extend <commit>` name the commit they are for, with at least 7 characters.

Fixed: A command is no longer lost when the role of its author, the consent or the opt-in could not be read. The comment is tried again, and nothing runs meanwhile. When the role stays unreadable, the last try says so on the pull request.
