Fixed: a worker that stalled past `jobs.lease` no longer writes to the code host after another worker has taken its job. The claim is read again right before every write, the push of a fix included.
