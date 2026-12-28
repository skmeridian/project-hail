Added: An installation guide (`docs/setup.md`) from an empty Linux machine to a Hail service on GitHub, starting in shadow mode. The short trial stays in `docs/try-shadow-mode.md`.

Changed: The example systemd worker unit sets a home, a PATH and writable sign-in directories under `/var/lib/hail`. The ingest unit stops within 15 seconds. Neither unit has been installed on a host.
