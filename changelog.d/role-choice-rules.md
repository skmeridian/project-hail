Fixed: A `when` rule that names `agents` and no `model` uses those agents' own models. **Behaviour change:** that rule also has no pin, so a pinned role runs the rule's agents. Effort stays. A failover the rule does not name stays. A rule that does not name `agents` keeps the role's model and pin unless it sets its own.

Added: Agents named only by a `when` rule rotate inside that rule's list. `distinct_from_*` judges the agent that ran. `hail config check` counts those agents for model families, for the same tool under two names, and for a round that would have only one agent.

Added: `agent_run.effort` stores the effort of a run next to its model. An older row has none, and shows nothing. `hail runs` and `hail decisions show` do not print the model, so they do not print the effort.

Added: The assignment log names the choice in plain words: `assignment.chosen` when the first agent runs, and `reason` on `assignment.failover`, `assignment.paused` and `assignment.halt`. A label in that text is the spelling from the configuration file.
