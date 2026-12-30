Added: a status report holds the newest runs of each issue and pull request with model, effort, time and use. Run `deploy/postgres/reader.sql` once more after the upgrade; `hail status` and `hail publish-status` need its new view.
Added: the status site has a page for each issue and pull request with what was run for it: job, model, effort, time, result, tokens and cost.
Added: the status site has a page that says how Hail itself is doing.
Added: the status report says which AI programs are paused and why, whether merging is stopped, and what has been due longest.
