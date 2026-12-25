Fixed: **Safety:** a hold placed while a pull request sits in the merge queue now takes it out of the queue at once. Before, Hail kept following the entry and the queue merged it.

Changed: the description is read once more directly before a merge or an enqueue, so a hold written in the last moment counts.
