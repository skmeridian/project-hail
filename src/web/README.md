# web

**Responsibility:** the status page. It turns one status snapshot into a whole HTML document. Pure: it reads nothing and serves nothing, and no command shows it yet.

**Allowed dependencies:** `core` (types) and `util`.

| File                 | What it provides                                                             |
| -------------------- | ---------------------------------------------------------------------------- |
| `statusPage.ts`      | `statusPage`: the page for one snapshot, by repository when asked            |
| `statusPageStyle.ts` | The style, and the `Content-Security-Policy` that allows it and nothing else |

- The page shows only what is in the snapshot. What may be in it is decided in one place, `src/core/statusSnapshot.ts`.
- Every value goes through `html` of `src/util/html.ts`, which escapes it. No script, no form, no outside address.
- A snapshot older than 10 minutes is marked. One older than an hour, or more than 5 minutes ahead of the clock, says nothing about now, so its entries are not shown.

Whoever serves this page has to do two things first: ask for a sign-in, because names of private repositories are on it, and check a snapshot that came over a network field by field.
