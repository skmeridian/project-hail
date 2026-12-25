Changed: `agents.<id>.timeout`, the wall-clock limit of one agent run, defaults to `2h` (was `30m`). `idle_timeout` (10 minutes without output) stays the normal end of a stuck run. A run that reaches the wall clock is always reported as a timeout, also when it had already printed an answer.

Changed: The example systemd unit and Kubernetes manifest for the agent worker wait 130 minutes for a running job before they stop it. The duration histograms have a 2 hour bucket.
