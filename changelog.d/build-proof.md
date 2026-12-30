Added: a pull request that Hail built merges only when what its build left open is settled, by the required checks or by the approval of a person. The builder stays switched off.
Added: `checks.queue_only` names required checks that run only in the merge queue, and `hail config check --online` warns when one of them does not seem to run there.
Fixed: a worker without agents takes no job about an issue, and knows a pull request that Hail built.
Added: `hail config check` warns when `checks.queue_only` is set and a skipped check does not count as passed.
