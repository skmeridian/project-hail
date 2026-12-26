Fixed: An `off` that also took consent away, read just before a fix is pushed, ends the job by that `off`. The stop is recorded. It is not reported only as a missing label. **Behaviour change:** the outcome still says consent is absent, and it names `opted-out`. A stop with reason `off by command` stands.

Fixed: In shadow mode, when what an agent made of a conflict with the base branch could not be stored, the outcome says so and why (it is too large, or it could not be stored). `hail decisions show` says the same, in the text and in `--json` as `unkeptConflict`. **Behaviour change:** that outcome summary is longer, and the JSON gains `unkeptConflict`.

Fixed: A review whose pull request was merged or closed while the review ran is discarded as closed (`pr-closed`). The summary is `the pull request is merged` or `the pull request is closed`. A head that really moved is unchanged. **Behaviour change:** that review is no longer recorded as `head-moved`.
