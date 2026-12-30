Added: `website.changes` says which settings people may change on the website, and how far. Hail reads such changes on top of the file; the website cannot make them yet.
Added: `hail config check --stored` shows the settings changed on the website, and `hail config reset-website` takes them all away.
Added: a running worker and `hail serve` notice settings changed on the website and end cleanly, so that their service starts them again with these.
Added: a signed form for changes made on the website, `website.changes.public_keys` to check it, and a table where they wait. Nothing applies them yet.
Added: Hail follows changes made on the website every minute, after it checked the person, their rights on the code host, and the value. Off unless `website.changes.enabled` is true; the website does not send any yet.
Added: a person who may change settings can move issues and pull requests in the line: next, a position, not now, or back to the automatic place. The website does not send it yet.
