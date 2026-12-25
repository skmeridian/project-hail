Fixed: the example environment files for systemd and Compose set `DATABASE_URL`, which nothing reads. They now set `HAIL_DATABASE_URL`.
Changed: the systemd, Compose and Kubernetes files start `hail worker` with flags it has, and no longer contain a timer for `hail tick`, because a running worker does that work.
