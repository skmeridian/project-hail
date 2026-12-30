# Threat model

Project Hail holds credentials that can push to and merge into repositories, and it runs AI coding agents on text written by strangers. This page states what it protects, from whom, and what it does not protect against.

Hail is pre-alpha. This is the model the implementation is held to, not a description of tested defences. The enforceable rules are in [AGENTS.md](../AGENTS.md); the reporting policy is in [SECURITY.md](../SECURITY.md).

## Assets

| Asset                                    | Why it matters                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| The protected branches of served repos   | A wrong merge ships code nobody approved.                                            |
| Code-host credentials of the bot         | They can comment, push, label and merge on every repository the bot serves.          |
| Model credentials and signed-in sessions | They can be used to spend the operator's money or allowance.                         |
| The webhook secret                       | Whoever holds it can make the bot believe events happened.                           |
| The database                             | It holds pull request state, the queue, the audit trail and the resource ledger.     |
| Repository content                       | Private source code passes through workspaces, prompts, transcripts and model calls. |
| The token and cost budget                | Work that should not run still costs money.                                          |
| The host                                 | Disk, processes and network position of the machine the worker runs on.              |

## Actors

- **Operator.** Installs and configures Hail and holds its secrets. Trusted completely.
- **Trusted author.** A person on the allowlist. May opt pull requests in, issue commands, place and lift holds, and rule on disagreements.
- **Contributor.** Anyone else who can open a pull request or write a comment. Untrusted. On a public repository this is anyone on the internet.
- **Agent.** A model, and the tool that runs it. Not malicious by default, but it reads untrusted text and can be talked into things. Treated as untrusted for every decision that matters.
- **External reviewer.** Another service that posts a second opinion. Its output is untrusted text.
- **Network attacker.** Can send requests to the webhook endpoint. Cannot read the webhook secret.

## Trust boundaries

1. **Internet to ingest.** Nothing is believed until its signature is verified.
2. **Code host to host process.** Content read from the code host is authentic (it came over an authenticated API) but mostly untrusted in meaning: a comment really was posted, and its author may still be hostile.
3. **Host process to agent.** The host holds credentials and makes decisions. The agent holds neither. What crosses the boundary inward is a prompt with quoted data; what crosses outward is a structured result that the host validates.
4. **Host process to code host.** Everything posted outward passes one guard.

## Threats and defences

### Forged or replayed webhooks

Anyone can send a request to a webhook endpoint.

- The signature (or the code host's equivalent shared secret) is verified over the raw request bytes, with a constant-time comparison, before the body is parsed. A request that fails is rejected and enqueues nothing.
- Deliveries are deduplicated by their delivery identifier.
- A replayed genuine delivery is harmless because every side effect is idempotent and every decision re-reads current state from the code host.
- Webhook payloads are hints about what to look at. Consent and other facts that gate an action are read fresh, never taken from the payload.
- The record of a delivery holds its kind, its number and its repository, not its content. The job made from it keeps the few fields that the worker needs, as long as jobs are kept.

### Prompt injection through pull request content

Titles, descriptions, comments, diffs, file contents, branch names and commit messages are attacker-controlled. A hostile contributor will write text that tries to instruct the agent.

- Untrusted text enters a prompt only inside clearly delimited, quoted blocks, and the prompt says it is data.
- Only text from trusted authors acts as instruction.
- A stranger's review comment does not reach the fixer at all, not even quoted. See [authorization.md](authorization.md#whose-review-comments-the-fixer-reads).
- The design does not depend on the model resisting injection. An agent that has been fully subverted still cannot merge, approve, label, close, resolve a review thread or edit the pull request description, because it has no credentials and the host performs none of those on an agent's say-so.
- A fixer's statement that a review thread is answered is a claim. The host resolves the thread only after it re-read the reply as published and verified the fix the reply rests on by running it, and never for a thread opened by an external reviewer unless that reviewer's policy allows it. Otherwise the reply is posted and the thread stays open.
- How firmly an agent is confined to its workspace depends on the runner's enforcement level: `sandboxed` prevents writes outside the workspace and scratch directory, `tool-policy` only makes the agent's own tools refuse them, and `prompt-only` confines nothing. The host does not rely on confinement: it inspects the resulting commits and applies its checks before any push.
- A verdict is accepted only as a structured, validated result bound to a commit SHA. Prose that claims a pass is not a pass.
- The host records a pull request's title and description before an agent runs and restores them if the agent changed them.
- The fixer's commits are inspected by the host before they are pushed.

What remains: a subverted reviewer can return a false pass, and a subverted fixer can write bad code. The first is why the gate has other conditions and why an external reviewer can be required. The second is why every new head is reviewed again.

### Credential theft by an agent

An agent runs arbitrary tool calls in a workspace that contains attacker-influenced files.

- **Credential starvation.** Agent processes receive no code-host credentials. Pushes, comments, labels and merges are done by the host, using short-lived tokens where the code host offers them.
- Agent processes get an allowlisted environment, not the host's. Arguments are passed as arrays; no shell command line is built from untrusted text.
- The one secret an agent holds is its own model credential or signed-in session. That is the cost of running it at all. With `workspace.run_as` that session lives in the agent user's home, and an API key is handed only to the agent that needs it. The worker's App key, configuration and environment file are not readable by that user; the start check refuses live mode when they are.
- Workspaces are ephemeral: created for a job and deleted after it. The checkout is group-writable by the agent user and stays owned by the worker, so the worker's git still accepts it. The host's git dir is not a place the agent can write.
- Two simultaneous runs under the same agent account can read each other's environment (including model credentials), signal each other's processes and write each other's checkout. Set `jobs.concurrency: 1` for pull requests by people you do not trust. Cloud metadata endpoints can give any local user the machine's identity; block metadata access for the agent user with the cloud firewall or host network policy. Hail does not probe metadata over the network.

### Impersonating a trusted person or the bot

A contributor posts text that looks like a ruling, a hold being lifted, or one of the bot's own markers.

- Trust is decided by who the code host says wrote something, never by what the text says.
- Hail's state lives in its database. Its comments and markers are mirrors for people to read, so forging one does not change what Hail believes.
- Model-written text is defanged before posting: mentions and marker-shaped strings are neutralised so that an agent cannot trigger other automation or imitate a command.

### Secrets leaking outward

A model may repeat something it saw; a failing command may print an environment variable.

- Everything Hail posts to a code host passes through one outbound guard that redacts secret-shaped strings and limits length.
- The log of a failed check is redacted before the fixer gets it. Patterns can miss a credential of your CI system that Hail does not know; see [checks.md](checks.md#the-log-of-a-failed-check).
- Secrets are never logged and environment values are never echoed. Logs name a setting, not its value.
- The [log of an agent run](observability.md#the-log-of-an-agent-run) may contain repository content. It is written only under the host root, readable by the worker's account, redacted, and removed after three days by default.

### Merging the wrong commit

A commit is pushed between approval and merge.

- A review binds to a commit SHA, and approval is void when the head moves, with one exception (carry): a clean merge of the base branch whose changed files do not overlap the pull request's, checked mechanically.
- The merge names the head it expects. If the head moved, the merge fails or is refused.
- Branch updates never rewrite history. When Hail brings a pull request branch up to date, or pushes a fixer's commits, it adds commits: a merge of the base into the branch, never a rebase, an amend or a force-push. What was reviewed stays in the branch as it was reviewed.
- The final merge into the base is a different act and follows the configured strategy (`squash`, `merge`, `rebase` or `fast-forward`). With `rebase` the code host replays the reviewed commits onto the base at merge time; that happens after the gate, under the expected-head guard, and never to the pull request branch while it is under review.

### Running up cost or filling the host

Hostile or merely unlucky input makes the loop run long, or makes jobs crash and leave things behind.

- Rounds per pull request are bounded. Token, cost and run budgets stop a thread with one notice.
- Every resource is registered before creation. The janitor removes what crashed jobs left, and a disk budget stops new agent work before the disk is full.
- Rate limits from the code host mean "not now": the job waits. It does not retry in a tight loop.

### Failure of a check

A read fails, times out or returns something ambiguous.

- Consent, holds and review threads fail closed: consent is treated as absent, a hold as present, a thread as unresolved.
- The stop is reported with one notice.

## What Hail does not defend against

- **A compromised host, database or operator account.** Whoever controls these controls the bot. Protecting them is the operator's job.
- **A malicious or careless trusted author.** Trusted means trusted. Choose the allowlist accordingly, and keep branch protection and human review where your risk requires them.
- **A compromised code host or model provider.**
- **Bad code that passes review.** An AI review is not a proof of correctness or security. Hail reduces the chance of an unreviewed merge; it does not make reviewed code safe.
- **Data sent to model providers.** Repository content is sent to whichever model you configure. If that is unacceptable for a repository, use a model you host, or do not serve that repository.
- **Agent escape from the workspace by default.** Out of the box an agent is an ordinary child process with the worker's file-system and network access, minus credentials. `workspace.run_as` runs it and code-running commands as a separate Linux account. Startup checks file-backed secrets, database authentication, writable roots, and requires `/proc/sys/fs/protected_hardlinks` to be `1`. This does not stop network access. The launcher reaps the marked process group before the host accesses or removes its tree; the janitor retries group-access repair before workspace removal. Hail reads tree files without following links, and Git handles symbolic links as entries. Containers and network egress limits remain the operator's choice.
  An agent can clear its marker and start an independent session that Hail cannot reliably close without root; startup reports unowned processes of the agent account and does not kill them because a person may be logged in over SSH.
- **Supply-chain compromise** of agent tools, of Hail's dependencies, or of the repository's own build scripts. Those scripts run as the agent user when `workspace.run_as` is set, and as the worker when it is not.
- **Denial of service** against the webhook endpoint beyond rejecting unverified requests cheaply.

## Reporting

Report vulnerabilities privately, as described in [SECURITY.md](../SECURITY.md). Do not open a public issue.
