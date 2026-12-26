Changed: **Behaviour change:** a person's "Request changes" review blocks the merge until the same account approves or an authorised person dismisses or clears it. It stays in force after new commits, also when the code host dismisses it as stale. The notice names the account id and the command that clears it.

Added: `bot:clear-review <review id>` clears one such review. It needs the permission of `bot:unhold` and is audited.
