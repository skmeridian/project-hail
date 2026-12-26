Security: An account listed in `foreign_bots` no longer counts as a person when the code host does not flag it as a bot: its approval does not count towards the code host's own rules, and it neither opts a pull request in nor answers a review thread, even when it is also listed as a maintainer. A match by `login` is enough.

Added: `hail config check` and the start of a worker warn about an account that is listed as a bot and holds a role as a person, say what it can no longer do, and name the remedy.
