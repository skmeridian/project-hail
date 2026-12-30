# Optional rules

Project Hail (HAIL: Human AI Loop) ships a catalogue of **optional rules**: common, mechanical conditions on a pull request that a repository can switch on one by one. A rule is computed by the host from facts it has already read. No model is called, and there is no code to write.

**Status: pre-alpha.** `hail worker` checks these rules in the merge gate, tested against invented pull requests only. Two things are missing. **`commit-signoff` is checked on GitHub only:** on another code host every merge is refused by its name while it is `required`, and `hail config check` warns. **Nothing can waive a rule yet.**

## Four kinds of rule

Hail decides by rule wherever a rule can decide. The rules come in four kinds, and it matters which kind you are looking at:

| Kind                | Can a repository switch it off?                    | Where it is set                                           |
| ------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| **Hard invariants** | No. Never.                                         | Built in. Configuration can only make them stricter.      |
| **Optional rules**  | Yes. Each one is off until you switch it on.       | The `rules` section, described on this page.              |
| **Limits**          | You choose the values; the loop is always bounded. | Their own settings (rounds, sizes, budgets), not `rules`. |
| **Policy plugins**  | They exist only if you install them.               | Code you supply; see [policy.md](policy.md).              |

- The **hard invariants** are what makes Hail safe to leave running: a human opted this pull request in and can stop it, a verdict comes only from a posted result and applies only to the commit it names, a merge hold holds, review threads that [count](merging.md#whose-comment-thread-blocks) are resolved, the secret scan is clean. They are the built-in gate predicates listed under [`gate`](configuration.md#gate). Nothing on this page, and no plugin, can remove or relax one, and no rule is asked before consent and holds are.
- The **optional rules** are house rules: a title format, a linked issue, a changelog entry. They are useful and often wanted, but a repository without them is still safe.
- The **limits** bound the loop itself: how many review and fix rounds, how large a change, how many tokens. What exists today is under [`review`](configuration.md#review), [`fix`](configuration.md#fix) and [`budgets`](configuration.md#budgets); see [budgets.md](budgets.md). Size limits on a pull request are planned as limits of this kind, with their own settings, and are deliberately not in this catalogue.
- **Policy plugins** are the escape hatch for anything the catalogue cannot express: your own pure functions, loaded at start.

## Switching a rule on

Rules are set per repository, under `defaults` for every repository or under `repos.<slug>` for one:

```yaml
defaults:
  rules:
    conventional-title: required
    description-not-empty: advisory
    tests-changed-with-source:
      mode: required
      source: ["src/**", "lib/**"]
    forbidden-paths:
      mode: required
      paths: ["infra/**", "**/*.pem"]

repos:
  octo-org/widgets:
    rules:
      conventional-title: { mode: advisory }
```

A rule is written as its mode, or as a mapping with `mode` and the rule's parameters. The section is strict: a rule id that is not in the catalogue, or a parameter the rule does not have, stops loading. So does switching on, in the short form, a rule that has a required parameter.

A repository's entry is layered over `defaults` key by key. To change only the mode of a rule that `defaults` configures with parameters, write `{ mode: … }`: the short form replaces the whole entry. A rule with a required parameter must repeat that parameter in a repository's entry.

## Modes

| Mode       | What happens                                                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`      | The rule is not evaluated. This is the default for every rule.                                                                                                                                                      |
| `advisory` | The rule is evaluated and its findings are reported in one notice per commit. It never blocks a merge, and when something it needs cannot be read it says nothing.                                                  |
| `required` | The rule is a condition of the merge gate for the current commit, checked again immediately before the merge. A pull request that does not meet it stops with one notice saying what, why and what a person can do. |

A required rule **fails closed**. If Hail cannot read what the rule needs (the labels, the approvals, the changed files, the commits), or what it read belongs to an earlier commit, the rule does not pass: the gate waits and tries again, and when the wait has lasted longer than its limit it stops with one notice. "Could not read" is never treated as "nothing to object to".

## The catalogue

| Rule                              | What it checks                             | Default | Fixable | Who can waive |
| --------------------------------- | ------------------------------------------ | ------- | ------- | ------------- |
| `conventional-title`              | The title follows Conventional Commits     | `off`   | no      | maintainer    |
| `description-not-empty`           | The description is not empty               | `off`   | no      | maintainer    |
| `linked-issue`                    | The description links an issue             | `off`   | no      | maintainer    |
| `required-labels`                 | Required labels are present                | `off`   | no      | maintainer    |
| `branch-naming`                   | The branch name matches a pattern          | `off`   | no      | maintainer    |
| `human-approvals`                 | Humans approved the current commit         | `off`   | no      | operator      |
| `tests-changed-with-source`       | Source changes come with test changes      | `off`   | yes     | maintainer    |
| `changelog-fragment-required`     | A changelog entry is included              | `off`   | yes     | maintainer    |
| `forbidden-paths`                 | No forbidden path is touched               | `off`   | no      | operator      |
| `dependency-added-needs-approval` | Dependency changes are approved by a human | `off`   | no      | maintainer    |
| `visual-approval`                 | Visual changes are approved by a human     | `off`   | no      | maintainer    |
| `lockfile-only-change`            | A lockfile does not change alone           | `off`   | no      | maintainer    |
| `no-new-skip-markers`             | No new skip or TODO markers                | `off`   | yes     | maintainer    |
| `commit-signoff`                  | Every commit is signed off                 | `off`   | no      | maintainer    |

**Fixable** says whether the fixer may be asked to address a finding by changing files. A rule about the title, the description, labels, the branch, approvals or commit history is never fixable: agents do not touch those.

## Parameters

### `conventional-title`

- `types` (default `["feat","fix","docs","style","refactor","perf","test","build","ci","chore","revert"]`): Accepted types.
- `require_scope` (default `false`): `true`: a `(scope)` is mandatory.
- `scopes` (default `[]`): Accepted scopes. Empty: any scope.

### `description-not-empty`

- `min_length` (default `1`): Fewest characters, not counting HTML comments and surrounding whitespace.

### `linked-issue`

- `require_keyword` (default `false`): `true`: a closing keyword (`Closes #123`, `Fixes …`, `Resolves …`) is needed; a bare `#123` is not enough.

### `required-labels`

- `labels` (required): The labels.
- `match` (default `"all"`): `all`: every label must be present. `any`: one is enough.

### `branch-naming`

- `patterns` (required): Globs; the head branch must match one. `*` does not cross `/`.

### `human-approvals`

- `count` (default `1`): Approvals needed. Only accounts that may `approve-merge` count, never the author or a bot, and only for the current commit.

### `tests-changed-with-source`

- `source` (default `["src/**"]`): Globs of source files.
- `tests` (default `["test/**","tests/**","**/*.test.*","**/*.spec.*"]`): Globs of test files. A file matching both counts as a test.

### `changelog-fragment-required`

- `paths` (default `["changelog.d/*.md","CHANGELOG.md"]`): Globs of changelog files or fragments; one added or modified match is enough.
- `exempt` (default `[]`): A pull request that changes only files matching these needs no entry.

### `forbidden-paths`

- `paths` (required): Globs no pull request may touch; a rename counts at both paths.

### `dependency-added-needs-approval`

- `manifests` (default `["**/package.json","**/Cargo.toml","**/pyproject.toml","**/requirements*.txt","**/go.mod","**/Gemfile","**/composer.json","**/pom.xml","**/build.gradle*","**/*.csproj"]`): Globs of dependency manifests.
- `approvals` (default `1`): Approvals of the current commit needed when a manifest changed. Who counts is the same as for `human-approvals`.

### `visual-approval`

- `paths` (required): Globs of the files whose change a person has to look at. A rename counts at both names.
- `approvals` (default `1`): Approvals of the current commit needed when such a file changed. Who counts is the same as for `human-approvals`.
- `check` (default `none`): Exact name of the repository's check that makes the pictures or the clip. Nobody is asked before it succeeded.

What only an eye can judge: pictures, clips, a design. Hail looks at nothing itself. With `check`, it waits until the repository's own check has made the pictures for this commit, and then asks for the approval; the message names that check, and the files. A check that failed or was left out holds the pull request, because there is nothing to look at. An approval of the same commit that somebody gave before the check had finished counts too, so approve only after you have looked at the result. An approval counts for one commit only: after any new commit somebody approves again, also when it did not touch such a file.

### `lockfile-only-change`

- `lockfiles` (default `["**/package-lock.json","**/npm-shrinkwrap.json","**/pnpm-lock.yaml","**/yarn.lock","**/Cargo.lock","**/poetry.lock","**/uv.lock","**/go.sum","**/Gemfile.lock","**/composer.lock","**/packages.lock.json"]`): Globs of lockfiles.
- `manifests` (default `["**/package.json","**/Cargo.toml","**/pyproject.toml","**/requirements*.txt","**/go.mod","**/Gemfile","**/composer.json","**/pom.xml","**/build.gradle*","**/*.csproj"]`): Globs of dependency manifests.

### `no-new-skip-markers`

- `patterns` (default `["\\.(?:skip|only)\\(","\\b(?:TODO|FIXME)\\b"]`): Regular expressions looked for in added lines (case-sensitive, at most 200 characters, no backreferences or nested quantifiers).
- `paths` (default `["**"]`): Globs of the files inspected.

### `commit-signoff`

- `ignore_merges` (default `true`): `true`: merge commits need no sign-off.

## Notes on single rules

- **`human-approvals`** and **`dependency-added-needs-approval`** count a person's latest review only, and only when it approves exactly the current head commit. The account must be allowed to `approve-merge`; [Whose approval counts](authorization.md#whose-approval-counts) says how that is decided. A bot, the author and an approval the code host ties to no commit count for nothing. `human-approvals` asks the same question as [`approval.human_approvals`](configuration.md#approval); use one of the two. If both are set, the higher count holds.
- **These two wait instead of stopping.** Only a person can meet them, so Hail waits for up to 14 days. An approval, a new commit or a command wakes it, and one notice follows when the wait ends. Meanwhile `hail decisions` shows how many approvals are missing and who can give them. Every other rule is looked at first, so the wait hides nothing the author can put right.
- **Hail says once in the pull request that it waits for them.** The code host does not show an approval that only Hail asks for. When nothing else is missing and every scan has its result, one comment says what is needed, why, up to three of the files behind it, and who can give it. It comes once per pull request and rule: a new commit does not repeat it, another rule does. So does a change of the base branch that [voids an approval](merging.md) already given. The approval itself counts for the current commit only, so look at these points again after a new commit.
- **`dependency-added-needs-approval`** looks at which files changed, not at what was added inside them: any change to a dependency manifest needs the approvals.
- **`lockfile-only-change`** and `dependency-added-needs-approval` overlap with the detectors of [`security.risky_changes`](configuration.md#security). The security gate's rules are the ones to use when a risky change should raise a review finding; these are plain gate conditions.
- **`no-new-skip-markers`** reads the added lines of the diff. A file whose diff the code host does not include (a binary file, a very large change) is not inspected. Patterns are taken from configuration on the base branch, never from the pull request; a pattern with a backreference or a quantified group that contains a quantifier is refused when the configuration loads, lines are cut to 1,000 characters, and at most 20,000 added lines are inspected.
- **`commit-signoff`** checks each commit message for a `Signed-off-by:` line with the address of the commit's author or committer. Upper and lower case are the same, and a line with any other address does not count. A commit that states no address cannot meet the rule. Hail never rewrites history. For a commit that is already there, its author can rewrite the branch (`git rebase --signoff`) and push it again.
  - **What it proves.** The person named as the author or the committer of the commit is the one the line names. Whoever makes a commit can write any name and address into it, and into the line, so it does not prove who that was. It does not verify cryptographic signatures either.
  - **The addresses are only compared.** Hail does not store, log or post them. A notice names the commits.
  - **Hail's own fix commits need no sign-off here, and Hail never makes one.** A sign-off is a person's statement. Whoever merges the pull request answers for these commits. Hail knows them by its record of its own pushes, never by the author name in a commit, which is free text.
  - **A sign-off check in your CI (often called DCO) does not know this.** It stays red on Hail's commits until you exempt the bot's account there.
  - The rule needs the complete list of commits. GitHub names at most 250, so a pull request with 250 or more cannot be judged and does not merge.
- **`linked-issue`** and **`description-not-empty`** ignore HTML comments, so a template's hidden hint is not a description.
- Globs use `*` (within one path segment), `**` (across segments) and `?`, and are case-sensitive. A rename counts at both its old and its new path.

## Waiving a rule

A person can waive one rule for one pull request. A waiver names the rule, the pull request and the head commit it was granted for, records the account id of whoever granted it, and expires. A new commit voids it.

- Waiving is the authorization action `waive`. It needs a maintainer by default and cannot be opened to a lower role; see [authorization.md](authorization.md).
- Each rule also names who can waive it (the last column above). A rule marked `operator` needs an operator even though the action itself is open to maintainers.
- The command word is [`commands.waive`](configuration.md#commands) (default `bot:waive`), followed by the rule id.
- If the waivers cannot be read, no rule counts as waived.

The shape of a waiver and the check that applies it exist. The command that grants one, its audit record and its storage are not built yet.

## Not in the catalogue yet

- **A size limit on binary files.** The code-host contract does not report file sizes, so the rule would have nothing to judge.
- **Merge windows** and **size limits.** These are limits, not house rules; see above.
- **Risky paths that need approval.** Use [`security.risky_changes`](configuration.md#security).
- **Verified commit signatures.** `commit-signoff` covers the sign-off line only.
