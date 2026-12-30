# From an issue to a pull request

Hail can take an issue, plan the change, build it and open the pull request. From there the pull request goes through the same review, fixes and gate as any other. [ADR 0008](decisions/0008-issue-to-pull-request-builder.md) has the reasons.

**This is new.** It is tested with an invented code host, invented agents and a real database. It has not built anything on the real GitHub. [status.md](status.md) says what was run where.

## Switch it on

```yaml
repos:
  octo-org/practice:
    forge: main
    mode: live
    build:
      enabled: true
```

Every setting has a default, listed under [`build`](configuration.md#build). Create the label `bot:build` in the repository. Hail needs the permissions in [the setup guide](setup.md#building-from-issues).

Issues that carry the label already are taken in as well, under the same rules: set by a maintainer, and not edited by anybody else since. Take the label off first where you do not want that. They are built one after the other.

The status page and `hail status` show the place of an issue in that line, as it was when Hail last chose what comes next.

In shadow mode Hail only looks at labelled issues and logs what it would do. No model is called.

## Start one

A maintainer puts the label `bot:build` on an issue. Nobody else can start a build: a label by any other account counts for nothing. Hail finds the issue through the webhook, or by asking for the list.

The text counts as it stood when the label was set. When somebody who is not a maintainer edits it afterwards, Hail waits until a maintainer takes the label off and sets it again, or the approved text is back.

A maintainer who wants something else changes the title or the description: Hail then plans again. Comments are read when a plan is made. One that is written during or after that changes nothing by itself, unless it starts with one of the commands below.

## What happens

1. **Waiting.** One build runs at a time in a repository, and at most `build.max_open_prs` pull requests of Hail are open. The order is: the top label, `P0` to `P3`, bugs, then the longest waiting.
2. **Planning.** An agent that can only read says what changes, in which files, which test proves it and how large it is. Hail decides by rule what comes next: build, split, ask, or stop.
3. **Building.** An agent works in a checkout of its own, without access to the code host. Hail then checks size, protected paths and secrets, runs the checks of the repository, and looks for a test that fails without the change and passes with it.
4. **Pull request.** Hail pushes a new branch and opens the pull request. It closes the issue when it merges, unless something was left out.
5. **Review, fixes, merge.** As for every pull request. Hail follows it until it is merged or closed.

An issue that is too large is split into linked issues, built in order. Each waits until the one before it is merged. `build.oversized` can ask first instead, or only propose the parts.

## When Hail asks

Write the answer as a comment on the issue. The command stands at the start of a line, and only a maintainer's counts.

| Command                | Meaning                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `bot:answer <text>`    | Answers the open question. Hail plans again with it.                                     |
| `bot:approve`          | Approves the plan, while the issue has had only one.                                     |
| `bot:approve <number>` | Approves the plan with this number. Needed as soon as there has been more than one plan. |

Hail asks when an issue is unclear or contradicts itself, when `build.ask_first` names what the plan touches, and when `build.plan_approval` says that a plan needs approval.

## Stop one

Take the label off. Hail stops at the next safe point and ends a running agent. Once the pull request is open it goes on by itself: use its own label or `bot:off` there, or close it.

A new label on an issue whose build has ended starts a new round.

Every stop leaves one comment on the issue with what stopped, why, and what you can do.

## Stop everything

- **At once, in one repository:** set `mode: shadow` or `mode: off` and save the file. The worker reads it before every write and ends a running agent within about 10 seconds. An open pull request stays as it is and nothing is written on it. With `mode: live` again, Hail goes on from what it has stored.
- **No new builds:** set `build.enabled: false` and restart the worker. What already has a branch is still brought to its end: Hail follows an open pull request and says what became of it.

## When it is slow

A look at an issue may start an agent, so it takes a turn among the reviews, fixes and builds. When one of those is running, a short look waits for it too, for example the one that says that somebody else changed the branch. Nothing is lost by that: each look reads everything anew. It is not a kind of job of its own, because a worker with `jobs.concurrency: 1`, which small machines need, would run it after the others all the same.

A finished build that is on hold, or whose issue somebody marked "not now", still counts as one of `build.max_open_prs`. With as many of those as the limit, nothing new is built until a person changes one.

## When the pull request waits for you

- **Something needs a person:** money, art or another matter from `build.ask_first` that no approval of the plan covered. The pull request opens on hold.
- **The build is not proven:** see [what the checks prove about a build](checks.md#what-the-checks-prove-about-a-build).
- **Somebody else changed the branch:** see [consent](consent.md).

## What it costs

Planning is one run of an agent. Building is one, plus up to `build.corrections` more when checks fail. `build.attempts` limits how often it starts again. These runs count in the budget of the issue, and then in the budget of the pull request, so a budget that was made for reviews alone may be too small.
