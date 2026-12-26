# test/forge

Tests for the code-host layer.

## The conformance suite

[`conformance.ts`](conformance.ts) states the behavioural contract of `CodeHost` as tests: answers are complete or an error, guarded writes refuse a stale head, idempotent writes are harmless twice, optional members match the capability declaration, and forge failures arrive as the right `HostError`. The in-memory fake and every adapter run the same suite, so pipeline code tested against the fake behaves the same against a forge.

To run it for an adapter, add a `*.test.ts` file next to the adapter's tests:

```ts
import { describeCodeHostConformance } from "../conformance.js";

describeCodeHostConformance({
  name: "my forge",
  capabilities: MY_FORGE_CAPABILITIES,
  create: () => buildSubject(),
});
```

`create` is called once per test and returns a fresh `{ host, failNext? }`:

- `host` is the adapter over a stub transport that serves the world described by the exported `CONFORMANCE` constant (one repository, an open pull request with files, comments, review threads and checks, and a closed pull request), in the forge's own wire format.
- `failNext(failure)` makes the next forge request fail as the forge would (`rate_limited`, `transient`, `forbidden`) or makes the next list impossible to read to the end (`truncated`). Leave it out and those tests are skipped.
- Set `statefulWrites: false` when the stub only replays canned answers. The tests that read back after a write are skipped; the tests that a stale head is refused still run.

Tests for a capability the adapter does not declare skip themselves. [`fakeCodeHost.conformance.test.ts`](fakeCodeHost.conformance.test.ts) is a complete example.

## An accepted merge

[`acceptedMerge.test.ts`](acceptedMerge.test.ts) holds one rule for every adapter: once the code host accepted a merge, no error of what is read after it is the answer to that merge. Its table has one entry per kind of code host and does not compile without one.
