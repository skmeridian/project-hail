Added: a small program for Cloudflare that takes the status report and shows each person who signs in with GitHub only the repositories listed for that account (`deploy/cloudflare`). It has never been uploaded.
Fixed: a reader of the status report who was given a repository by name also saw one of the same name on another code host.
Changed: `website.push.every` takes whole seconds only, and all parts of a report are read at one moment.
