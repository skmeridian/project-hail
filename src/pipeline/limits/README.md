# pipeline/limits

**Responsibility:** decide whether the loop may run one more round: size limits, the no-progress detector, the round and time bounds, and the governor that combines them. What each limit means to a user is in [docs/limits.md](../../../docs/limits.md).

**Allowed dependencies:** `src/core` (types), `src/pipeline` (types), `src/util`.

| File                                   | What it holds                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `measure.ts`, `size.ts`, `pathGlob.ts` | `measureChange` and `evaluateSizeLimits`                                                  |
| `progress.ts`                          | `detectNoProgress`                                                                        |
| `governor.ts`, `loopNotice.ts`         | `decideLoop`: continue, stop or park, with one notice                                     |
| `verdict.ts`                           | The governor's answer in the handler kit's terms, and its notice kinds                    |
| `loopFacts.ts`                         | Round counts and review history from stored rows (pure)                                   |
| `storeGovernor.ts`                     | `storeGovernor`: reads the stores, decides, records spent extensions. The only IO in here |

## The one round counter

`storeGovernor` is the only place where rounds are counted for a limit. A handler asks `{ threadKey, headSha, step }` and passes no count. It reads:

| Fact                      | Rows                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Review rounds             | Verdict log, source `internal`, one round per record                                                                                            |
| External review rounds    | Verdict log, every other source except `decline`; a head counts as many rounds as its busiest reviewer answered                                 |
| Fix rounds                | Step budget, step `fix-run` (`FIX_ROUND_STEP`), one row per head, spent by the fix handler when a round is finished                             |
| Findings per round        | The `findings[].fingerprint` of the same verdict records; blocking severities only                                                              |
| Start of the loop         | The opt-in in force                                                                                                                             |
| Extensions, and their use | Limit grants                                                                                                                                    |
| Claimed fixes             | The `fixClaims` reader. No store holds the fixer's claims yet; without them the "same finding came back" rule cannot fire, the others can       |
| Size of the change        | The `measure` reader. Null means not measured: the size limits are then not judged, and the governor says so with the warning `size.unmeasured` |

A verdict carried over from an earlier head is not a round. `thread.cycle` is not read: it is a display and compare-and-set value, never a limit.

A round that ended without a recorded result is not counted here. The retry brake of the step bounds those, and an external reviewer that never answers is bounded by its wait and by `max_elapsed`.
