# pipeline/consent

**Responsibility:** decide whether a human has opted a pull request in, under the configured `ConsentPolicy` (`label`, `reviewer`, `command`, `branch`), and print the forge capability table.

**Allowed dependencies:** `src/forge` (types), `src/pipeline/types`, `src/util`.

| File                 | What it holds                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `types.ts`           | Facts, decision, the `CommandConsentStore` interface, snapshot conversions               |
| `evaluate.ts`        | `evaluateConsent`: the pure decision for every mode                                      |
| `command.ts`         | `command` mode: reading a tag from a comment and deriving state from a comment list      |
| `stops.ts`           | A stop by `off`: its id among the recorded holds, and whether a newer opt-in outlives it |
| `branchPattern.ts`   | The glob used by `branch` mode                                                           |
| `policy.ts`          | Default policy from `ForgeCapabilities`, startup validation, one-line description        |
| `capabilityTable.ts` | Capability rows with fallbacks and the plain-text table                                  |
| `reader.ts`          | IO shells: `createConsentReader`, `withConsent`, `refreshCommandConsent`                 |

**Rules:**

- Consent fails closed. An unreadable fact, a stale command entry, an unusable policy and an unknown mode all mean "no consent".
- The author allowlist is applied before any opt-in signal is examined. A bot listed in `trust.bot_authors` is the exception: Hail may work on that pull request only after a trusted person opts it in, and the account itself is not a trusted author.
- Every identity is decided on the code host's stable account id (`ConsentContext.isTrustedAuthor` takes an identified actor, the bot is `selfAccountIds`). No login is compared anywhere; an account without an id is trusted by nobody, and a missing bot account id means no consent wherever the bot has to be recognised.
- Under `label`, the label alone is never consent: the forge is asked who applied it (`EditHistory.labelAppliedBy`), and that account must be allowed to opt in now. The GitHub adapter implements that read. Where an adapter does not, `label` consent grants nothing.
- A stop by `off` ends consent in every mode, until an opt-in that is known to be newer. Stops that cannot be read mean "no consent".
- Nothing here caches. A decision is valid for the one side effect performed right after it.

The Postgres implementation of `CommandConsentStore` is not written yet; `test/fakes/commandConsentStore.ts` is the in-memory fake. See [docs/consent.md](../../../docs/consent.md).
