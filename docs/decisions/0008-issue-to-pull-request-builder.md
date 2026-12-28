# 0008. A builder: from an issue to a pull request

- Status: Accepted
- Date: 2026-12-25
- Accepted: 2026-12-28 by the owner

## Context

Project Hail (HAIL: Human AI Loop) acts only on pull requests that already exist. [ADR 0001](0001-name-and-scope.md) names a builder for v0.2: an agent that turns an issue into a pull request. This record decides the rules. The pure decisions are in the tree and nothing calls them. A website, and the roles `plan` and `build`, are planned and are not built.

A builder differs from the fixer in three ways that matter:

- It starts from an issue. On many projects anyone can write one, so the text is less trusted than a pull request by a known author.
- It creates work instead of finishing it. A builder that runs freely fills the review queue faster than people can empty it.
- A wrong start is expensive. A fix can be small and wrong. A build is usually large and wrong.

Repositories choose their own mix of stages. Some want the whole process, and some want only a builder and a fixer with a person merging.

## Decision

### Who may start a build

- An issue is opted in only by the build label (default `bot:build`), set by a maintainer. It is never the label that opts a pull request in, and the two must differ. Building is off until a repository switches it on.
- Only a maintainer's label counts. An operator counts as a maintainer. Who applied the label is read from the code host, by account id. If that cannot be read, or anybody else set the label, nothing starts. There is no command in place of the label.
- Consent is read again before the agent starts, before the push and before the pull request is created. Removing the label stops the build at the next of these points.
- The issue's author needs no role. The opt-in covers the text as it stood then. If the title or the description is edited afterwards by anyone who is not a maintainer, the build stops and asks for a new opt-in. An edit at the same time does not. If who made a later edit cannot be read, the build stops for a new opt-in too.
- The maintainer's opt-in of a parent covers the child issues a split creates. The host records that maintainer as who opted each part in.

### Issue text is data

- The title, description and comments go into the prompt only inside quoted data blocks, with a length limit and a note of what was cut.
- Instructions come from two places: the prompt template, and what maintainers wrote. A maintainer's text counts only when that maintainer was also its last editor.
- The builder has the write profile inside its own workspace, no code-host credentials and no ambient environment, like the fixer. It needs the strongest enforcement of all roles, because its input is the least trusted. A runner that can only be asked to behave (`prompt-only`) is refused.
- Issue text never reaches a branch name, a commit message, a shell command or a path. The branch name is built from the issue number.

### Plan first, with a size limit

The first model call is read-only and cheap. It returns a plan: what will change, which files, which test will prove it, an estimate of the changed lines, and any question that stops the work.

The host then decides by rule. Those rules are pure, and nothing calls them yet.

| The plan says                                                                                                                          | The host does                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| It fits within a share of `limits.pr` (default half, taken to three decimal places)                                                    | Starts the build, unless a person must approve the plan. The rest of the limit is room for fixes.                                                                                                              |
| It is larger                                                                                                                           | By default, splits it into linked child issues and builds them in order, each after the previous one is merged. A part is never split again. The repository can ask a person first, or only propose the parts. |
| It is unclear or contradicts itself, it needs money, art or another approval the repository's rules demand, or the plan has a question | Posts a question and waits. This is always a question. It is not a setting.                                                                                                                                    |
| It touches a protected or risky path                                                                                                   | Stops with a notice. An unreadable answer about protected paths stops too.                                                                                                                                     |

No approval of the plan by default. A repository can require it for every plan that fits, or only when the issue carries one of a list of labels. Approval does not replace a split: a plan that is too big is still split, asked about or only proposed.

A split needs at least two parts and at most `build.max_parts` (default 5). Each part must fit in the same share. A part that is still too large is a question, never another split. The host keeps a part's issue open until its pull request has merged, and the next part waits while that issue is open. A split posts a comment unless `build.split_notice` is `none`. Asking a person always asks, whatever that notice is.

An estimate can be wrong, so the host measures the real diff before the push. A build over the limit is not pushed. The work is preserved, and one notice says so.

### Creating the pull request

1. The agent commits in its workspace and hands back one result block. It never pushes.
2. The host checks the diff: size, protected paths, deleted tests, the secret scan, and the repository's own check commands.
3. The host proves the test. It must fail on the base commit and pass on the new one. A builder's word that a test exists is not evidence.
4. The host pushes a new branch. It refuses to push to the default branch or to any protected branch, and refuses when it cannot read which branches are protected.
5. The host creates the pull request, as a draft or ready for review. Which of the two is the open question on drafts below. The title and description come from a host template. The agent's summary is included as quoted text through the outbound guard.
6. The host links the issue in the description only. Commit messages carry no closing keyword.
7. The host records the pull request against the issue **before** it creates it, so a crash cannot create two.

The pull request then enters whichever process the repository uses, by the normal route. The builder gets no exception:

- **Consent is visible.** The host puts the pull request's own opt-in label on it, so that people can see the consent and remove it. Removing the label stops Hail on that pull request, as on any other. A label set by Hail itself is no proof of consent, so the host also records which maintainer opted the issue in. Both must hold.
- **The builder is the author.** With the internal review on, `review.distinct_from_fixer` decides whether the agent that built the change may also review it, exactly as it does for the fixer: `require` (never), `prefer` (only when no other agent can run) or `off`.
- **With reviews off,** a person merges, unless the operator has allowed unreviewed merging.

### The result hand-off

One result block, validated by a schema, as for every other role. It holds the outcome (`built`, `blocked`, `too-large`), a summary, the tests that prove the change, and what was left out. No valid block means that the build did not happen. An exit code is never read as success.

### One at a time, and not too many

- One builder per issue. The issue is a thread with its own key, and the queue already allows one job in flight per thread. The key must not collide with a pull request's: some code hosts number issues and pull requests separately.
- One build at a time per repository, and a limit on open pull requests that Hail created (default `build.max_open_prs` of 3), counting builds in flight. At the limit, an opted-in issue waits. If the count cannot be read, nothing starts. One build runs at a time even when that limit would allow another.
- A second opt-in of an issue that already has an open pull request does nothing and says so.

### Which issue is next

A person's manual order comes first. Each issue may be marked next, given a position, or marked not now. A later website writes that order. It is not built. Then the top label, then the priority labels in the configured order (default `P0`, `P1`, `P2`, `P3`), then the bug label, then the longest waiting, which is when the maintainer set the build label, then the issue number. A label counts only when a maintainer applied it. An issue that waits for another open issue is not startable, and the reason names that issue. A wait that goes in a circle is not startable and does not hang the ordering.

### Budgets and notices

- A build has its own budget and its own time limit, reserved before the agent starts. Repository and installation budgets apply on top.
- At most two attempts per opt-in. An attempt that ends without a result counts.
- What the build spent is added to the pull request it created, so that the cost of a change is visible in one place.
- Each stop posts one notice on the issue: what stopped, why, and what a person can do.

### What is coded and what needs a model

| Coded                                                                                                                                          | A model                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Consent, trust, quoting, the size decision, the branch, all checks, the test proof, the push, the pull request text, linking, notices, budgets | The plan, and the change |

The order of opted-in issues, and whether a plan is built, held for approval, split, asked about or only proposed, are coded too. Nothing calls these rules yet.

### Other code hosts

| Code host      | Issues                                           | Opt-in                                         | Open point                                                                                                               |
| -------------- | ------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| GitHub         | Yes. One number sequence with pull requests.     | Label, with who applied it.                    | None known. The adapter needs issue reads, the issue events and pull request creation.                                   |
| GitLab         | Yes. Issues have their own number sequence.      | Label, with who applied it.                    | The thread key must say "issue". Who applied a label has to be checked against the vendor's documentation.               |
| Gitea, Forgejo | Yes. Pull requests share the issue routes.       | Label, from the timeline.                      | Same work as GitHub.                                                                                                     |
| Azure DevOps   | No issues in the repository. Work items instead. | A tag or a state on the work item.             | Work items belong to a project, not to a repository, so the repository must be named in configuration.                   |
| Bitbucket      | Not addressed by the adapter.                    | Command only, where there is an issue tracker. | Teams often keep issues in a separate product. That would be a separate source of issues, not part of the first version. |

"Where issues come from" is therefore an interface of its own, with a capability per code host. A repository that switches the builder on where the capability is missing fails to load.

### The smallest first version

GitHub only, one repository, off until that repository switches it on:

- opt-in by a maintainer's label;
- plan, then build, for issues that fit; a larger one is split into linked child issues by default, and a part is never split again;
- the order above, including a wait for the previous part;
- one build at a time for each repository, and at most three open pull requests Hail created;
- a pull request that carries the opt-in label and enters the repository's process, as a draft or not according to the open question on drafts;
- its own budget, two attempts, one notice for each stop.

The rules for the opt-in, the order, the cap and the split are pure functions. Nothing calls them. Not in this version yet: creating the child issues, creating the pull request, choosing work across repositories, and any other code host.

### Planned, and not built

One read-only status source for issues and pull requests. A website to look at that status, to change the settings this record checks, and to change the manual order. The roles `plan` and `build`, each with its own agent, model and effort. None of these exist.

## Consequences

- The pull request loop needs no new stage. The builder ends where the loop begins, so every combination of stages works after it.
- New parts are needed: an issue thread key, issue events, an issue source per code host, pull request creation in the code-host interface, a result schema, two prompts and a limit on open work. The bot's account needs permission to read and comment on issues.
- The plan costs one extra model call for every issue. It is meant to save the much larger cost of building the wrong thing.
- A repository that runs only a builder and a fixer has no independent check except its tests and the person who merges. The test proof is there for that case, and so is the draft state if the open question on drafts is answered as recommended.
- The settings under `build` are accepted and nothing acts on them. No command mentions a builder. The roles `plan` and `build` are not roles yet, and the website is not built.

## Questions still open

1. Should the pull request start as a draft that a person marks ready, or enter the process at once? Recommended: at once where a review is required, and wait as a draft where none is.
2. Must every build bring a test that fails without it? Recommended: yes, with an exception for documentation.
3. Which source of issues comes second, after GitHub?
