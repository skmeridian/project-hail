Added: Two more roles, `plan` (read-only, like `review`) and `build` (writes only inside its workspace, like `fix`). Omitted, `plan` uses the `review` assignment and `build` uses the `fix` assignment. Nothing runs either role yet. A role's rights stay fixed.

A role's `failover` entry may be an agent id, as before, or `{ agent, model, effort }`. A plain id still drops the role's model and keeps its effort. An object uses the model and effort written on it.

A role may list `when` rules. The first rule whose label is on the pull request, and was set by someone who may command that role, replaces the fields it sets. When who set a matching label cannot be read, the role's own list is used.

`chooseRole` is the one choice for review, fix and resolve: agent, model, effort and a reason. `hail config check` prints each role, its rules and its backups, and warns when a known agent cannot do the role.

`agent_run` already stores the runner and the model. It has no effort column, so the effort is not stored on the row. The run log header still records it.
