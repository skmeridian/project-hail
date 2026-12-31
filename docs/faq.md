# Frequently asked questions

Short answers about Project Hail. Where an answer describes behaviour, it describes the design: Hail is pre-alpha and the [roadmap](roadmap.md) says what exists.

## The project

### Can I use it today?

Best to [try it in shadow mode](try-shadow-mode.md): it reviews, fixes and decides, and writes nothing to the code host. There is no release. Live mode exists for GitHub. The whole loop has run live in tests alone. On a real host a worker has reviewed, pushed fixes, answered review comments and published its own checks; merging by Hail has not been tried on a real host. Whoever tries it should [go in steps](deployment.md#going-live-in-steps). [status.md](status.md) says what has been tried.

### What is it, in one sentence?

A self-hosted bot that takes a pull request around a loop (AI review, AI fix, optional second opinion, merge gate) with people deciding which pull requests it may touch and when it must stop.

### Why does it exist?

It is a redesign of an internal bot that ran in daily use for months. The lessons, good and bad, are in [HISTORY.md](HISTORY.md).

### Is it open source?

No. It is source-available under the PolyForm Small Business License 1.0.0. You can read, run and modify the source. Use is free for individuals and for small companies as the licence defines them; larger organisations need a commercial licence. The [LICENSE](../LICENSE) text governs, [COMMERCIAL-LICENSE.md](../COMMERCIAL-LICENSE.md) explains the model, and [ADR 0002](decisions/0002-license.md) gives the reasons.

### Is there a hosted version?

No, and none is planned. You run it yourself.

### Is it called Hail or Project Hail?

The project is Project Hail. The command, the package and the configuration file are `hail`. HAIL stands for Human AI Loop.

## What it does

### Will it merge my pull request without a person involved?

Only if you set it up that way, and only for pull requests a person opted in. A person gives consent per pull request, the author must be on your allowlist, and any trusted person can place a hold or withdraw consent at any time. The merge decision is a list of coded conditions, not a model's opinion. Your code host's branch protection still applies on top.

### Does a model decide when to merge?

No. Models review diffs and write fixes. The gate is ordinary code that checks conditions against the current head commit.

### What happens when the reviewer and the fixer disagree?

Hail stops and posts one notice. A trusted person decides.

### What happens when it gets stuck?

It stops and says so once: what stopped, why, and what you can do. Retries are limited.

### Does it write code from issues?

Yes, on GitHub, once a repository switches it on. A maintainer puts a label on an issue; Hail plans the change, builds it and opens the pull request. It has been tested with an invented code host and has not built anything on the real GitHub. See [building.md](building.md).

### Is it only for GitHub?

GitHub is the first and reference code host. Adapters for GitLab, Azure DevOps, Bitbucket and Gitea/Forgejo are in the tree behind the same interface. They are experimental, have never run against a live instance, and `hail worker` does not use them yet. One installation is meant to serve many repositories across several code hosts.

Not every code host has the same features. Commands are plain-text tags in comments, which every code host has. Consent defaults to a label where pull requests have labels and falls back to other policies where they do not.

## Models and cost

### Which models and agents can I use?

Any, per role. A role (reviewer, fixer, conflict resolver) is served by a runner, and a runner is configuration: a vendor's agent command-line tool, another agent tool, or a direct call to a model API. The reviewer and the fixer do not have to come from the same vendor. No model name is built into the code.

### Can I use an open-weight or self-hosted model?

That is a design requirement. A direct runner speaks the OpenAI-compatible chat-completions API that most local and self-hosted model servers offer, and the Anthropic Messages API. Models without tool calling can still serve roles where the host supplies all the context, such as review. Mixed setups are expected: for example a local model for review rounds and a stronger hosted model for fixes.

### Can I use a subscription instead of an API key?

Yes, by design. Each runner is configured for one or the other: the tool's own signed-in session, or a named API key. When a runner is set to use a subscription, API-key variables are withheld from it so that it cannot quietly bill an API account.

### How does it keep token use down?

The process is coded. The host does everything mechanical (fetching, diffing, merging the base branch, running your checks, posting, merging) and calls a model only for judgment. It skips the call when a rule already decides the outcome, hands the agent the context it needs so the agent does not explore, and re-reviews only what changed since the last reviewed commit. Usage is recorded per run and reported per pull request and per day.

### What happens when a budget or my credits run out?

Two different things can run out: a budget you configured in Hail, and the provider's own allowance or credits. Both go through one policy that you configure per scope, as an ordered list of actions:

- **fail over** to another runner that has budget left, possibly a cheaper or local one;
- **downgrade** to a cheaper model or effort setting on the same runner;
- **pause** until the provider's reset time, for a set duration, or until you resume it;
- **stop** with one notice saying what ran out, what was preserved and how to resume.

Work is not thrown away when this happens. If a run is interrupted, the host saves the uncommitted changes so the next run can pick them up, and a run that already produced a valid result is completed, not repeated. Routing, gates and merges keep working while agent work is paused.

## Running it

### What do I need to run it?

Node.js 22.14 or newer, Postgres 17 or newer, credentials for your code host, and at least one runner. Workers that run agents also need git and disk space for workspaces.

### Where can it run?

On a virtual machine, in containers, or with the webhook receiver on a serverless platform and workers elsewhere. All state is in Postgres; local disk is scratch space that may vanish. Workers can run as a loop, run one job and exit, or drain the queue and exit. Agent runs can be long, so they need somewhere without a short execution limit.

### Does it run on Windows?

Native Windows is a supported host for the worker by design, and the unit tests run on Windows in CI.

### Will it fill my disk?

Preventing that is a core requirement, because the earlier system did. Everything Hail creates is registered in a ledger before it is created and released when the job ends. Workspaces last for one job by default. `hail gc` removes leftovers from crashes and enforces a disk budget and data retention. A worker does this for its own host by itself, when it starts and every 15 minutes.

### What if my code host cannot reach my network with webhooks?

Set `forges.<id>.polling.enabled`. A running worker then lists recently updated pull requests and queues the same jobs a webhook would. Polling github.com with a GitHub App ran for about two days, from 2026-12-26 to 2026-12-28, in shadow mode on private repositories, and that run sent nothing. A live worker has since written on github.com. Webhooks from github.com have not been tried. The other code hosts have not been tried.

## Safety

### Can a hostile pull request make the agent do something harmful?

It can try, and a model can be fooled. Pull request content is given to agents as quoted data, and only trusted people's text is treated as instruction. The design does not rely on the model resisting: agents hold no code-host credentials and cannot merge, approve or label. See the [threat model](threat-model.md), including what Hail does not defend against.

### Is my code sent to a model provider?

Yes, to whichever model you configure for a role. If that is not acceptable for a repository, configure a model you host yourself, or do not serve that repository.

## Taking part

### How do I contribute?

Read [CONTRIBUTING.md](../CONTRIBUTING.md). Contributions need agreement to the [contributor licence agreement](../CLA.md), because the same code is offered under two sets of terms.

### How do I report a security problem?

Privately, as described in [SECURITY.md](../SECURITY.md). Not in a public issue.

### Where do I ask something that is not here?

In [GitHub Discussions](https://github.com/skmeridian/project-hail/discussions). See [SUPPORT.md](../SUPPORT.md).
