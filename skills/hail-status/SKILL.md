---
name: hail-status
description: Answers questions about pull requests and issues that Hail (Human AI Loop) works on, with the command `hail status`. Use it first, before git or the code host, when somebody asks for status, "where are we?", why something has not merged, what it waits for, whether anything is stuck, whether the worker is alive, how many are working or waiting, what they have to do, or whether a fix landed.
license: See the LICENSE file of Hail
compatibility: Needs the `hail` command and a connection to Hail's Postgres database. In a sandbox without network access the command fails.
---

# Answer questions about Hail

Hail reviews, fixes and merges pull requests, and plans and builds issues that carry its build label. Only `hail status` knows how they stand.

## Ask first, every time

Run one of these for every question, also when you ran it a minute ago:

```sh
hail status --json                              # pull requests and issues, those that need somebody first
hail status octo-org/widgets#12 --json          # one pull request or issue, also a closed one
hail status --repo octo-org/widgets --json      # one repository
```

The list holds open pull requests, unfinished issues, and issues that stopped in the last seven days. For another one, ask by its number.
When `access` is `full`, say once that the reader account of `docs/ask-hail.md` is safer for an assistant.
If the command fails, say so and give its message. Never answer from memory, from an earlier answer, from git or from the code host instead.

## Answer

For one pull request or issue, in this order, the first two lines short enough for a phone:

1. Who must act (`whoActs`) and the cause (`cause`).
2. Since when (`since`), and the command that would move it (`command`), exactly as it stands there.
3. Only when asked: the open conditions (`against`), the reviews, what Hail did.

For more than one, a table: pull request, state, who must act, cause, since when. Take the numbers from `total` and `counts`, never by counting lines; when `shown` is smaller than `total`, say so.

Issues stand in `issues`, with their own `issueTotal` and `issueCounts`. Give them a table of their own with the same columns. `nextLookAt` is when Hail looks again by itself, `pullRequest` the one it opened, `parts` the issues that a big one was split into, and `waitsFor` the part in front. A `command` such as an answer or an approval is written on the issue. `place` is its place in the line when Hail last chose what comes next, and null when it has none yet; `order` is what a person gave it.

| Question                      | Look at                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where are we?                 | the list                                                                                                                                                            |
| Why has it not merged?        | `cause`, then `against`                                                                                                                                             |
| What does it wait for?        | `cause` and `next`                                                                                                                                                  |
| Is anything stuck?            | `state` is `stuck`; also name each entry whose `certainty` is `assumption`                                                                                          |
| What is it doing now?         | `doing`. A tool that runs for long is work, not a hang                                                                                                              |
| Is the worker alive?          | `worker`: say its `note`. `stopped` is normal between scheduled runs; `unknown` means unknown, not dead                                                             |
| How many work, how many wait? | `counts`: `working` against `queued` and `waiting`                                                                                                                  |
| Where is Hail switched off?   | every entry whose `state` is `off`, with `since`, and `refusedOn` when a later attempt to switch it on did not count; `offForLong` says how many have been for long |
| What do you need from me?     | every entry whose `whoActs` is not `nobody`; name the role, you do not know which one the person has                                                                |
| Did my fix land?              | that pull request. Two answers: is the commit on the branch (`head`, and `doneByHail` for a fix by Hail), and is it merged (`state`)                                |

## Keep it true

- `certainty: assumption` means "it looks like". Say it that way.
- A review or a condition with `forThisHead: false` is about an older commit. It says nothing about the present one.
- `against: null` means that nobody looked at the merge conditions yet, not that nothing stands against the merge.
- `mode: shadow` means that Hail changed nothing. Say "would have", never "has".
- Say merged, fixed or fine only when the answer says so, with the time in `readAt`. What stands in `unknown` is unknown: say it when it matters for the question.
- Times are UTC. Give no link and no detail that the answer does not hold.

## Only answer

Never run what stands in `command`, and never comment, merge, push or change a setting for the person. Show the command and let them do it. When there is a `commandNote`, its words are only the defaults: say that the repository may use others.
