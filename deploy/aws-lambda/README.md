# Webhook ingest on AWS Lambda

Project Hail's webhook ingest is one stateless function: verify the signature over the raw bytes, normalise the event, insert a job into Postgres, answer. [`src/deploy/awsLambda.ts`](../../src/deploy/awsLambda.ts) adapts that function to the HTTP event a Lambda function URL or an API Gateway HTTP API delivers. Only ingest runs here. Workers run elsewhere (see [`docs/deployment.md`](../../docs/deployment.md)).

**Status:** the wrapper is implemented and unit-tested with invented events. The ingest function it wraps is not implemented yet (only its contract, `HandleWebhook` in `src/webhook/types.ts`), and nothing here has been deployed to an AWS account.

## What the wrapper does

`createLambdaHandler(handleWebhook, options)` returns an `async (event) => result` function.

| From the event                              | To the ingest request                                             |
| ------------------------------------------- | ----------------------------------------------------------------- |
| `requestContext.http.method`                | `method`, upper-cased                                             |
| `rawPath` (else `requestContext.http.path`) | `path`, with `options.stripPathPrefix` removed                    |
| `headers`                                   | `headers`, names lower-cased                                      |
| `body` with `isBase64Encoded: true`         | `rawBody`: strict base64 decode (malformed input is answered 400) |
| `body` with `isBase64Encoded: false`        | `rawBody`: the string encoded as UTF-8                            |
| no `body`                                   | `rawBody`: empty                                                  |

The answer is returned as `{ statusCode, headers, body, isBase64Encoded: false }` (the ingest response body is text). `statusCode` is always present, so the platform never infers a response.

Refusals made by the wrapper itself, without calling the ingest function:

- **500 `unsupported event`** when the event is not payload format version 2.0. This means the integration is misconfigured (for example an HTTP API integration left on format 1.0).
- **400** when a body flagged as base64 is not valid base64.
- **413** when the body is larger than `options.maxBodyBytes` (default 25 MiB; the platform's own request limit is lower and applies first).
- **500 `internal error`** when the ingest function throws. The error goes to `options.onError`; its text is never in the response.

### Raw bytes and signature verification

The signature is checked over the exact bytes the code host sent. A base64 body decodes to those bytes. A text body arrives as a string the platform already decoded, and the wrapper re-encodes it as UTF-8: this reproduces the original bytes whenever the sender's body was valid UTF-8, which JSON webhook payloads are. If a sender ever posted bytes that are not valid UTF-8 as a text content type, the re-encoded bytes would differ and verification would fail. That direction is safe (the request is rejected, never accepted wrongly), but it would show up as rejected deliveries.

## Entry point

The deployment package contains Hail's compiled `dist/` directory, its production `node_modules`, and one entry file. A sketch of that file, to be completed when the ingest function ships:

```js
// index.mjs  (Lambda handler setting: index.handler; runtime: a Node.js version >= 22.14)
import { createLambdaHandler } from "./dist/deploy/awsLambda.js";

// The framework-free ingest function (HandleWebhook in src/webhook/types.ts),
// built once per execution environment from environment variables. Its
// factory is not implemented yet.
const handleWebhook = undefined;

export const handler = createLambdaHandler(handleWebhook, {
  // stripPathPrefix: "/prod", // only when a named API stage puts a prefix in the path
  onError: (error) =>
    console.error("ingest.error", error instanceof Error ? error.name : "unknown"),
});
```

Configuration comes entirely from environment variables (the whole configuration file can be passed inline; see [`docs/deployment.md`](../../docs/deployment.md#configuration-without-a-file)). Store the webhook secret and the database URL in your secret store and inject them as environment variables; do not put them in the package.

## Choosing the front door

- **Function URL** with auth type `NONE`: the simplest option. The code host cannot sign requests with SigV4, so the URL is public and the webhook signature is the authentication, exactly as on a VM.
- **API Gateway HTTP API** with a Lambda proxy integration and **payload format version 2.0**. Route `POST /webhook/{forge}` (and `GET /health` if you want it) to the function.

Point the code host's webhook at `https://<endpoint>/webhook/<forge>`.

Things to settle in your own account, because they are outside this repository: network access from the function to Postgres, connection pooling for many short-lived execution environments, the function timeout (ingest is a single insert; a few seconds is ample), and concurrency limits.

## Verified against the vendor documentation

Checked on **2026-12-24** against:

- AWS Lambda Developer Guide, "Invoking Lambda function URLs": <https://docs.aws.amazon.com/lambda/latest/dg/urls-invocation.html>
- Amazon API Gateway Developer Guide, "Create AWS Lambda proxy integrations for HTTP APIs in API Gateway": <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html>

What those pages state, and the wrapper relies on:

- Function URL request and response events follow the same schema as API Gateway payload format version 2.0, so one wrapper serves both.
- The 2.0 event carries `version`, `rawPath`, `rawQueryString`, `headers`, `requestContext.http.method`, `requestContext.http.path`, `body` and `isBase64Encoded`.
- In format 2.0 header names are lower-cased (stated for HTTP APIs) and duplicate headers are combined with commas into `headers`. The wrapper lower-cases names itself as well, so it does not depend on this.
- `isBase64Encoded` is true when the body is a binary payload and is base64-encoded.
- With a custom domain API mapping, `rawPath` does not include the mapping value.
- The response is `{ statusCode, headers, body, cookies, isBase64Encoded }`; if `statusCode` is absent the platform infers a 200 JSON response, which is why the wrapper always sets it. Valid status codes are 100 to 599.

**Not verified** (the pages above do not say, and no live account was used):

- Whether `rawPath` includes the stage name for an HTTP API stage other than `$default`. `stripPathPrefix` exists for that case; check one real event before relying on it.
- Which request content types the platform treats as binary. The wrapper handles both encodings, so this affects only the UTF-8 note above.
- Request and response size limits and timeouts of function URLs and HTTP APIs.
- Cookies: format 2.0 moves request cookies into a separate `cookies` array. Webhook deliveries carry none, and the wrapper does not forward that field.
