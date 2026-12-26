Added: Limits counted in Postgres over every worker: `jobs.max_heavy_jobs` (default 8, all repositories together), and per repository `queue.max_working` (default 4 pull requests with heavy work under way) and `queue.max_sync` (default 1 background job). Heavy work is every agent run, security scan and measuring of a change

Changed: `jobs.concurrency` and `jobs.min_free_memory` now also cover security scans and measuring, which clone the repository and may take minutes. They used to run beside the agents as short jobs

Added: `worker.claim.waiting` in the log of a worker that has a free place and may claim none of the due jobs. It names the reasons with counts (limit over all workers, limit of the repository, a repository this instance does not hold, paused agents, memory, a paused worker, excluded kinds) and repeats at growing intervals

Fixed: A worker no longer claims a job of a repository that another instance serves. Such a job used to be put back and hidden for a while from the instance that serves it, could fail after too many of these, and ended as ignored when the worker did not list the repository at all
