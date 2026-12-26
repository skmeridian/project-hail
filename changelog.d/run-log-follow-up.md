Changed: The newest log of each open pull request stays beyond `cleanup.transcripts.max_age`, within the total size.
Fixed: The log of an agent run goes on after a full disk and says how many lines are missing.
Fixed: The place of a crashed worker's run in a shared sign-in stays taken while its agent may still run, at most until an hour after the run's `timeout`.
