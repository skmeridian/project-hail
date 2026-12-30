# web

**Responsibility:** the status page and checked snapshot wire format, platform-independent website request handler, and pure silence alert rule. The handler uses ports for storage or a direct read, GitHub OAuth HTTP, time, and logs.

**Allowed dependencies:** `core` (types and pure helpers) and `util`; Node built-ins and the existing `zod` dependency.

| File                 | What it provides                                                              |
| -------------------- | ----------------------------------------------------------------------------- |
| `statusPage.ts`      | `statusPage`: the page for one snapshot, by repository when asked             |
| `itemPage.ts`        | `itemPage`: the page of one issue or pull request, with what was run for it   |
| `healthPage.ts`      | `healthPage`: the plain account of worker and shared health facts             |
| `statusText.ts`      | `statusText`: the same as plain text for an AI, at most 32 KiB, no commands   |
| `copyPage.ts`        | The page that shows this text for copying                                     |
| `mcp.ts`             | One question of a chat app in, one answer out; it only reads                  |
| `appSignin.ts`       | The rules of the sign-in for chat apps: register, consent, code, tokens       |
| `appRoutes.ts`       | The addresses that chat apps use, on top of the two above                     |
| `pageParts.ts`       | The words and rows that status, health and item pages share                   |
| `statusPageStyle.ts` | The style, and the `Content-Security-Policy` that allows it and nothing else  |
| `wire.ts`            | Strict envelope encoding, size fitting and field-by-field parsing             |
| `settingWords.ts`    | Plain words for every setting, value and source                               |
| `settingsPage.ts`    | `settingsPage`: the website settings overview                                 |
| `settingForm.ts`     | `settingForm` and `readForm`: setting controls and bounded form parsing       |
| `settingRoutes.ts`   | The addresses where people change settings, and who may use them              |
| `changeHistory.ts`   | What people asked for, read back, and what takes it back                      |
| `historyPage.ts`     | "Earlier changes": the last 30 days, what became of each, and undo            |
| `changePage.ts`      | "What changes": the last page before a change is sent                         |
| `changeDraft.ts`     | What a person saw and asks for, signed, between looking and confirming        |
| `changeAnswer.ts`    | Strict, bounded answer format for opaque signed website changes               |
| `signature.ts`       | HMAC-SHA-256 signing and constant-time verification over raw bytes            |
| `changeMessage.ts`   | Ed25519 verification of exact, bounded website change messages before parsing |
| `receive.ts`         | Ordered signature, parse and freshness checks, plus reader view lookup        |
| `site.ts`            | HTTP-independent website routes, session checks, report receipt and rendering |
| `localServer.ts`     | Plain HTTP in front of `site.ts` for `hail site`; one host, no request body   |
| `silence.ts`         | When a mail is due because reports stopped or came back, and its text         |

- The page shows only what is in the snapshot. What may be in it is decided in one place, `src/core/statusSnapshot.ts`.
- Every value goes through `html` of `src/util/html.ts`, which escapes it. No script and no outside address. A form leads only to this site.
- A snapshot older than 10 minutes is marked. One older than an hour, or more than 5 minutes ahead of the clock, says nothing about now, so its entries are not shown.
- An optional receiver arrival time is the page's freshness clock. The source `readAt` remains in the envelope for ordering and remains the page's clock when no arrival time is supplied.
- A wire envelope has schema 1, at most 100 views, and a reader id can occur in only one view. The receiver checks the signature against the unparsed bytes before it parses the bounded JSON. Every object is strict, strings, numbers and lists have fixed limits, and parser errors identify only a fixed reason and field path.
- `encodeEnvelope` refuses JSON over 256 KiB. `fitEnvelope` first reduces runs per entry (10, 3, then 0), then entries, so the worker state and counts still arrive.
- The optional `changes` block is strictly checked and defaults to null for older Hail reports. It is transport metadata only; status, health and AI text use snapshots and never include it.
- `receive` returns only status classes, never a parser or signature reason. It refuses an envelope whose facts were read before the stored one, or more than 5 minutes from its own clock in either direction. It does not persist or serve snapshots, authenticate readers, or decide who belongs in a view.

`site.ts` authenticates GitHub sessions and asks `viewFor` for the account on every page request. What it shows comes from the last report (`transact`, at Cloudflare) or straight from the database (`read`, `hail site`); without `transact` it takes no reports. The Cloudflare adapter lives in `deploy/cloudflare` and owns the durable report store. It has not been uploaded to Cloudflare.

`silence.ts` counts only accepted reports. The Cloudflare adapter keeps its times and mail count apart from the report, so report expiry does not stop a silence alert. Mail runs in the Durable Object alarm and never delays the report response.

After a report is stored, `site.ts` gives its change outcomes to the store before asking for waiting messages. The Durable Object records final states only from `waiting`; rows are offered only during their first hour and retained for 30 days.

Conditions for that service:

- The platform adapter limits the body while it reads it; `receive` sees only a complete one.
- "Newer than the stored one" and storing it are one step, or two reports that arrive together can store the older one last.
- Account ids are numbers without the name of their code host, and an envelope does not name its installation. One receiver serves one installation, and people sign in with GitHub only.
