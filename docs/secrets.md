# Secrets

Project Hail keeps every credential it uses in one place. Hail needs several: a token or app key for each code host, a webhook secret for each, an API key for each runner that pays by key, the database URL, and credentials for any metrics or log exporter. All of them are declared once, in the `secrets:` section of the configuration, and resolved through one component, the `SecretResolver` in [`src/secrets`](../src/secrets/README.md).

**Status.** The resolver, the providers and the audit are implemented and tested. The commands resolve secrets from `env`, `file` and `exec` sources. The providers that need the network are not connected to any command, and the `hail secrets` commands described below do not exist yet. The HTTP-API providers are **experimental**: they were written from the vendors' published API documentation and tested against scripted responses, and nobody has yet run them against a live service.

## The rules

1. **One declaration, one resolver.** A secret is declared under `secrets:` and used elsewhere as `${secret:NAME}`. No part of Hail reads a credential from the environment, a file or a vault on its own.
2. **No inline secrets.** A configuration value that looks like a credential is an error at load. So is a reference to a name that is not declared.
3. **Values are wrapped.** A resolved value is a `Secret` object that prints as `[REDACTED:secret]` when it is converted to a string, serialised as JSON, inspected or placed in an error message. The raw value is obtained only by calling `reveal()` at the point of use.
4. **Values are registered for redaction.** Every resolved value, and every access token a provider obtains on the way, is handed to the redactor before any caller sees it, so it is removed from logs, transcripts, notices and pull request text even if it has no recognisable shape.
5. **Memory only.** Values are cached in memory for a limited time and are never written to disk.
6. **Nothing reaches an agent by accident.** A secret enters a child process's environment only when that runner's authentication settings name it.
7. **Reports carry names, never values.** Errors, statuses and command output contain secret names, sources and configuration paths only. A provider's response body, a file's contents and a command's output or arguments are never quoted.

## Declaring secrets

```yaml
secrets:
  # Short form: a source URI.
  forge_token: env:HAIL_FORGE_TOKEN

  # Long form: a source plus options.
  webhook_secret:
    source: file:/run/secrets/webhook
    ttl: 10m

  model_key:
    source: exec:password-manager
    command: ["pm", "read", "hail/model-key"]
    pass_env: ["PM_SESSION"]
    timeout: 10s

  db_password: vault:kv/hail/database#password

forges:
  main:
    token: ${secret:forge_token}
    webhook_secret: ${secret:webhook_secret}

database:
  url: postgres://hail:${secret:db_password}@db.example.net:5432/hail
```

A name starts with a letter and may contain letters, digits, `_`, `.` and `-`. Unknown keys in a declaration are rejected.

| Key        | Applies to | Meaning                                                                                |
| ---------- | ---------- | -------------------------------------------------------------------------------------- |
| `source`   | all        | Where the secret lives: `scheme:locator`. Required.                                    |
| `ttl`      | all        | How long the value is served from memory before it is resolved again. Default `5m`.    |
| `command`  | `exec`     | The program and its arguments, as an array. Required for `exec`.                       |
| `pass_env` | `exec`     | Names of environment variables the command may inherit in addition to the minimal set. |
| `timeout`  | `exec`     | How long the command may run. Default `30s`.                                           |

A value that contains a reference is itself treated as a secret: the database URL above is expanded into a single `Secret`, not into a plain string.

## Providers

| Scheme     | Source form                                                       | Reads from                                 | Status       |
| ---------- | ----------------------------------------------------------------- | ------------------------------------------ | ------------ |
| `env`      | `env:NAME`                                                        | An environment variable                    | Supported    |
| `file`     | `file:/absolute/path` or `file:///absolute/path`                  | A file, such as a mounted container secret | Supported    |
| `exec`     | `exec:<label>` plus a `command` array                             | The standard output of a command           | Supported    |
| `vault`    | `vault:<mount>/<path>[?version=N]#<field>`                        | HashiCorp Vault, KV version 2              | Experimental |
| `aws-sm`   | `aws-sm:<name-or-arn>[#<json-field>]`                             | AWS Secrets Manager                        | Experimental |
| `aws-ssm`  | `aws-ssm:<parameter-name-or-arn>`                                 | AWS Systems Manager Parameter Store        | Experimental |
| `azure-kv` | `azure-kv:<vault>/<secret>[/<version>]`                           | Azure Key Vault                            | Experimental |
| `gcp-sm`   | `gcp-sm:projects/<project>/secrets/<secret>[/versions/<version>]` | Google Secret Manager                      | Experimental |

No vendor SDK is used. The HTTP providers call the services' REST APIs through an injected `fetch`, refuse redirects, and time out after 15 seconds.

### `env`

Reads one environment variable. An unset or empty variable is "not found". On Windows the name is matched without regard to case.

### `file`

Reads a file by absolute path; a relative path is refused, so a secret's location never depends on the working directory. One trailing line ending (LF or CRLF) is removed and nothing else is changed. A file larger than 64 KiB is refused.

### `exec`

Runs an operator-configured command and uses its standard output, minus one trailing line ending. This covers any vault client or password manager that has a command line.

- The command is an argument array and is started directly. No shell is involved, so nothing in an argument is ever interpreted. On Windows the command must therefore be a real executable; to run a `.cmd` or `.bat` script, name the interpreter as the command.
- The command receives a minimal environment (`PATH`, `PATHEXT`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `TEMP`, `TMP`, `TMPDIR`) plus the variables named in `pass_env`. It does not inherit Hail's other secrets.
- Standard error is discarded. A non-zero exit, a timeout or empty output is a failure, reported by exit code only.
- Reports show the label after `exec:`, never the arguments.

### `vault` (experimental)

Reads one field of a secret in a KV version 2 engine. The first path segment is the mount.

- Request: `GET {address}/v1/{mount}/data/{path}` with the token in `X-Vault-Token` and, when configured, the namespace in `X-Vault-Namespace`. The value is `data.data[field]` and must be a string.
- The address must use `https` unless insecure access is explicitly allowed for a local development server.
- The Vault token is itself a declared secret (normally an `env:` or `file:` source). After a 403 the token is resolved again and the call is repeated once.
- Statuses 429, 472, 473 and 5xx are treated as temporary.
- Not implemented: Vault login methods (AppRole, Kubernetes, cloud identity), token renewal, KV version 1, dynamic secret engines and leases. Use a token delivered by the platform or by the Vault agent, or the `exec` provider with the Vault command line.
- Written against: [KV version 2 API](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2) and the [HTTP API overview](https://developer.hashicorp.com/vault/api-docs) (headers, status codes), read 2026-12-24. The documentation does not state the status code for a deleted version; the provider treats an answer without data as "not found".

### `aws-sm` and `aws-ssm` (experimental)

Both make one signed JSON call to the regional endpoint `https://<service>.<region>.amazonaws.com/`.

- `aws-sm` calls `GetSecretValue` (`X-Amz-Target: secretsmanager.GetSecretValue`) and returns `SecretString`, or `SecretBinary` when it decodes to UTF-8 text. With `#field`, the string is parsed as JSON and that member is returned.
- `aws-ssm` calls `GetParameter` (`X-Amz-Target: AmazonSSM.GetParameter`) with `WithDecryption: true` and returns `Parameter.Value`. A `name:version` or `name:label` selector is passed through.
- Requests are signed with Signature Version 4 using `node:crypto`. The signer is tested against the example requests and signatures AWS publishes for Amazon S3.
- AWS credentials (access key id, secret access key and, for temporary credentials, a session token) are themselves declared secrets, normally `env:` sources for the standard AWS variables. When the service reports expired or unrecognised credentials, they are resolved again and the call is repeated once.
- The Region comes from the provider's configuration; a full ARN in the source overrides it.
- Most AWS failures arrive as HTTP 400, so they are classified by the error type in the body or in the `x-amzn-errortype` header.
- Not implemented: obtaining credentials from the instance or container metadata services, assuming roles, web-identity federation, and partitions other than the default (set the endpoint explicitly for those).
- Written against: [GetSecretValue](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html), [Secrets Manager common errors](https://docs.aws.amazon.com/secretsmanager/latest/apireference/CommonErrors.html), [GetParameter](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_GetParameter.html) and [Create a signed AWS API request](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html), read 2026-12-24; signature examples from [Authenticating requests: using the Authorization header](https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html). The `__type` member of the error body is the AWS JSON protocol's convention and is not described on the pages above.

### `azure-kv` (experimental)

Reads a secret from a key vault, the latest version unless one is named.

- Request: `GET https://{vault}.vault.azure.net/secrets/{name}[/{version}]?api-version=2025-07-01` with a bearer token. The value is `value`; when the secret has an expiry (`attributes.exp`), the value is not cached past it.
- The vault and secret names are validated before they become part of a host name, so a source cannot direct the token to another host.
- Two ways to obtain the token, both for the resource `https://vault.azure.net`:
  - **Managed identity** (no stored credential): the instance metadata service on a virtual machine, or the platform's identity endpoint on an app or functions host.
  - **Client credentials**: an app registration's client secret, which is itself a declared secret.
- After a 401 a new token is obtained and the call is repeated once.
- Not implemented: certificate or federated credentials, workload identity on Kubernetes, and managed HSM.
- Written against: [Get Secret](https://learn.microsoft.com/en-us/rest/api/keyvault/secrets/get-secret/get-secret) (API version 2025-07-01), [client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow), [managed identity on a virtual machine](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/how-to-use-vm-token) and [managed identity on an app platform](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity), read 2026-12-24.

### `gcp-sm` (experimental)

Reads a secret version, `latest` unless one is named.

- Request: `GET https://secretmanager.googleapis.com/v1/{name}:access` with a bearer token. The value is `payload.data`, base64-decoded; it must be UTF-8 text. When `payload.dataCrc32c` is present the payload is checked against it and refused on a mismatch.
- Two ways to obtain the token:
  - **Metadata server** (no stored credential), on any Google Cloud compute platform.
  - **Service account key**: a JWT signed with RS256 by `node:crypto` and exchanged at the token endpoint. The private key is itself a declared secret. Prefer the metadata server; a key file is a long-lived credential.
- After a 401 a new token is obtained and the call is repeated once.
- Not implemented: workload identity federation and impersonation.
- Written against: [versions.access](https://cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets.versions/access), [SecretPayload](https://cloud.google.com/secret-manager/docs/reference/rest/v1/SecretPayload), [authenticating workloads](https://cloud.google.com/compute/docs/access/authenticate-workloads) and [service account authorization](https://developers.google.com/identity/protocols/oauth2/service-account), read 2026-12-24.

## Caching and rotation

- A resolved value is served from memory until its `ttl` passes (default five minutes) or the provider's own expiry, whichever is sooner. Then the provider is asked again.
- When the consumer of a secret reports that the credential was rejected, the secret is resolved again and the operation is repeated **once**. If the source still returns the same value, nothing is repeated: sending a rejected credential again cannot succeed and can lock an account.
- A failed lookup is not cached and is not answered with an older value. A secret that was removed or revoked at its source stops working in Hail within one `ttl`.
- Concurrent requests for the same secret share one provider call.
- Rotating a secret therefore needs no restart: change it at the source and Hail picks it up within the `ttl`, or immediately after the old value is rejected. The webhook secret is the exception: `hail serve` reads it at start, see [Receiving webhooks](deployment.md#receiving-webhooks).
- A failure to reach a provider is temporary (the job is retried with backoff). A missing, refused or malformed secret is not; it needs an operator.

## Checking and auditing

These commands are planned; the functions that produce their output exist and are tested.

`hail secrets check` resolves every declared secret and prints one line each: name, source, whether it resolves, how long ago it was resolved, and which parts of the configuration use it.

```
NAME            SOURCE                                          STATE          AGE  USED BY
forge_token     env:HAIL_FORGE_TOKEN                            ok             90s  forges.main
webhook_secret  file:/run/secrets/webhook                       ok             90s  forges.main
db_password     vault:kv/hail/database#password (experimental)  access-denied  -    database.url
db_password: secret 'db_password': the Vault server refused the request (HTTP 403)
2 of 3 secrets resolve.
```

`hail secrets audit` checks the one-place rule without resolving anything:

- **error:** a `${secret:NAME}` reference to a name that is not declared;
- **error:** a reference with a malformed name;
- **error:** a configuration value that looks like an inline credential (a known token format, a private key, a password inside a URL, or a long opaque value);
- **warning:** a declared secret that nothing uses.

Errors stop the configuration from loading. Neither command prints a value.

## Least privilege

Give each secret the smallest permission that lets Hail do its job, and give Hail's identity at the secret store read access to Hail's secrets only.

### What each secret is for

| Secret                     | Used by                                   | Minimum it needs                                                                                                                                                                                                          |
| -------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code-host token or app key | The host process, never an agent          | On opted-in repositories only: read pull requests, checks and repository contents; write comments, review-thread replies and labels; push to pull request branches; merge. No administration, no organisation-wide scope. |
| Webhook secret             | Webhook ingest                            | Nothing: it is a shared value used to verify signatures. Use a different one for each code host.                                                                                                                          |
| Runner API key             | One runner's child process                | Model inference only, on a key dedicated to Hail with a spending limit. No account administration.                                                                                                                        |
| Database URL               | Every Hail process                        | A role that owns Hail's schema in Hail's database. Not a superuser, and no access to other databases.                                                                                                                     |
| Exporter credential        | The metrics, log or trace exporter        | Write-only ingestion for the telemetry it sends.                                                                                                                                                                          |
| Secret-store credential    | The provider that reads the other secrets | Read access to Hail's secrets only (see below).                                                                                                                                                                           |

The exact permission names differ for each code host; each adapter's documentation lists them.

### What Hail's identity needs at each store

| Store                 | Minimum permission                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Vault KV version 2    | `read` on `<mount>/data/<path>` for each secret path. No `list`, no write, no access to other mounts.                   |
| AWS Secrets Manager   | `secretsmanager:GetSecretValue` on the specific secret ARNs, plus `kms:Decrypt` on the key if it is customer-managed.   |
| AWS Parameter Store   | `ssm:GetParameter` on the specific parameter ARNs, plus `kms:Decrypt` for a secure string under a customer-managed key. |
| Azure Key Vault       | The secrets `get` permission on the vault that holds Hail's secrets. No `list`, `set` or `delete`.                      |
| Google Secret Manager | `secretmanager.versions.access` on the specific secrets.                                                                |

Prefer a platform identity (a managed identity, a metadata-server service account, a role attached to the compute) over a stored key wherever the platform offers one: there is then no long-lived credential to protect.
