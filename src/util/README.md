# util

**Responsibility:** small, pure, dependency-free helpers shared by every module (for example thread keys).

**Allowed dependencies:** none inside this repository, and no third-party libraries. No IO.

A helper belongs here only if it has no knowledge of code hosts, agents, the database or configuration.

| File              | What it provides                                                         |
| ----------------- | ------------------------------------------------------------------------ |
| `threadKey.ts`    | Thread keys (`<slug>#<n>`, `<slug>#<n>@<forgeId>`) and dedupe keys       |
| `markers.ts`      | Hidden markers (`<!-- ns: kind k=v -->`): format, strict parse, defang   |
| `tags.ts`         | The one prose scanner; command tags at a line start: detect, defang      |
| `quote.ts`        | Wrapping untrusted text in a fenced block it cannot break out of         |
| `redact.ts`       | Detecting and redacting secret-shaped text                               |
| `duration.ts`     | Strict durations (`90s`, `5m`, `2h`)                                     |
| `limitBounds.ts`  | Default and hard ceiling of every size limit and loop bound              |
| `testPaths.ts`    | Default globs for test files and for what decides which tests run        |
| `reviewStages.ts` | The one rule for "is a review required?" and "is this merge unreviewed?" |
