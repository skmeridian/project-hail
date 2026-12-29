# 0008. A builder: from an issue to a pull request

- Status: Proposed
- Date: 2026-12-25

## Context

Project Hail (HAIL: Human AI Loop) acts only on pull requests that already exist. [ADR 0001](0001-name-and-scope.md) names a builder for v0.2: an agent that turns an issue into a pull request. **None of it exists.** This record proposes the rules it would follow, so that the scope can be decided before anything is written.

A builder differs from the fixer in three ways that matter:

- It starts from an issue. On many projects anyone can write one, so the text is less trusted than a pull request by a known author.
- It creates work instead of finishing it. A builder that runs freely fills the review queue faster than people can empty it.
- A wrong start is expensive. A fix can be small and wrong. A build is usually large and wrong.

Repositories choose their own mix of stages. Some want the whole process, and some want only a builder and a fixer with a person merging.

## Decision

### Who may start a build

- An issue is opted in by its own label (proposed: `bot:build`), never by the label that opts a pull request in. The builder is off by default for every repository.
- Only a maintainer may opt an issue in. Who applied the label is read from the code host, by account id. Where the code host cannot say who applied it, a maintainer gives a command in a comment instead. If neither can be established, nothing starts.
- Consent is read again before the agent starts, before the push and before the pull request is created. Removing the label stops the build at the next of these points.
- The issue's author needs no role. The opt-in says "build this", and it covers the text as it stood then. If the title or the description is edited afterwards by anyone who is not a maintainer, the build stops and asks for a new opt-in.

### Issue text is data

- The title, description and comments go into the prompt only inside quoted data blocks, with a length limit and a note of what was cut.
- Instructions come from two places: the prompt template, and what maintainers wrote. A maintainer's text counts only when that maintainer was also its last editor.
- The builder has the write profile inside its own workspace, no code-host credentials and no ambient environment, like the fixer. It needs the strongest enforcement of all roles, because its input is the least trusted. A runner that can only be asked to behave (`prompt-only`) is refused.
- Issue text never reaches a branch name, a commit message, a shell command or a path. The branch name is built from the issue number.

### Plan first, with a size limit

The first model call is read-only and cheap. It returns a plan: what will change, which files, which test will prove it, an estimate of the changed lines, and any question that stops the work.

The host then decides by rule:

| The plan says                                          | The host does                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| It fits within a share of `limits.pr` (proposed: half) | Starts the build. The other half is room for fixes.                                              |
| It is larger                                           | Posts the plan's proposed parts on the issue, and stops. A person creates and opts in each part. |
| It has a question                                      | Posts the question on the issue and waits, with an expiry.                                       |
| It touches a protected or risky path                   | Stops with a notice.                                                                             |

An estimate can be wrong, so the host measures the real diff before the push. A build over the limit is not pushed. The work is preserved, and one notice says so.

### Creating the pull request

1. The agent commits in its workspace and hands back one result block. It never pushes.
2. The host checks the diff: size, protected paths, deleted tests, the secret scan, and the repository's own check commands.
3. The host proves the test. It must fail on the base commit and pass on the new one. A builder's word that a test exists is not evidence.
4. The host pushes a new branch. It refuses to push to the default branch or to any protected branch, and refuses when it cannot read which branches are protected.
5. The host creates the pull request, as a draft or ready for review. Which of the two is question 5 below. The title and description come from a host template. The agent's summary is included as quoted text through the outbound guard.
6. The host links the issue in the description only. Commit messages carry no closing keyword.
7. The host records the pull request against the issue **before** it creates it, so a crash cannot create two.

The pull request then enters whichever process the repository uses, by the normal route. The builder gets no exception:

- **Consent is visible.** The host puts the pull request's own opt-in label on it, so that people can see the consent and remove it. Removing the label stops Hail on that pull request, as on any other. A label set by Hail itself is no proof of consent, so the host also records which maintainer opted the issue in. Both must hold.
- **The builder is the author.** With the internal review on, `review.distinct_from_fixer` decides whether the agent that built the change may also review it, exactly as it does for the fixer: `require` (never), `prefer` (only when no other agent can run) or `off`. Today the setting is only on or off; the three values are proposed in a pull request of their own.
- **With reviews off,** a person merges, unless the operator has allowed unreviewed merging.

### The result hand-off

One result block, validated by a schema, as for every other role. It holds the outcome (`built`, `blocked`, `too-large`), a summary, the tests that prove the change, and what was left out. No valid block means that the build did not happen. An exit code is never read as success.

### One at a time, and not too many

- One builder per issue. The issue is a thread with its own key, and the queue already allows one job in flight per thread. The key must not collide with a pull request's: some code hosts number issues and pull requests separately.
- A limit on open pull requests that Hail created, per repository (proposed: 3), counting builds in flight. At the limit, an opted-in issue waits. If the count cannot be read, nothing starts.
- A second opt-in of an issue that already has an open pull request does nothing and says so.
- Each new opt-in label time after a finished or stopped build starts a new round; its round number is stored, appears in the branch and (from round 2) in the marker, and starts fresh attempts and failures, while earlier pull request numbers remain in row history for notices. A pull request from an earlier round is not the pull request for the current issue build.
- When a deleted row is recreated, its first round is one above the highest matching round found in host branch names or markers on pull requests authored by Hail; unread host evidence means wait.

### Budgets and notices

- A build has its own budget and its own time limit, reserved before the agent starts. Repository and installation budgets apply on top.
- At most two attempts per opt-in. An attempt that ends without a result counts.
- What the build spent is added to the pull request it created, so that the cost of a change is visible in one place.
- Each stop posts one notice on the issue: what stopped, why, and what a person can do.
- An outsider's edit followed by an exact restoration counts as unchanged: the approved text is what the builder builds.

### What is coded and what needs a model

| Coded                                                                                                                                          | A model                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Consent, trust, quoting, the size decision, the branch, all checks, the test proof, the push, the pull request text, linking, notices, budgets | The plan, and the change |

### Other code hosts

| Code host      | Issues                                           | Opt-in                                         | Open point                                                                                                               |
| -------------- | ------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| GitHub         | Yes. One number sequence with pull requests.     | Label, with who applied it.                    | None known. The adapter needs issue reads, the issue events and pull request creation.                                   |
| GitLab         | Yes. Issues have their own number sequence.      | Label or command.                              | The thread key must say "issue". Who applied a label has to be checked against the vendor's documentation.               |
| Gitea, Forgejo | Yes. Pull requests share the issue routes.       | Label, from the timeline.                      | Same work as GitHub.                                                                                                     |
| Azure DevOps   | No issues in the repository. Work items instead. | A tag or a state on the work item.             | Work items belong to a project, not to a repository, so the repository must be named in configuration.                   |
| Bitbucket      | Not addressed by the adapter.                    | Command only, where there is an issue tracker. | Teams often keep issues in a separate product. That would be a separate source of issues, not part of the first version. |

"Where issues come from" is therefore an interface of its own, with a capability per code host. A repository that switches the builder on where the capability is missing fails to load.

### The smallest first version

GitHub only, one repository, off by default:

- opt-in by label from a maintainer;
- plan, then build, for issues that fit; a larger one gets its plan posted and stops;
- one build at a time for each repository;
- a pull request that carries the opt-in label and enters the repository's process, as a draft or not according to question 5;
- its own budget, two attempts, one notice for each stop.

Not in it: creating the split parts, choosing which issue to work on, several builds at once, following dependencies between issues, and any other code host. Choosing work belongs to the orchestrator (v0.3).

## Consequences

- The pull request loop needs no new stage. The builder ends where the loop begins, so every combination of stages works after it.
- New parts are needed: an issue thread key, issue events, an issue source per code host, pull request creation in the code-host interface, a result schema, two prompts and a limit on open work. The bot's account needs permission to read and comment on issues.
- The plan costs one extra model call for every issue. It is meant to save the much larger cost of building the wrong thing.
- A repository that runs only a builder and a fixer has no independent check except its tests and the person who merges. The test proof is there for that case, and so is the draft state if question 5 is answered as recommended.
- Until this is accepted and built, no configuration key and no command mentions a builder.

## Questions for the owner

1. Is a builder wanted next, or should the v0.1 loop run on real repositories first? Recommended: the loop first, because the builder feeds it.
2. Who may opt an issue in: maintainers only, or also contributors? Recommended: maintainers only.
3. Should a person approve the plan before the build starts? Recommended: not for work that fits the limit, with a setting to require it.
4. When the work is too large, should Hail create the smaller issues itself? Recommended: no, only propose them.
5. Should the pull request start as a draft that a person marks ready, or enter the process at once? Recommended: at once where a review is required, and wait as a draft where none is.
6. How many open pull requests may Hail have created in one repository? Recommended: 3 to start.
7. Must every build bring a test that fails without it? Recommended: yes, with an exception for documentation.
8. Which source of issues comes second, after GitHub?
