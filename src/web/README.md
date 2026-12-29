# web

**Responsibility:** the status page and the pure, checked wire format for a snapshot. They read nothing and serve or send nothing.

**Allowed dependencies:** `core` (types and pure helpers) and `util`; Node built-ins and the existing `zod` dependency.

| File                 | What it provides                                                             |
| -------------------- | ---------------------------------------------------------------------------- |
| `statusPage.ts`      | `statusPage`: the page for one snapshot, by repository when asked            |
| `statusPageStyle.ts` | The style, and the `Content-Security-Policy` that allows it and nothing else |
| `wire.ts`            | Strict envelope encoding, size fitting and field-by-field parsing            |
| `signature.ts`       | HMAC-SHA-256 signing and constant-time verification over raw bytes           |
| `receive.ts`         | Ordered signature, parse and freshness checks, plus reader view lookup       |

- The page shows only what is in the snapshot. What may be in it is decided in one place, `src/core/statusSnapshot.ts`.
- Every value goes through `html` of `src/util/html.ts`, which escapes it. No script, no form, no outside address.
- A snapshot older than 10 minutes is marked. One older than an hour, or more than 5 minutes ahead of the clock, says nothing about now, so its entries are not shown.
- An optional receiver arrival time is the page's freshness clock. The source `readAt` remains in the envelope for ordering and remains the page's clock when no arrival time is supplied.
- A wire envelope has schema 1, at most 100 views, and a reader id can occur in only one view. The receiver checks the signature against the unparsed bytes before it parses the bounded JSON. Every object is strict, strings, numbers and lists have fixed limits, and parser errors identify only a fixed reason and field path.
- `encodeEnvelope` refuses JSON over 256 KiB. `fitEnvelope` asks for 50, 25, 10 and then 5 entries per snapshot; its caller must still handle the final size error.
- `receive` returns only status classes, never a parser or signature reason. It refuses an envelope whose facts were read before the stored one, or more than 5 minutes from its own clock in either direction. It does not persist or serve snapshots, authenticate readers, or decide who belongs in a view.

Whoever later serves this page has to authenticate readers and pass only the snapshot for their account id to the page. This module does not provide either service.
