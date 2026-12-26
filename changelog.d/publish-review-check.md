Added: `checks.publish` works on GitHub with an App: Hail publishes the check `hail/review` on the head commit. It succeeds only when the required reviews passed at exactly that commit, so a rule of the code host can require it from the App. A later review of the same commit that asks for changes takes the success back, also after a stop. It needs the permission "Checks: write"; without it Hail stops with a notice instead of merging. It has not run against GitHub yet.

Changed: `checks.publish.enabled` is now `false` by default. The setting had no effect before.

Removed: the setting `checks.publish.gate`. It never had an effect; remove it from your configuration, because the loader refuses unknown settings.

Changed: Hail no longer asks GitHub for the permission "Commit statuses: write", which it never used.
