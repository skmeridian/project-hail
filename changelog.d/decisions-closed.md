Added: `hail decisions` marks a pull request that was closed, with the time, and `--json` has `closedAt`. It does not say whether the pull request was merged, because Hail does not record that.

Fixed: `hail decisions` shows a wait that is over as `WAIT IS OVER` and counts it as stuck, its last line counts all pull requests also when a filter is given, and `--json` escapes characters that a terminal would act on. It also says when a worker gives no sign of life, and that a person merges when `merge.mode: manual` is all that is open.

Fixed: a command that prints a list ends quietly when its reader closes the output early, as in `hail decisions | head`.
