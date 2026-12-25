# pipeline/consent

**Responsibility:** decide whether a human has opted a pull request in, under the configured `ConsentPolicy` (`label`, `reviewer`, `command`, `branch`), and print the forge capability table.

**Allowed dependencies:** `src/forge` (types), `src/pipeline/types`, `src/util`.

| File                 | What it holds                                                                       |
| -------------------- | ----------------------------------------------------------------------------------- |
| `types.ts`           | Facts, decision, the `CommandConsentStore` interface, snapshot conversions          |
| `evaluate.ts`        | `evaluateConsent`: the pure decision for every mode                                 |
| `command.ts`         | `command` mode: reading a tag from a comment and deriving state from a comment list |
| `branchPattern.ts`   | The glob used by `branch` mode                                                      |
| `policy.ts`          | Default policy from `ForgeCapabilities`, startup validation, one-line description   |
| `capabilityTable.ts` | Capability rows with fallbacks and the plain-text table                             |
| `reader.ts`          | IO shells: `createConsentReader`, `withConsent`, `refreshCommandConsent`            |

**Rules:**

- Consent fails closed. An unreadable fact, a stale command entry, an unusable policy and an unknown mode all mean "no consent".
- The author allowlist is applied before any opt-in signal is examined.
- Under `label`, the label alone is never consent: the forge is asked who applied it (`EditHistory.labelAppliedBy`), and that account must be allowed to opt in now. No adapter implements that read yet, so `label` consent currently grants nothing outside tests.
- Nothing here caches. A decision is valid for the one side effect performed right after it.

The Postgres implementation of `CommandConsentStore` is not written yet; `test/fakes/commandConsentStore.ts` is the in-memory fake. See [docs/consent.md](../../../docs/consent.md).
