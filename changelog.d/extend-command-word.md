Fixed: `commands.extend` takes effect. Before, Hail listened for `bot:extend` whatever the configuration said.

Added: `commands.unhold` names the word that lifts a hold (default `bot:unhold`). `bot:hold` and `bot:hold-merge` always hold, also when `commands.hold` names another word.
