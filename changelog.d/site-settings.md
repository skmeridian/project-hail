Added: `website.changes` says which settings people may change on the website, and how far. Hail reads such changes on top of the file; the website cannot make them yet.
Added: `hail config check --stored` shows the settings changed on the website, and `hail config reset-website` takes them all away.
Added: a running worker and `hail serve` notice settings changed on the website and end cleanly, so that their service starts them again with these.
