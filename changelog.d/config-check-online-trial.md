Added: `hail config check --online` asks the code host of every served repository, with reads only, whether Hail could work there: is the repository shown and can git read it, can the credential for cloning write, can the rules of the default branch be read and do they stop every merge, does the opt-in label exist, and is every configured account id an account. It exits 1 when Hail could not work. Built for GitHub.

Added: `hail config check` warns when an account has a role and is also `bot_id` or one of `foreign_bots`: Hail takes no opt-in and no command from a bot.
