# External reviewers

An external reviewer gives a second opinion on a pull request, from outside Hail's own agent run. This page is the setup guide. The [reference](#reference-how-it-works-inside) for people who work on Hail is in the second half.

**What works today: the worker reads the reviewers you configure, in shadow mode only.** `hail worker` builds them from the file and runs the external step, but it refuses a live repository, so it logs the request it would post and asks nobody. Everything is tested against invented data only; no real review service was ever asked. [status.md](status.md) has the evidence.

| Part                                                    | Today                                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| The settings on this page                               | Load, and `hail config check` checks them                                                                      |
| Asking a reviewer, reading the answer, blocking a merge | Connected to the worker; shadow mode only                                                                      |
| An agent that Hail runs itself as the external reviewer | Connected to the worker; shadow mode only. Tested with a scripted agent, never with a real model               |
| Taking turns between reviewers                          | Connected to the worker; shadow mode only                                                                      |
| Agents taking turns inside one reviewer                 | Connected to the worker; shadow mode only                                                                      |
| Requiring a different agent than the fixer's            | Connected, for a reviewer that is an agent; shadow mode only. Vendors are only compared by `hail config check` |

## Is it worth having?

Hail's internal review is done by an agent that Hail runs. An external review comes after it has passed, from someone or something else.

**Worth having** when Hail merges by itself, when a mistake is expensive, or when all your agents use the same model. A reviewer that shares the fixer's model tends to miss the same things.

**Not worth having** when a person reads and merges every pull request anyway, or for small, low-risk projects. It adds waiting time and usually costs extra.

## What can be an external reviewer

| Reviewer                                               | `type`                              | State                                           |
| ------------------------------------------------------ | ----------------------------------- | ----------------------------------------------- |
| A person, or several                                   | `native-review`                     | Settings load                                   |
| A required check, such as a scanner in CI              | `status-check`                      | Settings load                                   |
| A hosted review service                                | `status-check` or `comment-pattern` | Settings load; see the next table               |
| A team                                                 | none yet                            | Planned. Until then, list its members' accounts |
| Any agent command line that Hail runs, Grok's included | `agent`                             | Settings load                                   |

### Hosted review services

Hail ships no ready-made definition for any product: you describe the reviewer in your configuration. This table says what each maker documents. All pages were read on 2026-12-25. Nothing here was tried against the real service.

| Service                        | Hosted review exists                               | How it is asked                                           | Can Hail read a pass from what is documented?                                                  |
| ------------------------------ | -------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Codex (OpenAI)                 | Yes ([page][codex])                                | Comment `@codex review`, or automatically                 | **No.** The page does not say what a review without findings looks like                        |
| Claude Code Review (Anthropic) | Yes, on Team and Enterprise plans ([page][claude]) | Comment `@claude review`, or automatically                | **No.** A review "doesn't approve or block", and its check is neutral with or without findings |
| Bugbot, in Grok Build          | Yes ([page][bugbot])                               | Comment `bugbot run` or `cursor review`, or automatically | **Yes.** Its check is `success` only when there are no issues and no open Bugbot comments      |
| Copilot code review (GitHub)   | Yes ([page][copilot])                              | Request it under Reviewers, or automatically              | **Only if you turn on its approvals.** By default it leaves a comment, not an approval         |

Where the answer is no, use the service as `advisory` and leave `approve_pattern` out. Do not guess a phrase: a wrong guess could read a refusal as a pass. `hail config check` warns when a `required` review has too few reviewers that can approve. It judges only your settings, so it cannot tell that a service such as Copilot never approves.

**Grok.** The hosted reviewer in Grok's own documentation is Bugbot. On GitHub its check and its app still carry the name Cursor. The page does not say which model does the review. The Grok command line is a different thing: it reviews only where you run it.

<details>
<summary>What the documentation says, fact by fact</summary>

"Documented" means the maker's page says it. "Unknown" means the pages we read do not. Nothing is marked "observed", because no review was requested.

| Fact                      | Codex                                                                                      | Claude Code Review                                                                                        | Bugbot                                                                                                   | Copilot                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Asked by a comment        | Documented: "Use the exact trigger `@codex review`". Text after it narrows the review      | Documented: `@claude review` at the start of a new top-level comment                                      | Documented: `cursor review` or `bugbot run`                                                              | Unknown                                                                        |
| A request posted by a bot | Unknown                                                                                    | Documented: "comments from bots don't start reviews"; the author needs write access                       | Documented: ignored "when a bot account or GitHub App posts them"                                        | Unknown                                                                        |
| Which account answers     | Named only in a picture on the page: a bot account. Its id: unknown                        | Unknown                                                                                                   | Unknown. The app is "still listed as **Cursor**"                                                         | Unknown                                                                        |
| Findings                  | Documented: a GitHub review; only P0 and P1 issues                                         | Documented: inline comments, and a check named `Claude Code Review`                                       | Documented: comments, and a check named `Cursor Bugbot` that is `neutral` (or `failure` if you set that) | Documented: a "Comment" review with comments                                   |
| No findings               | Unknown                                                                                    | Documented: the check's title is `Code review found no issues`; its conclusion is still neutral           | Documented: check conclusion `success`                                                                   | Documented: an approving review is possible, only when approvals are turned on |
| No review happened        | Unknown                                                                                    | Documented: check titles such as `Code review failed`, `Code review timed out` and `Code review declined` | Documented: `neutral` when cancelled or on an internal error; a comment when the change is too large     | Unknown                                                                        |
| Usage limit reached       | Unknown                                                                                    | Documented: a comment that begins "⚠️ Code review skipped"                                                | Unknown                                                                                                  | Unknown                                                                        |
| Names the commit          | Unknown                                                                                    | Documented for the check, which belongs to a commit                                                       | A check belongs to a commit; the page does not say more                                                  | Unknown                                                                        |
| What it costs             | Documented: reviews through GitHub count as "Code Review usage", apart from general limits | Documented: usage credits, "separately from your plan's included usage"                                   | Documented: usage-based; included usage first, then credit                                               | Documented: AI credits                                                         |

Sources: Codex [reviews][codex] and [pricing][codex-pricing]; Claude [overview][claude], [requests and results][claude-pr], [troubleshooting][claude-trouble] and [costs][claude-costs]; [Bugbot][bugbot] and its [GitHub app][grok-github]; [Copilot][copilot]. For any review left through GitHub's review feature, GitHub itself records the commit (`commit_id`, [REST reference][gh-reviews]).

</details>

[codex]: https://developers.openai.com/codex/third-party/github
[codex-pricing]: https://developers.openai.com/codex/pricing
[claude]: https://code.claude.com/docs/en/code-review
[claude-pr]: https://code.claude.com/docs/en/code-review-pull-requests
[claude-trouble]: https://code.claude.com/docs/en/code-review-troubleshooting
[claude-costs]: https://code.claude.com/docs/en/code-review-costs
[claude-action]: https://code.claude.com/docs/en/github-actions
[bugbot]: https://docs.grok.com/build/agents-window/bugbot
[grok-github]: https://docs.grok.com/build/agents-window/integrations/github
[copilot]: https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review
[gh-reviews]: https://docs.github.com/en/rest/pulls/reviews

## Quick setup

**All five steps work, in shadow mode only:** Hail says what it would merge, and merges nothing.

This gives you one reviewer: a person. It is the shortest path because an approval by a person needs no wording to recognise, no extra token and no paid service.

1. **Copy** [`examples/external-review-quick.yaml`](../examples/external-review-quick.yaml) to `hail.config.yaml`.
2. **Find the reviewer's account id** and put it under `reviewers.second-opinion.accounts`. On GitHub: `gh api users/LOGIN --jq .id`.
3. **Replace the other placeholders:** the repository, your maintainers, the bot's account id and the two agents.
4. **Check the file:** `pnpm cli config check --strict hail.config.yaml`. It names one choice that is yours, `workspace.accept_detection_only`; the comment in the file explains it. After that it should end without problems or warnings.
5. **See it work.** Open a pull request, opt it in, and ask that person for a review yourself, because Hail does not request one. Until they approve the newest commit, Hail does not call the pull request ready to merge. The log event `external.verdict` says what Hail read.

The part of the file that matters:

```yaml
reviewers:
  second-opinion:
    type: native-review
    accounts:
      - { id: "1002", login: bob }

defaults:
  review:
    external: required
  external_review:
    reviewers: [second-opinion]
```

**To use a hosted service instead,** install it by its maker's guide first, let it review every push, and replace the reviewer. For a service whose check succeeds only when it found nothing:

```yaml
reviewers:
  second-opinion:
    type: status-check
    check: "Cursor Bugbot" # the exact name of the check
    source: "app:4242" # an invented id: put the id of the app that reports the check here
    auto_reviews_on_push: true
    silence: 45m
```

Only `success` counts as a pass. Never use this form for a service whose check looks the same with and without findings, such as Claude Code Review.

`source` is required: anyone who can report a check can give it any name, so Hail also looks at which app reported it. Let the service review one pull request, then read the id:

```
gh api repos/OWNER/REPO/commits/SHA/check-runs --jq '.check_runs[] | {name, source: "app:\(.app.id)"}'
```

## Full setup

**Works today:** every setting below loads and is checked. The worker acts on them in shadow mode only: it reads reviewers and posts nothing.

The complete file is [`examples/external-review-full.yaml`](../examples/external-review-full.yaml): a hosted service that is asked by comment, one that reports a check, and a person, where two of the three must approve.

### 1. Find the account id

Hail trusts a reviewer by account id, never by name, because a name can be changed and taken by someone else. For a person, use the command above. For a hosted service, let it review one pull request by hand, then read who wrote the answer:

```
gh api repos/OWNER/REPO/pulls/NUMBER/reviews --jq '.[].user | {id, login, type}'
gh api repos/OWNER/REPO/issues/NUMBER/comments --jq '.[].user | {id, login, type}'
```

For a check, read who reported it. The first command covers checks that an app reports, the second covers plain commit statuses:

```
gh api repos/OWNER/REPO/commits/SHA/check-runs --jq '.check_runs[] | {name, source: "app:\(.app.id)"}'
gh api repos/OWNER/REPO/commits/SHA/statuses --jq '.[] | {name: .context, source: "user:\(.creator.id)"}'
```

A check from a GitHub Actions workflow also needs the workflow file, because all workflows share one app: `app:<id>:workflow:.github/workflows/<file>`. On Bitbucket Hail does not learn who reported a check, so `status-check` can never pass there.

[authorization.md](authorization.md) covers account ids on other code hosts.

### 2. Describe the reviewer

These go under `reviewers.<id>`.

| Setting                     | Default        | What it does, and when to change it                                                                                                                                                                                                                                                                                        |
| --------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                      | none, required | `native-review` for approvals through the code host, `status-check` for a check, `comment-pattern` for answers read by their wording. Prefer the first two: wording changes without notice.                                                                                                                                |
| `accounts`                  | none, required | The accounts that count as this reviewer. Not used by `status-check`.                                                                                                                                                                                                                                                      |
| `check`                     | none, required | `status-check` only: the exact name of the check.                                                                                                                                                                                                                                                                          |
| `source`                    | none, required | `status-check` only: who must have reported the check, by id (step 1). The same name from anyone else is ignored.                                                                                                                                                                                                          |
| `summon_comment`            | none           | `comment-pattern` only: the comment that asks for a review. `{head}` (or `{head_sha}`) becomes the commit id. Leave it out if the service reviews by itself.                                                                                                                                                               |
| `summon_marker`             | `hidden`       | `comment-pattern` only: `none` posts the request with nothing added. Set it when the service reads everything after its command as an instruction, as Codex does.                                                                                                                                                          |
| `approve_pattern`           | none           | `comment-pattern` only: wording that means "no findings", from the start of a line, such as `^No issues found`. Take it from the maker's documentation or a real answer. If you do not know it, leave it out: the reviewer can then raise findings but never approve.                                                      |
| `commit_pattern`            | none           | `comment-pattern` only: the service's own words around the commit it reviewed, with the commit as the one capture group, from the start of a line, such as `^Reviewed commit:\s*([0-9a-f]{7,64})`. Without it, an approval in a comment does not count; one in a review does on GitHub, because GitHub records its commit. |
| `changes_pattern`           | none           | `comment-pattern` only: wording that means "findings".                                                                                                                                                                                                                                                                     |
| `decline_pattern`           | none           | `comment-pattern` only: wording that means "I did not review this", such as a usage limit.                                                                                                                                                                                                                                 |
| `auto_reviews_on_push`      | `false`        | Set it to `true` when the service reviews every push. Hail then never asks.                                                                                                                                                                                                                                                |
| `summon_identity`           | `bot`          | Set it to `operator` when the service ignores requests from bots, as Claude Code Review and Bugbot do. Hail then posts with the forge's `operator_token`, a person's account.                                                                                                                                              |
| `max_summons_per_head`      | `3`            | How often Hail asks about one commit. Lower it when each review costs money.                                                                                                                                                                                                                                               |
| `silence`                   | never          | How long without an answer counts as silent. Set it for every service, a little above its slowest review. Leave it out for people.                                                                                                                                                                                         |
| `allow_time_bound_approval` | `false`        | **No effect yet.** Meant to accept an approval that names no commit if it came after the pull request last moved to this commit. No code host adapter reports that time, so Hail counts no approval by time alone.                                                                                                         |

An approval counts for one commit. After a push, the reviewer has to approve again.

**A comment makes Hail look.** While an external review is awaited, a new or edited comment by anybody except Hail itself makes the step look within two minutes. A comment whose author the code host does not identify counts as Hail's own and is passed over. Who wrote it and what it says is judged only then. However many comments arrive, the step looks at most 30 times an hour for this reason.

**A check without webhooks takes up to an hour.** Polling reports comments, reviews and review threads, but no checks. So when a forge has `webhook.enabled: false` and a `status-check` reviewer is awaited, the step looks again every hour until the reviewer's time limit (`silence`, or a day without it). An answer is then seen within about an hour of its arrival; with webhooks it is seen at once, and there is no such look. The look only reads: it asks nobody again before their time, uses up no round, writes no comment and does not extend the limit. The interval is the one of [a parked gate](merging.md#what-a-refusal-leads-to) and is fixed.

**Findings stand.** An answer that approves and raises findings at once counts as findings, and one that also matches `decline_pattern` is a refusal, so make sure that neither pattern matches an approval. A finding written after an approval takes the approval back. Only `commit_pattern` can say that a finding is about another commit; a link to an older commit or a long number in the text changes nothing. Without `commit_pattern` every finding stands. `hail config check` warns when a required reviewer has an `approve_pattern` but nothing that ties a comment to a commit, and refuses a `commit_pattern` that matches a commit id without words around it, or that does not begin with `^` and at least one whole word of the service, ended by a space, a mark or `\b`. It also warns about an `approve_pattern` that is not bound to the start of a line in this way, because `No issues found` matches "I cannot say: No issues found" as well. Only spaces and marks such as `\*\*` may stand in between; `^.*` and `^\s*[^>]*` would undo the anchor. The author of a pull request can make a service quote a line of their choice, so neither `commit_pattern` nor `approve_pattern` counts in quoted text or code. **The approving words and the commit must stand before the first quote (`>`), fenced code block, `<blockquote>`, `<pre>` or `<details>` of the answer.** Quoted text can contain the end mark of its own quote, so Hail does not trust where a quote ends. A service that writes these words only after a quote, for example because it repeats the request first, is never read as an approval by its comments. Indented lines do not count either. **Hail cannot recognise other repeated text**: words in quotation marks or in `inline code`, a table, or text with no mark at all. So begin `approve_pattern` with `^` as well, followed by the words with which the service starts a line. If the service puts formatting before its words, write it into the pattern, such as `^\*\*Reviewed commit:\*\*`.

**An approval in words must still be the service's own.** Everybody with write access can edit or hide somebody else's comment, and it then still stands under the service's name. So the approving words count only while the comment or review is shown, and while nobody but the service itself changed it, by account id. A service that updates its own comment still counts. Ticking a box in the service's comment is a change by the person who ticked it. An approval also ends when somebody else changes what the service wrote after it, because that may have been a finding. Findings, a refusal and "work in progress" go on counting from a changed or hidden text. Two things Hail cannot see: a comment that somebody deleted, and an earlier edit by somebody else when the service changed the comment last.

What a code host tells Hail decides whether a `comment-pattern` reviewer can approve there:

| Code host       | In a comment                                                                                                         | In the text of a review                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| GitHub          | Yes, also after the service changed it itself                                                                        | Yes, the same                                   |
| GitLab          | Only if the comment was never changed and `commit_pattern` is set. A service that updates one comment never approves | No: a review there has no text                  |
| Gitea, Forgejo  | The same as on GitLab                                                                                                | No: the API does not say whether it was changed |
| Bitbucket Cloud | The same as on GitLab                                                                                                | No: an approval there has no text               |
| Azure DevOps    | The same as on GitLab                                                                                                | No: a vote there has no text                    |

`native-review` and `status-check` read no words, so this does not concern them. `hail config check` warns when a required reviewer depends on such a comment on a code host other than GitHub.

**Check a real answer before you rely on the patterns.** Take a comment in which the service found nothing and read its source text, for example with `gh api repos/OWNER/REPO/issues/comments/COMMENT_ID --jq .body`. The approving words must stand on one line, and the commit on the same line as the words of `commit_pattern`; Hail never matches either pattern across lines. Both must stand above its first quote, code block or `<details>`. If they do not, Hail never counts the approval, and you see it like this: Hail asks again, up to `max_summons_per_head` times, and then one notice names the reviewer and the reason, such as "the reviewer's approval does not say which commit it covers". In shadow mode the notice is recorded after a day; the log line `external.uncounted` gives the same reason at once.

**Always write the whole command, never only the mention.** A bare mention can start work on the code instead of a review: with Anthropic's GitHub Action installed, for example, a comment that mentions `@claude` can have Claude [implement changes][claude-action]. Hail refuses a `summon_comment` that is only a mention. The check cannot tell whether the words after the mention are the right command, so copy them from the maker's page.

### 3. Use several reviewers

These go under `external_review`, in `defaults` or for one repository.

| Setting               | Default | What it does, and when to change it                                                                                           |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `reviewers`           | `[]`    | The reviewers to use, by id.                                                                                                  |
| `mode`                | `all`   | `all`: everyone must approve. `any`: one is enough, useful when a service is often down. `quorum`: at least `quorum` of them. |
| `quorum`              | none    | How many must approve. Only with `mode: quorum`.                                                                              |
| `rotate_every_rounds` | `0`     | `0` asks every reviewer. `1` lets them take turns, a different one for each commit. Only with `mode: all`.                    |

In every mode, findings from one reviewer block the merge. Without rotation, every reviewer in the list is asked about every pull request, so each one adds cost.

**Taking turns** costs one review per commit, and different eyes see the change over time. Hosted reviewers, people and agents can be in the same list ([example](../examples/external-review-rotation.yaml)):

- A commit belongs to the reviewer that was asked about it. Nobody else's approval counts for that commit.
- Only a verdict uses up a turn. When the reviewer does not answer, Hail stops with a notice and does not move on to the next one.
- Do not combine turns with a service that reviews every push. It runs and costs every time, and its verdict counts only when it is its turn.

**Different vendors.** A reviewer whose model is related to the fixer's tends to miss the same things. Hail cannot see which model a hosted service runs, and does not guess. Write it down with `family`, on agents and on reviewers, in any words you like (`family: acme`). `hail config check` then notes when a reviewer and the fixer share a family, or that it cannot tell because one is missing. It is information only and changes nobody's turn.

### 4. Choose `required` or `advisory`

This is `review.external`.

| Value      | The review runs | A missing approval blocks the merge | Findings go to the fixer | Use it                              |
| ---------- | --------------- | ----------------------------------- | ------------------------ | ----------------------------------- |
| `required` | yes             | yes                                 | yes                      | when Hail merges, or for risky code |
| `advisory` | yes             | no                                  | no                       | to try a reviewer out               |
| `off`      | no              | no                                  | no                       | when a person decides anyway        |

Left out, it is `required` if `external_review.reviewers` names anyone, and `off` otherwise. An open review thread can still hold a merge in `advisory`, because the merge gate looks at threads separately.

If you switch the internal review off and use only an external one, run at least one worker with `git` (`--capabilities agent`). It measures each change against the [size limits](limits.md) before the reviewer is asked. Without such a worker nobody is asked.

### 5. Limit the cost

Hosted reviews usually spend a separate allowance or credit, not the one your agents use, and Hail cannot see how much is left. So limit how often Hail asks:

| Setting                               | Default                    | What it does                                                   |
| ------------------------------------- | -------------------------- | -------------------------------------------------------------- |
| `limits.external.max_rounds_per_head` | `{ max: 3, action: stop }` | External review rounds for one commit.                         |
| `limits.external.max_rounds_per_pr`   | `{ max: 8, action: park }` | External review rounds for one pull request.                   |
| `budgets.limits` with `unit: rounds`  | none                       | Counts rounds in Hail's budgets. See [budgets.md](budgets.md). |

Also set a spending limit in the service itself. A service that reviews every push spends on every fix; one that is asked by comment is asked only after the internal review has passed.

### 6. Try it in shadow mode

With `mode: shadow` on a repository, Hail posts nothing, so **it asks no reviewer**. The exception is an [agent that Hail runs itself](#7-an-agent-as-the-external-reviewer): it really runs and really costs, and only its comment is held back. From every other reviewer, Hail can only use an answer that somebody else asked for: a person, another bot, or a service that reviews by itself. Such a service still runs, and still costs.

- Hail says once whom it would have asked, and about which commit: the log event `external.would-ask` and the result of the job.
- An answer counts under the same rules as live: from the configured account and for the current commit. It may be older than Hail's first look. The log event `external.unrequested` names the reviewer.
- A request that was not sent cannot be late or refused. Hail does not count silence or a refusal that somebody else got, and "asks" no second time.
- When nobody answers within a day, Hail records one notice and goes on listening. A later answer for the same commit still counts.

With an answer that somebody else asked for, a pull request goes all the way through in shadow mode, up to the merge that Hail only logs (`merge-shadowed`). To see that, ask the reviewer yourself, with the same words as `summon_comment`. See [coexistence.md](coexistence.md#shadow-mode-beside-another-live-bot).

### 7. An agent as the external reviewer

Hail runs one of your configured agents as the external reviewer: read-only, without code-host credentials, and Hail posts the result. Nothing is asked of a hosted service, and the run counts against your budgets like any other.

The complete file, with two agents that take turns, is [`examples/external-review-agent.yaml`](../examples/external-review-agent.yaml).

```yaml
reviewers:
  second-opinion:
    type: agent
    agents: [gamma, delta] # ids from `agents`
    rotate_every_rounds: 1 # take turns, one review each
    failover: [beta] # when gamma and delta are paused
```

| Setting                                                    | Default        | What it does, and when to change it                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents`                                                   | none, required | Who may review, in order of preference.                                                                                                                                                                                                                         |
| `rotate_every_rounds`                                      | `0`            | `0` always prefers the first agent. `1` changes agent with every external review round.                                                                                                                                                                         |
| `failover`, `pinned`, `min_enforcement`, `model`, `effort` | as for a role  | See [`roles`](configuration.md#roles).                                                                                                                                                                                                                          |
| `distinct_from_fixer`                                      | `require`      | An agent never reviews its own fix. If no other agent can run, there is no review, and that is never a pass. `prefer` allows it as a last resort, but only while the external review is `advisory`: a pass that counts for a merge never comes from the author. |
| `distinct_from_reviewer`                                   | `prefer`       | Avoids the agent that did the internal review of the same commit, and logs when it cannot. Use `require` if the second opinion is only worth having from someone else.                                                                                          |

**How Hail knows who wrote a change.** Hail records the agent behind every push before it sends it. Before an agent reviews, Hail looks at every commit of the pull request, not only the last one:

- Every agent with a recorded push in the pull request is an author and does not review it. That also holds after a rebase or a squash.
- If no agent of Hail's wrote any of it, the review may run. This is the case for a pull request a person opened.
- A branch update by Hail has no author of its own.
- If it cannot be shown either way, there is no review under `distinct_from_fixer: require`, and the notice says so. In an `advisory` stage, `prefer` lets the review run, and the log says why the authors are not known. It happens when the commit list is incomplete (GitHub lists at most 250 commits), when nobody knows whether a push arrived, when a commit by Hail's own account has no record, or when the code host's adapter cannot list commits. Only the GitHub adapter can today.

**What this cannot see.** Hail knows only its own agents. If somebody runs an agent by hand and pushes the result, Hail sees a commit that is not its own. The same agent may then review its own work. So "not by Hail" never means "by a person", and Hail does not say so anywhere.

Give Hail an account of its own. If it shares a person's account, that person's commits look like Hail's without a record, and get no review.

With both rules on `require` you need at least three agents in all: one that fixes, one that reviews and one for the second opinion. `hail config check` warns when the rules can leave a reviewer with nobody.

**When no agent can run now.** What happens depends on whether the cause ends by itself:

- **It does:** a daily budget that is used up, or a usage limit. The review waits, as the internal review does. It uses up no request and no time limit runs out meanwhile: they count from the end of the pause. An `advisory` external review never holds a pull request up for longer than its usual limit. Other pull requests can use a budget up first each time it opens again. So after the third pause at one commit, or 48 hours spent in pauses, one notice says what the review waits for and since when. It goes on waiting.
- **It does not:** the pull request's own budget is used up, a pause only a person can end, or no agent may do the review. The review stops at once with one notice. After a used-up budget or a pause, `retry` asks once more.

A crash or an unusable answer means that no review happened, and the agent is asked again up to `max_summons_per_head` times. Nothing of this is ever read as a pass.

## Turn it off for one repository

```yaml
repos:
  octo-org/gizmos:
    review: { external: "off" }
```

Nobody is asked, nothing is read, and the pull request goes from the internal review straight to the merge gate.

Then decide who merges:

- **The internal review is `required`:** Hail may merge, on one opinion. Fine for low-risk code.
- **No review is `required`:** let a person merge (`merge.mode: manual`). Hail refuses to load a file that would merge without any required review, unless you set `merge.allow_unreviewed`.

[configuration.md](configuration.md#review) describes how the review stages combine.

## Threads that an external reviewer opens

The threads of a configured external reviewer always count for the merge gate, also when the review is `advisory`. [Whose other threads count](merging.md#whose-comment-thread-blocks) is described there. A thread that counts lets the merge through when both of these hold:

1. **It is resolved.** Hail does not resolve threads that others opened. The reviewer does, or a person.
2. **It has an answer.** An answer is a reply from a trusted account that is not hidden and that nobody but trusted accounts changed since ([not on every code host](#a-reply-that-somebody-changed)), or Hail's own reply to a fix it verified, to a decline on a maintainer's instruction, or to a deferral with an issue number. A thread that the code host marks as outdated needs no answer.

So a thread that the external reviewer resolved by itself still needs a reply from a trusted account when the fix is `unproven`. Without [`checks.claim_tests`](configuration.md#checks) every fix is. With it, Hail runs the test the fix names and answers the thread itself when the claim is `verified`, which avoids that step. The fixer must have answered the thread while it was still open, and named a test for it.

A verified fix answers only the thread it was named for, at the head its test ran on. A later commit may undo the fix without the thread showing it. So after later commits the answer counts only when a review of the new head is `required` (Hail's own or the external one), because that review has to catch it, and the new head still contains the fix. When neither is required, a person has to reply. The host looks up what the head contains in a checkout of its own; a merge worker that has no workspace cannot, so there the answer counts only for the head the test ran on, and later a person has to reply.

### A comment after Hail's answer

Hail does not read whether a comment agrees with it. Only who wrote it counts, by account id. A trusted person is a maintainer listed under [`trust.maintainers` or `authz.roles.maintainer.users`](configuration.md#trust).

| Who comments after Hail's answer                                                                          | What happens                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A trusted person                                                                                          | The thread blocks the merge until a trusted person resolves it. If Hail had resolved it, Hail opens it again, once per comment. One notice per head says what to do.                                                                            |
| The external reviewer                                                                                     | Hail's answer no longer stands, until the same reviewer passes this commit after its comment. That verdict counts in every form Hail accepts from the reviewer, also as a plain comment. If none comes, a trusted person replies in the thread. |
| Another person who can write to the repository or has a role in Hail, or whose access Hail could not read | The same as for a trusted person: the thread blocks until a trusted person resolves it. The comment answers nothing by itself.                                                                                                                  |
| Anybody else                                                                                              | Nothing.                                                                                                                                                                                                                                        |

So after your own comment you have two ways:

- **Resolve the thread** to accept Hail's answer.
- **Leave it open.** The next fix round gets your comment as quoted text and answers it. The comment starts no round by itself; `bot:fix` does.

Hail never opens a thread that a person resolved. When the code host names nobody as the one who resolved it, as GitHub may for an app, Hail opens it only if it has its own act on record. When somebody who is not trusted resolved it, such as the author of the pull request, it stays resolved and still blocks. A trusted person then opens it and resolves it again.

**When the author of the comment no longer exists**, because the account was deleted or the app removed, the comment holds the thread like one by an account whose access Hail could not read. The notice says so, and a trusted person resolves the thread if it is settled. The comment never answers a thread. When Hail saw the comment earlier and knew its author as somebody whose comment does not count, it holds nothing.

**While a fix round runs**, the fixer knows only the comments it was shown at the start. When somebody whose comment counts here, or the external reviewer, wrote or changed a comment that the fixer was not shown, Hail posts its reply but does not record it as the answer, and leaves the thread open. The same holds for a comment that Hail withholds from the fixer.

**Object before you resolve, not after.** Hail does not know when a thread was resolved, because GitHub does not say it. When a trusted person resolves a thread and objects in it afterwards, Hail takes the thread as settled. To object then, open the thread again, or [hold the merge](configuration.md#commands).

**Azure DevOps** does not say who resolved a thread. There the trusted person's comment itself is the decision: the thread counts as answered, and Hail does not open it again. A comment by another person whose word counts waits for a trusted person's comment after it. To object, set the thread to active again.

#### A reply that somebody changed

Everybody with write access can edit somebody else's comment, and it then still stands under the first name. On GitHub such a reply answers a thread only when a trusted account made the change. GitLab, Gitea, Forgejo, Bitbucket and Azure DevOps do not say who changed a comment, so **a changed reply cannot be recognised there and counts as an answer.** Give write access there only to accounts that you would let decide.

## When the reviewer does not answer

Silence, a refusal and an answer Hail does not recognise are never a pass.

| What happens                          | What Hail does                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| No answer within `silence`            | Asks again, up to `max_summons_per_head`.                                                                         |
| It says it did not review (a decline) | The same.                                                                                                         |
| It has run out of usage               | A decline, if `decline_pattern` matches the message. Otherwise an unrecognised answer, which is treated the same. |
| Asked often enough, still no review   | `required`: stops with one notice. `advisory`: goes on to the merge gate without it.                              |

**Without `silence` a reviewer is never counted as silent.** Hail then asks once and never a second time. If no answer comes, a `required` review stops with one notice a day after Hail first saw the commit. That suits a person; set `silence` for every service.

A service that reviews by itself (`auto_reviews_on_push`) is never asked, so Hail waits for `silence` once and then stops or goes on.

After the notice, a maintainer can comment `bot:retry` to ask again, ask the reviewer directly, or push a new commit. Asking again does not bring a used-up allowance back; wait for it, or name another reviewer.

## Reference: how it works inside

The rest of this page is for people who work on Hail. The logic is implemented and unit-tested as pure functions, except where a section says otherwise. The pipeline step that calls it (the `run.external-review` handler in `src/pipeline/handlers`) is tested against in-memory fakes. `hail worker` runs it, with the chain that `src/cli/compose/externalReviewers.ts` builds from the configuration file. That handler does not launch `agent` reviewers: it reads the results the host recorded for them.

Hail ships no preset for any product. A reviewer is recognised only by what is configured. The files in [`examples/reviewers/`](../examples/reviewers/README.md) are illustrations in the richer form the code uses inside: some with invented names and phrases, and one for each hosted service above with only what its maker documents. A value that starts with `FILL IN` is not documented, and a definition that still holds one is refused. The configuration file does not accept that form.

### The contract

Every reviewer implements `ExternalReviewer` (`src/reviewers/types.ts`):

| Member      | What it does                                                                                |
| ----------- | ------------------------------------------------------------------------------------------- |
| `isMine`    | Says whether an account's activity belongs to this reviewer.                                |
| `summon`    | Asks for a review of one head, through the narrow actions the host hands it.                |
| `verdictAt` | Pure. Reads a snapshot of the pull request's activity and returns the verdict for one head. |
| `isSilent`  | Pure. Says whether the reviewer has failed to answer within its silence window.             |

The host reads the pull request (comments, reviews, review threads, checks at head) into a `PrActivity` snapshot and hands it over. A reviewer never calls the code host to form a verdict, and it never holds a code-host credential.

A verdict is one of:

| Verdict       | Meaning                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `approved`    | An all-clear for the head commit. Records whether it was bound by `commit` or by `time`.                              |
| `changes`     | Findings at the head, as pointers (`FindingRef`) for the fixer to answer.                                             |
| `declined`    | The reviewer answered, but no review happened. Carries a reason and whether to retry.                                 |
| `unavailable` | The review cannot be had as configured (an agent reviewer with no independent runner). Never a pass; not asked again. |
| `pending`     | The reviewer acknowledged the request and is still working.                                                           |
| `none`        | Nothing since the request.                                                                                            |

Only `approved` lets a pull request move on. Nothing else is ever read as a pass: not silence, not a timeout, not an answer Hail does not recognise.

### Commit binding

A review binds to a commit. An approval counts only for the head it names. A review that Hail's own reviewer made also binds to the base branch: when the pull request is pointed at another branch and would change something else there, it is reviewed again at the same commit ([ADR 0014](decisions/0014-a-review-binds-to-its-base-branch.md)).

- **Commit binding (default).** The reviewer's answer names the commit it read, and that commit is the current head. Reviewers often abbreviate, so a prefix of at least seven hexadecimal digits is accepted. An approval that names a different commit is not an approval of this one.
- **Time binding (opt-in).** Some reviewers do not say which commit they read. With `allowTimeBoundApproval` set, an approval that names no commit is accepted when it was posted strictly after the head was pushed and the push time is known. This is weaker (the reviewer may have read an earlier commit), so it is never the default, and it never overrides an answer that names a different commit. The pipeline passes no such time today, so nothing is bound by time: the first sighting of a commit is not enough, because a push followed by a force-push back would let an approval of the other commit count. Even with the right time, this binding could not protect against a reviewer that read an older commit and answered after the push.

An external reviewer does not say which base branch it looked at. So when a pull request is pointed at another branch and would change something else there, only answers from after that moment count, and Hail asks again at the same commit. The rounds that were used stay used, and a request that the change overtook counts as one without a verdict, so changing the base back and forth does not get around a limit. A check counts from its start. Open review threads stay open. A reviewer that only reviews pushes by itself cannot be asked: Hail waits for it as at a new commit and then stops with one notice, which a new commit clears.

A reviewer definition under which no approval could ever bind is refused when it is loaded.

### The comment-summoned reviewer

Most hosted reviewers can be described by data: which accounts they post as, how they are asked, and which phrases mean what. `createCommentSummonedReviewer` builds a reviewer from such a definition.

| Field                             | Meaning                                                                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actors`                          | Accounts whose activity is the reviewer's: `{ id, login?, bot? }`. See [Reviewer accounts](#reviewer-accounts).                                                                    |
| `summon.comment`                  | Comment posted to ask for a review, as written except that `{head}` becomes the commit id, followed on its own line by one hidden summon marker.                                   |
| `summon.requestReview`            | Accounts to request a review from, where the forge supports it.                                                                                                                    |
| `approved.in`                     | Where an approval may appear: `comment`, `review` or both. With `approved: none` the reviewer never approves, and an answer without findings is a decline that is not asked again. |
| `approved.match`                  | Pattern that means all-clear.                                                                                                                                                      |
| `approved.commit`                 | Pattern whose one capture group is the commit the reviewer read, in the reviewer's own wording. The only thing that can say a finding is about another commit.                     |
| `approved.commitFromReview`       | Accept the commit the forge recorded on a review when the text names none.                                                                                                         |
| `changes.unresolvedThreads`       | Open, current review threads by the reviewer are findings.                                                                                                                         |
| `changes.changesRequestedReviews` | A "changes requested" review by the reviewer is a finding.                                                                                                                         |
| `changes.match`                   | Optional pattern that means findings were raised.                                                                                                                                  |
| `declined[]`                      | Patterns that mean no review happened, each with a host-written reason and `retryable`.                                                                                            |
| `pending.match`                   | Pattern that means "still working".                                                                                                                                                |
| `unrecognised`                    | What an answer matching nothing means: `declined` (default, retryable) or `pending`.                                                                                               |
| `policy`                          | Summon budget, silence window, summon identity, and the two opt-ins described on this page.                                                                                        |

Patterns are regular expressions matched case-insensitively and line by line (`^` and `$` match at line ends; CRLF text is normalised first). A pattern longer than 500 characters or the first 65,536 characters of a body bound the matching work. Within those bounds a pattern can still be slow by its construction, for example with nested repetition such as `(a+)+`; nothing detects that, so keep patterns simple. Patterns come from the operator's configuration and are trusted; the text they run against is not.

The verdict rules, in order:

1. An open review thread by the reviewer that is not outdated is `changes`, whatever else was said.
2. Findings stated after the latest approval (a "changes requested" review, or a `changes.match` answer) are `changes`. A finding is ignored only when `approved.commit` finds another commit in it and not the head. Without an approval at the head, a review that the code host recorded on an earlier commit does not count either, so the reviewer is asked again.
3. An approval bound to the head is `approved`, if its text is still the reviewer's own: shown, and changed by nobody else. It stands even if the reviewer later declines a repeat request.
4. Otherwise the newest answer decides: a decline pattern gives `declined`; an approval for another commit, one that names no commit, or one whose text may not be the reviewer's own any more, gives a retryable `declined`; a pending pattern gives `pending`; anything else follows `unrecognised`.
5. No answer gives `none`.

When the host passes the receipt of a summon, only answers strictly after that request are considered, so an answer to an earlier request cannot be mistaken for an answer to this one. Open threads are standing state, not events, and always count. When the host passes no receipt, all activity is considered: that is how it asks "does an approval already stand at this head?" before summoning.

#### Silence

A reviewer is silent when its silence window (`silenceMinutes`) has passed since the request with no answer. A verdict or a decline is an answer. "Still working" is an answer only while fresh: the window restarts at the reviewer's last sign of life. A window of `0` switches silence handling off. Silence is treated like a decline and is never an approval.

#### Reviewer accounts

A reviewer's accounts are identified by the code host's **stable account id**, written as a quoted string (digits or a UUID), plus whether the account is a bot: `{ id: "900002", login: "review-helper[bot]", bot: true }`. The `login` is a note for people and is never compared. `bot` defaults to `false` in such a definition. The `accounts` of a Hail configuration file do not say it, so there the id alone decides.

- An actor is the reviewer's only when the code host reports the same id and the same kind of account. An actor without an id matches nobody.
- A bot entry matches only an account the code host marks as a bot, so a person can never answer as a bot reviewer, whatever their login is. A person entry never matches a bot.
- A login in place of an account is refused when configuration is read. Logins can be renamed and registered again by someone else, and several code hosts write an app's login as a person's login plus a suffix.

#### The summon marker

A summon comment ends with one hidden marker, `<!-- hail: summon reviewer=<id> head=<sha> attempt=<n> -->` (the namespace is the installation's marker namespace). Before posting, the reviewer reads back the comments Hail's own accounts wrote on the pull request and posts nothing when the marker for this reviewer, head and attempt is already there. A post whose outcome was never learned, such as a timeout after the code host accepted it, is therefore not repeated. If the read-back fails, nothing is posted and the error goes to the job's retry policy. Only comments by Hail's own accounts (recognised by account id) are read, so a marker copied by someone else changes nothing.

Some hosted reviewers read any text after their summon phrase as an instruction. For those, set `summon.marker: none`: the comment is then exactly the configured text. The summon is identified by the id of the posted comment, which the host stores on its effect ledger for that reviewer, head and attempt (`SummonContext.summonRecord`); summons have no table of their own. The start of the post is stored before it is sent and the comment id straight after. When a retry finds a started post without an id, it reads Hail's own comments back and adopts the one whose text is exactly the summon text, that was created no earlier than the recorded start (less 60 seconds for clock difference) and that is not already recorded as another summon; only when there is none does it post. This is weaker than the marker in one case, a forge clock more than 60 seconds behind the host's, where a retry can post a second summon; use it only for reviewers that need it.

### The native-review reviewer

Approval by people (or any accounts) through the code host's own review feature. `createNativeReviewReviewer` takes the accounts (`users`, by stable account id as above), optionally `teams` whose membership the host resolves when it builds the reviewer, and `minApprovals` (default 1).

- Each account's newest position decides for that account. A plain comment review changes nobody's position; a dismissed review withdraws it.
- An approval counts only when the code host recorded it against the head commit. Where the host records no commit, the approval binds to nothing unless `allowTimeBoundApproval` is set and it came after the head was pushed. An approval recorded for an older commit never counts.
- "Changes requested" stands until that account reviews again or the review is dismissed, and blocks approval. Open, current review threads by the listed accounts block too (switch off with `unresolvedThreads: false` to leave threads to the merge gate).
- The same person approving twice is one approval, also across a rename: accounts are told apart by id.
- These positions are state the code host ties to a commit, so an approval of the head given before Hail asked still stands.
- A team that was not resolved to its members is refused when the reviewer is built: an unknown team approves nothing.

By default people are not asked (`requestReview` is empty) and are never treated as silent (`silence_minutes: 0`).

### The status-check reviewer

A named check at the head commit acting as a reviewer. `createStatusCheckReviewer` takes the exact check name, the `source` that must have produced it (required), and the conclusions that pass (`accept`, default only `success`).

| Check at the head                                                          | Verdict                         |
| -------------------------------------------------------------------------- | ------------------------------- |
| never reported                                                             | `none` (never a pass)           |
| queued or running                                                          | `pending`                       |
| a conclusion listed in `accept`                                            | `approved`, bound to the commit |
| `failure`, `action_required`                                               | `changes`                       |
| `cancelled`, `timed_out`                                                   | `declined`, retryable           |
| anything else, including `skipped`, `neutral` and an unreadable conclusion | `declined`, not retryable       |

`skipped` and `neutral` pass only if you list them. Failing conclusions cannot be listed. `source` is required and is compared with the stable producer identity the code-host adapter reports for a check (`CheckRun.sourceId`, an app or integration id), never with a display name. A check name is free text: a workflow added in the pull request itself, or anyone able to post a status, can report under the same name, so a check with the right name from another producer, or from no stated producer, is ignored. Only results that state they are for the head commit count. When the producer reported the name several times at the head, the newest run alone decides (highest attempt, then latest creation): a passing re-run replaces an earlier failure, and a failing or still-running re-run replaces an earlier pass. A check is never summoned; one that never appears or never finishes becomes silence after `silence_minutes`.

### The agent reviewer

The host runs a local agent read-only and records its validated result as an `AgentReviewRecord`, which reaches the reviewer through `PrActivity.agentReviews`. This module only judges the record: the newest one for this reviewer and head decides, and no record is no verdict. The run is the `run.external-agent` job (`src/pipeline/handlers/externalAgent.ts`); its result is stored once per reviewer, head and attempt. In the configuration file this reviewer is `type: agent`; `distinct_from_fixer: require` becomes `independence: different-runner`, and the other values become `allow`, because the choice of the agent then already honoured the preference. `buildReviewer` refuses an `agent` reviewer unless the host supplies a launcher; the worker's launcher does nothing, because the external stage queues the job for every recorded request (`src/cli/compose/externalReviewers.ts`).

**Independence.** `independence` is `different-runner` (the default) or `allow`. Under `different-runner` the review must be run by a runner other than those that wrote the change; otherwise an agent could approve its own fix. Every record names the reviewing runner and states who wrote the change: a named runner (that runner's fixer wrote some of it), `not-hail` (the host looked at every commit and none is by an agent of Hail's), or `unknown`. The verdict carries the rule, the reviewing runner and that author. The verdict is `unavailable` (never a pass, not asked again, and in a chain that member is out of the running) when the same runner reviewed, when the record does not name its runner, when the author is `unknown` or missing, or when the host reports that it had no other runner. Nothing is inferred from an absent value: only an explicit `not-hail`, or a different named runner, is independence. `allow` lets the same runner review its own change and has to be written explicitly.

### Writing a definition

In this inner form a reviewer is written with snake_case keys (`request_review`, `commit_from_review`, `unresolved_threads`, `changes_requested_reviews`, `min_approvals`, and under `policy`: `max_summons_per_head`, `silence_minutes`, `summon_identity`, `auto_reviews_on_push`, `allow_time_bound_approval`). `parseReviewerSpec` validates one definition and refuses unknown keys, so a misspelt option cannot silently weaken a reviewer. `buildReviewer` then runs the definition checks (patterns compile, an approval can bind, a quorum can be met). `chainProblems` lists what is wrong with a chain before any pull request waits on it.

Policy defaults when a key is left out:

| Kind               | `max_summons_per_head` | `silence_minutes` | `auto_reviews_on_push` |
| ------------------ | ---------------------- | ----------------- | ---------------------- |
| `comment-summoned` | 3                      | 20                | false                  |
| `native-review`    | 1                      | 0 (never silent)  | false                  |
| `status-check`     | 0                      | 60                | always true            |
| `agent`            | 2                      | 120               | false                  |

`summon_identity` defaults to `bot` and `allow_time_bound_approval` to `false` for every kind.

### Asking, and asking again

`decideSummon` is the pure rule for whether to ask a reviewer about a head:

| Situation                                                    | Decision                              |
| ------------------------------------------------------------ | ------------------------------------- |
| A verdict (`approved` or `changes`) stands at the head       | `settled`: do not ask                 |
| Never asked about this head                                  | `summon`, attempt 1                   |
| Asked, and an answer may still come                          | `wait`                                |
| Asked, then a retryable decline or silence, budget remaining | `summon`, next attempt                |
| The same, budget spent                                       | `exhausted`: stop, one notice         |
| A decline that is not retryable                              | `exhausted`: stop, one notice         |
| The reviewer reviews every push by itself                    | never `summon`: `wait` or `exhausted` |

The budget (`maxSummonsPerHead`) is counted per head commit, not per job: a new head starts again at attempt 1, and retries of a job do not reset the count. The host stores one receipt per `(head, attempt)` and makes the post itself idempotent, so a job that runs twice asks once.

### Chains

Several reviewers combine through a `ReviewerChain`, evaluated by the pure `evaluateChain`:

| Mode     | Approved when                  |
| -------- | ------------------------------ |
| `all`    | every member approves the head |
| `any`    | one member approves the head   |
| `quorum` | at least `quorum` members do   |

- A `changes` verdict at the head from any member blocks approval in every mode.
- An approval that names another commit counts as no answer.
- A member is out of the running when it declined for good, or declined or fell silent with no summons left. When too few members remain to meet the rule, the chain is `stalled` and the host stops with one notice rather than wait for ever.
- A chain that is empty, lists a member twice, names a reviewer that is not configured or has an impossible quorum is `stalled`. A misconfigured chain never approves.

### What the declarative form cannot do

A reviewer whose verdict is not visible in the pull request's activity (it must be fetched from the reviewer's own API), or whose request is not a comment or a review request, needs a code implementation of `ExternalReviewer`.
