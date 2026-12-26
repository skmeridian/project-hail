Added: `hail gc --dry-run` reports what cleaning up a host and the database would remove, and why, and changes nothing. It needs the configuration file and `HAIL_DATABASE_URL`, no code host credential. Removing is not built yet: without `--dry-run` the command refuses.

Fixed: the janitor no longer treats a checkout that another host registered as an orphan when both use the same volume, and it no longer lists or deletes through a managed directory that is itself a link. Nothing ran the janitor in operation before this.
