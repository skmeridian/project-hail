# deploy

**Responsibility:** thin, dependency-free adapters that let the same code run in different deployment shapes: the AWS Lambda and Azure Functions wrappers around the framework-free webhook ingest function, and the container health check. Manifests and instructions that use them are in [`deploy/`](../../deploy/README.md) and [`docs/deployment.md`](../../docs/deployment.md).

**Allowed dependencies:** `src/webhook` (types only), `src/util`. Nothing here imports a cloud vendor library; platform shapes are declared structurally.

**Rules:**

- A wrapper maps a platform event to `{ method, path, headers, rawBody }`, calls the ingest function once and maps the answer back. It decides nothing and holds no state.
- The body bytes reach the ingest function exactly as received, because the signature is verified over them.
- The body size cap holds while reading, not only after: a declared oversize is refused unread, and a streamed body is cut off at the cap.
- A wrapper-made response (unsupported event, oversize body, thrown error) carries a fixed message and never error text.

| File                 | What it is                                                              |
| -------------------- | ----------------------------------------------------------------------- |
| `types.ts`           | Options shared by the wrappers (prefix stripping, body cap, error sink) |
| `shared.ts`          | Pure helpers: header and path normalisation, wrapper-made responses     |
| `awsLambda.ts`       | Lambda function URL / API Gateway HTTP API (payload format 2.0) wrapper |
| `azureFunctions.ts`  | Azure Functions Node.js v4 HTTP trigger wrapper                         |
| `healthcheck.ts`     | Container health decision and the HTTP probe behind an interface        |
| `healthcheckMain.ts` | Process entry point for the Dockerfile `HEALTHCHECK`                    |

Status: the wrappers and the health check are implemented and unit-tested. The ingest function they wrap (`createWebhookHandler` in `src/webhook`) exists; nothing composes the two yet, because no `hail` command builds the handler and there is no Postgres job store for it to write to.
