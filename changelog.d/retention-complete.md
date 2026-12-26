Added: the setting `retention.preserved_work` (default 30 days) for the patches of interrupted agent runs.

Fixed: retention now also covers usage (`retention.usage` had no effect), preserved patches, accepted commands, the audit rows of commands and of pauses, and the generations of supervised workers. These tables grew for ever.

Changed: a `retention.usage` that is shorter than the window of a configured budget is refused, because that budget would forget what was used.

Fixed: the record of an act whose outcome is not known is no longer deleted by age, because Hail could do the act a second time. `hail gc` counts those past `retention.effects`.
