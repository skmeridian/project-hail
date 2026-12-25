Added: `hail worker` evaluates the merge gate in shadow mode, with the repository's own settings for checks, approvals, budgets and trust. Nothing passes it yet: no secret or vulnerability scan is composed, so it waits and then ends in one notice. A required rule, a policy plugin or a risky-change approval that this build cannot check blocks with a notice that names the setting. A hold written in the pull request description now blocks the gate.

Fixed: a required check written as `{ name, source }` was never matched to its producer, so it could never be satisfied.
