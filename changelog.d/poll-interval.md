Changed: a worker polls each forge at its own `polling.interval`. Before, the shortest interval counted for all of them. While one process polls a repository, no other process reads it.
Fixed: `hail serve` refuses to start with an empty webhook secret.
