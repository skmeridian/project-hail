# Example reviewer definitions

Illustrations of how an external reviewer is described to Project Hail. See [docs/reviewers.md](../../docs/reviewers.md) for what each field means.

**These are sketches, not presets.** The account names and phrases are invented. Hail ships no definition for any product, and none of these files is loaded by default. Before you base a definition on one, **verify every account name, command and phrase against the product's current behaviour**: hosted reviewers change their wording without notice, and a pattern that no longer matches means the reviewer's answers are no longer recognised (Hail then stops with a notice; it never treats an unrecognised answer as an approval).

Hail is pre-alpha. Each file is one reviewer definition in the form `parseReviewerSpec` accepts, and a test parses and builds every file here, but the configuration loader that would read such a definition from `hail.config.yaml` is not built yet.

| File                      | Illustrates                                                           |
| ------------------------- | --------------------------------------------------------------------- |
| `hosted-comment-bot.yaml` | A hosted reviewer asked by a comment, which names the commit it read  |
| `auto-review-bot.yaml`    | A hosted reviewer that reviews every push unasked and names no commit |
| `human-approval.yaml`     | Approval by people through the code host's own reviews                |
| `required-check.yaml`     | A named check at the head commit acting as a reviewer                 |
