Fixed: After a worker crashed, its unfinished agent run kept the place in a shared sign-in (`accounts`) until a cleaning pass ended it. The place is now free as soon as `jobs.lease` has passed.
