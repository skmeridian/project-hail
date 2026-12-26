Changed: `hail serve` answers a signed event of a repository that is not configured with 200 and stores nothing; before, it became a job that the worker dropped. The log event `repo.unconfigured.warn` names the repository. An event of a repository that was renamed is still taken in when its id is known. The counter `hail_unconfigured_repo_events_total` no longer counts what `hail serve` ignores.

Fixed: An event, action, state or permission from a code host that is named like a property every object has (`constructor`, `toString`) is treated as unknown.
