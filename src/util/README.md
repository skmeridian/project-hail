# util

**Responsibility:** small, pure, dependency-free helpers shared by every module (for example thread keys).

**Allowed dependencies:** none inside this repository, and no third-party libraries. No IO.

A helper belongs here only if it has no knowledge of code hosts, agents, the database or configuration. The one exception is `mentions.ts`: the configuration check and the notices must judge a name by the same table, and `config` may not import `forge`.

| File                 | What it provides                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `threadKey.ts`       | Thread keys (`<slug>#<n>`, `<slug>#<n>@<forgeId>`) and dedupe keys                                  |
| `markers.ts`         | Hidden markers (`<!-- ns: kind k=v -->`): format, strict parse, defang                              |
| `tags.ts`            | The one prose scanner; command tags at a line start: detect, defang                                 |
| `mentions.ts`        | How each code host writes a mention of a person or a team, and which names fit                      |
| `quote.ts`           | Wrapping untrusted text in a fenced block it cannot break out of                                    |
| `redact.ts`          | Detecting and redacting secret-shaped text                                                          |
| `duration.ts`        | Strict durations (`90s`, `5m`, `2h`)                                                                |
| `headPlaceholder.ts` | `{head}` and `{head_sha}` in a configured text                                                      |
| `lineAnchor.ts`      | `isLineAnchored`: whether a regular expression can match only a line that begins with certain words |
| `limitBounds.ts`     | Default and hard ceiling of every size limit and loop bound                                         |
| `testPaths.ts`       | Default globs for test files and for what decides which tests run                                   |
| `reviewStages.ts`    | The one rule for "is a review required?" and "is this merge unreviewed?"                            |
| `sendCheck.ts`       | Carries the check of a job's lease to the write guard, which asks it before every write             |
