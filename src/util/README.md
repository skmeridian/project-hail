# util

**Responsibility:** small, pure, dependency-free helpers shared by every module (for example thread keys).

**Allowed dependencies:** none inside this repository, and no third-party libraries. No IO.

A helper belongs here only if it has no knowledge of code hosts, agents or the database. `mentions.ts` and the site setting and refusal lists are shared closed contracts: configuration and web wire checks must use the same table, and `web` may import only `core` and `util`.

| File                 | What it provides                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `threadKey.ts`       | Thread keys (`<slug>#<n>`, `<slug>#<n>@<forgeId>`) and dedupe keys                          |
| `markers.ts`         | Hidden markers (`<!-- ns: kind k=v -->`): format, strict parse, defang                      |
| `tags.ts`            | The one prose scanner; command tags at a line start: detect, defang                         |
| `commitId.ts`        | What a commit id looks like, full or shortened, for SHA-1 and SHA-256                       |
| `mentions.ts`        | How each code host writes a mention of a person or a team, and which names fit              |
| `quote.ts`           | Wrapping untrusted text in a fenced block it cannot break out of                            |
| `redact.ts`          | Detecting and redacting secret-shaped text                                                  |
| `textEnd.ts`         | Where the last run of characters of one kind begins                                         |
| `storable.ts`        | Text without the characters Postgres refuses                                                |
| `ownValue.ts`        | Reading a table by a name from outside, without what every object inherits                  |
| `html.ts`            | A template that escapes every value it is given                                             |
| `duration.ts`        | Strict durations (`90s`, `5m`, `2h`)                                                        |
| `headPlaceholder.ts` | `{head}` and `{head_sha}` in a configured text                                              |
| `programPath.ts`     | Where a program is found: by name on `PATH` or by full path, never in the working directory |
| `lineAnchor.ts`      | `isLineAnchored`: whether an expression matches only lines that begin with set words        |
| `limitBounds.ts`     | Default and hard ceiling of every size limit and loop bound                                 |
| `testPaths.ts`       | Default globs for test files and for what decides which tests run                           |
| `reviewStages.ts`    | The one rule for "is a review required?" and "is this merge unreviewed?"                    |
| `readBack.ts`        | When a comment that two spaced reads did not find counts as never posted                    |
| `siteSettingList.ts` | The closed set of settings the website can change                                           |
| `siteRefusal.ts`     | Closed refusal reasons shared by the configuration judge and website wire                   |
| `sendCheck.ts`       | Carries a job's checks to each write: asked before it waits and again before it leaves      |
