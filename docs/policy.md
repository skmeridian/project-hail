# Policy plugins

Project Hail (HAIL: Human AI Loop) ships with a fixed set of gate predicates that protect its invariants: consent, holds, a review bound to the head commit, clean secrets. Everything beyond that is policy, and policy differs between teams. Hail does not compile any team's rules in. A deployment supplies its own rules as **policy plugins**: small JavaScript modules of pure functions.

For common house rules (a title format, a linked issue, a changelog entry) there is no need to write a plugin: see the [optional rules](rules.md) a repository can switch on in configuration.

**Status: pre-alpha.** The plugin library in `src/policy` exists and is tested. It is **not yet wired in**: the configuration key is accepted, but nothing loads a plugin, and the merge gate refuses to merge while one is configured. The `hail policy list` command and the calls from the pipeline handlers are planned, and this page marks them as such. Do not read this page as a description of a running feature.

## What a plugin can and cannot do

A plugin can **add or tighten**:

| Part               | What it does                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `gatePredicates`   | Extra conditions for the merge gate. They run after every built-in predicate and can only block.  |
| `reviewRules`      | Lower the limit on review rounds for some pull requests. The smallest limit wins.                 |
| `riskyChangeRules` | Mark kinds of change that need a human approval of the head commit, or that raise a finding.      |
| `skipRules`        | Say that a model call is unnecessary. A skip records no verdict, so it cannot make the gate pass. |
| `noticeTemplates`  | Reword a notice's explanation and add actions for a blocker reason. Built-in actions always stay. |

A plugin **cannot**:

- remove, replace, reorder or relax a built-in predicate. The composed gate always starts with the built-in predicates, untouched; a gate missing an invariant predicate is refused at start-up;
- read or write anything. Rules receive data (a snapshot of the pull request and the list of changed files) and return data. The API has no code-host client, no secrets and no IO;
- change what other rules see. Each rule gets its own copy of its input;
- raise a limit, grant consent, lift a hold or approve anything.

Plugins are code the operator chose to install, and they run inside the Hail process. The restrictions above stop mistakes and keep the rules honest; they are not a sandbox against a hostile plugin. Install only plugins you trust, exactly as you would any dependency.

## Writing a plugin

A plugin is an ES module that exports `policy`: a function that receives the `PolicyApi` and returns a definition. It needs no imports, so the file can live anywhere.

```js
export const policy = (api) =>
  api.definePolicy({
    name: "docs-single-round",
    reviewRules: [
      {
        id: "one-round",
        description: "Changes that touch only documentation get one review round.",
        apply: ({ files }) =>
          api.allPathsMatch(files, ["docs/**", "**/*.md"]) ? { maxRounds: 1 } : null,
      },
    ],
  });
```

`name` is a lowercase name, unique among loaded plugins. Every rule id is prefixed with it (`docs-single-round/one-round`), which is how the rule appears in logs, notices and `hail policy list`.

### The API

| Member                         | Purpose                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `version`                      | `1`. Changes only for a breaking change to this API.                          |
| `definePolicy(definition)`     | Validates the definition and freezes it. Throws, naming every problem.        |
| `changedPaths(files)`          | Every path a change touches. A rename counts under both its old and new path. |
| `matchesAny(path, globs)`      | Glob match: `*` and `?` stay within a directory, `**` crosses directories.    |
| `allPathsMatch(files, globs)`  | True when at least one path changed and all of them match.                    |
| `anyPathMatches(files, globs)` | True when some changed path matches.                                          |
| `readValue(field)`             | The value of a readable snapshot field, or `undefined`.                       |

Paths are compared exactly as the code host reports them: `/`-separated and case-sensitive.

### Gate predicates

```js
{
  id: "no-friday-merges",
  description: "Nothing merges on a Friday.",
  inputs: ["pr"],              // snapshot fields that must be readable
  onUnreadable: "refuse",      // required: "refuse", "wait" or "pass"
  onFail: "wait",              // a stop kind, or { route: "<job kind>" }
  recheckAtMerge: true,        // optional
  order: 0,                    // optional; lower runs first among plugin predicates
  check: (snapshot) =>
    snapshot.takenAt.getUTCDay() === 5
      ? { reason: "merge-freeze", message: "Merges are paused on Fridays." }
      : "pass",
}
```

- `onUnreadable` has no default. A predicate must say what it means when an input cannot be read; a definition that leaves it out is rejected.
- `check` returns `"pass"` or `{ reason, message }`. Hail builds the blocker: the predicate id, the stop kind and the route come from the declaration, not from the return value.
- `message` is posted in a notice. Write a fixed sentence. Do not copy text from the pull request into it: titles, descriptions and comments are untrusted.
- Rules are synchronous. A returned promise is an invalid result.

### Text in every rule

Text fields (`description`, `message`, notice `why` and `actions`) are one line, at most 500 characters.

## When a plugin goes wrong

| What happens                                                   | Result                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plugin fails to import, has no `policy` export or is invalid | Start-up fails with every problem listed. No plugin is loaded: Hail does not run on part of its policy.                                                                                                                |
| Two plugins use the same name                                  | Start-up fails.                                                                                                                                                                                                        |
| A gate predicate throws or returns something unexpected        | A `refuse` blocker with reason `policy-error`. Never a pass.                                                                                                                                                           |
| A review, skip or risky-change rule throws                     | The fault is reported and becomes the same `policy-error` blocker. Meanwhile the safe direction is taken: the configured review limit stands, the model call is not skipped, the risky-change rule counts as matching. |
| The list of changed files cannot be read                       | Review limits stay as configured, nothing is skipped, every risky-change rule counts as matching.                                                                                                                      |

All faults share one reason code, so a broken plugin produces one notice per head commit, not one per rule. The notice names the rule ids and never includes the error text.

## Risky changes and human approval

A risky-change rule with `requires: "human-approval"` blocks the merge until a person who may approve merges approves the **current head commit**. [Whose approval counts](authorization.md#whose-approval-counts) says who that is. An approval by the author, by an account without that right, by a bot account, an approval of an older commit, and an approval the code host does not tie to a commit do not count. The condition is checked again immediately before the merge.

## Planned wiring

These parts are not built yet:

- Loading what `policy.plugins` names. The key is a list of paths (relative to the configuration file) or package names. Entries that start with `.` or are absolute paths are files; anything else is a package name.
- `hail policy list`, which prints each loaded plugin, its source and every rule with its failure behaviour (`formatPolicyList` produces the text).
- The pipeline calling `composeGate`, `reviewLimits`, `skipDecision`, `riskyChanges` and `applyNoticeTemplates`.

## Examples

Two invented examples are in [`examples/policy`](../examples/policy):

- `docs-single-round.mjs`: a pull request that only changes documentation gets at most one review round.
- `dependency-approval.mjs`: a change to a dependency manifest needs a human approval of the head commit.
