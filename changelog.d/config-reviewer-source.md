Added: `reviewers.<id>.summon_marker: none` posts the request for an external review with nothing added to it, for a service that reads any text after its command as an instruction.
Changed: A reviewer of type `status-check` now needs `source`, the stable id of the app or account that reports the check. A configuration without it is refused, because anyone who can report a check can choose its name.
Changed: A `summon_comment` that only mentions an account and names no command is refused, because some hosted services take a bare mention as a request to change code.
