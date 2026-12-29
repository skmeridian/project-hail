Added: a saved build becomes a pull request, with its holds, its label and its first job, also when the worker dies in between. The builder stays switched off until the steps after it exist.
Changed: `build.place_notice_after` says how long a finished build waits for a free place before the issue is told.
Fixed: on GitHub a pull request counts as coming from a fork by the id of the repository, not by its name.
Changed: when building is switched off while a pull request is being opened, Hail still ends that opening and says so on the issue.
