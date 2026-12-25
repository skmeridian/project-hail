Fixed: **Safety:** A pull request on hold that Hail cannot take out of the merge queue gets one notice after two minutes. Before, Hail tried every minute without telling anybody.
Fixed: A merge-queue entry that cannot be read gets one notice after half an hour, and Hail keeps looking. Before, either nobody was told or the job ran out of attempts and nobody looked any more.
Added: The metric `hail_merge_queue_not_left_total` and an example alert for entries that do not leave the merge queue after a stop or a hold.
Changed: A short fault of the code host or the database no longer empties the merge queue: holds, consent and the kill switch are read again for two minutes before "cannot be read" counts as a stop.
