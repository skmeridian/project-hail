Fixed: on Linux, a process whose state cannot be read is no longer taken for one that is gone. `hail gc` leaves its workspace alone and tries again later.

Fixed: when consent cannot be read, the regular look for lost work says `unreadable` in its log and no longer `no-consent`.

Fixed: when the outcome of a comment or of a re-run of checks got lost and the code host leaves out who wrote the comment, or how often the run was started, Hail does not send it a second time.
