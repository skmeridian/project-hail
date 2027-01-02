Added: `forges.<id>.polling.checks_interval` (default `5m`). Without webhooks, a merge that waits for checks asks for them again at this interval.
Fixed: Without webhooks it could take up to an hour until Hail noticed that the checks had finished.
