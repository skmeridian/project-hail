Added: a pull request that Hail built merges only when what its build left open is settled, by the required checks or by the approval of a person. The builder stays switched off.
Added: `checks.queue_only` names required checks that run only in the merge queue, and `hail config check --online` warns when one of them does not seem to run there.
