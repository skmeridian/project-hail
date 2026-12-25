Added: When the security scans of a commit finish clean after a notice said that they did not finish, one message takes the notice back. Before, the pull request went on without a word and the notice stayed the last thing said.

Fixed: A command is no longer lost when the role of its author, the consent or the opt-in could not be read. The comment is tried again, and nothing runs meanwhile. When the role stays unreadable, the last try says so on the pull request.
