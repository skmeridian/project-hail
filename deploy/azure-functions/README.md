# Webhook ingest on Azure Functions

Project Hail's webhook ingest is one stateless function: verify the signature over the raw bytes, normalise the event, insert a job into Postgres, answer. [`src/deploy/azureFunctions.ts`](../../src/deploy/azureFunctions.ts) adapts that function to an HTTP trigger of the Azure Functions **Node.js v4 programming model**. Only ingest runs here. Workers run elsewhere (see [`docs/deployment.md`](../../docs/deployment.md)).

**Status:** the wrapper is implemented and unit-tested with invented requests. The ingest function it wraps is not implemented yet (only its contract, `HandleWebhook` in `src/webhook/types.ts`), and nothing here has been deployed to an Azure subscription.

## What the wrapper does

`createAzureFunctionsHandler(handleWebhook, options)` returns an `async (request, context) => response` function suitable as the `handler` of `app.http(...)`.

| From the v4 `HttpRequest`     | To the ingest request                                            |
| ----------------------------- | ---------------------------------------------------------------- |
| `method`                      | `method`, upper-cased                                            |
| `url`                         | `path`: the URL's path, with `options.stripPathPrefix` removed   |
| `headers` (a fetch `Headers`) | `headers`, names lower-cased                                     |
| `arrayBuffer()`               | `rawBody`: the bytes as delivered; read once, never via `text()` |

The answer is returned as an `HttpResponseInit`: `{ status, headers, body }`, where `body` is a string. `status` is always set.

Refusals made by the wrapper itself, without calling the ingest function:

- **413** when `content-length` declares more than `options.maxBodyBytes` (default 25 MiB), without reading the body, and again after reading if the actual size is over the cap.
- **500 `internal error`** when the ingest function throws, the body cannot be read or the URL cannot be parsed. The error goes to `options.onError`; its text is never in the response.

The wrapper does not import `@azure/functions`. It declares the few members it uses structurally, so Hail keeps no cloud vendor dependency; the deployment package brings that library.

## Entry point

The deployment package contains Hail's compiled `dist/` directory, its production `node_modules`, `@azure/functions`, `host.json`, and one entry file referenced by the `main` field of the package's `package.json`. A sketch, to be completed when the ingest function ships:

```js
// src/functions/ingest.mjs
import { app } from "@azure/functions";
import { createAzureFunctionsHandler } from "../../dist/deploy/azureFunctions.js";

// The framework-free ingest function (HandleWebhook in src/webhook/types.ts),
// built once per worker process from application settings. Its factory is not
// implemented yet.
const handleWebhook = undefined;

const handler = createAzureFunctionsHandler(handleWebhook, {
  stripPathPrefix: "api", // remove this line if host.json sets routePrefix to ""
  onError: (error) =>
    console.error("ingest.error", error instanceof Error ? error.name : "unknown"),
});

app.http("webhook", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "webhook/{forge}",
  handler,
});
app.http("health", { methods: ["GET"], authLevel: "anonymous", route: "health", handler });
```

`authLevel` is `anonymous` because a code host cannot be relied on to send a function key; the webhook signature is the authentication, exactly as on a VM.

By default the platform serves functions under `/api/`, so the webhook URL is `https://<app>/api/webhook/<forge>` and the wrapper strips `api`. To serve `https://<app>/webhook/<forge>` instead, set an empty route prefix in `host.json` and drop `stripPathPrefix`:

```json
{
  "version": "2.0",
  "extensions": {
    "http": {
      "routePrefix": ""
    }
  }
}
```

Configuration comes entirely from application settings, which the platform exposes as environment variables (the whole configuration file can be passed inline; see [`docs/deployment.md`](../../docs/deployment.md#configuration-without-a-file)). Keep the webhook secret and the database URL in your secret store and reference them from application settings; do not put them in the package.

## Verified against the vendor documentation

Checked on **2026-12-24** against:

- "Azure Functions Node.js developer guide": <https://learn.microsoft.com/en-us/azure/azure-functions/functions-reference-node>
- "Azure Functions HTTP trigger": <https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-http-webhook-trigger>

What those pages state, and the wrapper relies on:

- A v4 HTTP function is registered with `app.http(name, { methods, authLevel, route, handler })`; the handler receives `(request, context)` and returns a response object. `route` defaults to the function name.
- `HttpRequest` has `method: string`, `url: string`, `headers: Headers`, `query`, `params`, `body: ReadableStream | null`, and the body methods `arrayBuffer()`, `blob()`, `formData()`, `json()` and `text()`. The body methods can be run only once.
- `HttpResponseInit` has optional `status` (default 200), `headers`, `body` (string, `ArrayBuffer`, typed array view and others), `jsonBody` and `cookies`.
- `authLevel` is one of `anonymous`, `function`, `admin`; `anonymous` needs no key.
- All routes are prefixed with `api` by default; `extensions.http.routePrefix` in `host.json` changes or removes the prefix. The `/admin` and `/runtime` paths are reserved by the host.
- An HTTP-triggered function that does not answer within 230 seconds is timed out by the load balancer. Ingest answers in well under that.
- The v4 model needs `@azure/functions` 4.x and Functions runtime 4.25 or later, on Node.js 22 or 24 (26 listed as preview on Windows).

**Not verified** (no live subscription was used):

- **ES modules.** Hail is compiled as ES modules. The developer guide describes ES module support (a `.mjs` entry file) and labels it a preview feature. The entry file above therefore depends on a feature the vendor calls preview; test it on your plan before relying on it.
- Request size limits of the platform.
- Whether the bytes from `arrayBuffer()` are byte-identical to the wire body for every content type. The model exposes the body as a stream of bytes and the wrapper never decodes it, so nothing in the wrapper can alter them.
- A catch-all route. The sketch registers two explicit routes instead.
