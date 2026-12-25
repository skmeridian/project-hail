# Example reviewer definitions

Illustrations of how an external reviewer is described to Project Hail. See [docs/reviewers.md](../../docs/reviewers.md) for what each field means.

**These are sketches, not presets.** The account names and phrases are invented. Hail ships no definition for any product, and none of these files is loaded by default. Before you base a definition on one, **verify every account name, command and phrase against the product's current behaviour**: hosted reviewers change their wording without notice, and a pattern that no longer matches means the reviewer's answers are no longer recognised (Hail then stops with a notice; it never treats an unrecognised answer as an approval).

Hail is pre-alpha and the configuration loader is not built yet, so these files show the intended shape and cannot be used as they are.

| File                      | Illustrates                                                           |
| ------------------------- | --------------------------------------------------------------------- |
| `hosted-comment-bot.yaml` | A hosted reviewer asked by a comment, which names the commit it read  |
| `auto-review-bot.yaml`    | A hosted reviewer that reviews every push unasked and names no commit |
