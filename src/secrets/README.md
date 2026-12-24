# secrets

**Responsibility:** the one way Hail obtains a credential. Every secret (code-host tokens and app keys, webhook secrets, runner API keys, the database URL, exporter credentials) is declared once in the `secrets:` section of the configuration, referred to elsewhere as `${secret:NAME}`, and resolved through one `SecretResolver`. No other module reads a secret from the environment, a file or a vault.

**Allowed dependencies:** `src/util` only, plus Node built-ins. No third-party libraries and no vendor SDKs. Every IO boundary (environment, file system, child process) is injected.

Import from `index.ts`.

| File                    | What it provides                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `secret.ts`             | `Secret`: a value that prints as `[REDACTED:secret]` everywhere; `reveal()` is the only way out                          |
| `types.ts`              | `SecretProvider`, `SecretDeclaration`, `SecretStatus`, `SecretError` (carries names, never values)                       |
| `declarations.ts`       | Validation of the `secrets:` section; source URIs (`scheme:locator`)                                                     |
| `resolver.ts`           | `SecretResolver`: provider choice by scheme, in-memory TTL cache, re-resolve once on an auth failure, status             |
| `registry.ts`           | `SecretValueRegistry`: removes resolved values (and their common encodings) from any text                                |
| `references.ts`         | Finding and expanding `${secret:NAME}` in configuration values                                                           |
| `audit.ts`              | `auditSecrets`, `secretUsage`, and the text of `hail secrets check` and `hail secrets audit`                             |
| `providers/env.ts`      | `env:NAME`                                                                                                               |
| `providers/file.ts`     | `file:/absolute/path` (mounted secrets)                                                                                  |
| `providers/exec.ts`     | `exec:<label>` with a `command` array: any vault client or password manager with a command line, no shell                |
| `providers/http.ts`     | The shared HTTP layer of the API providers: injected `fetch`, no redirects, token caching, one retry on a rejected token |
| `providers/vault.ts`    | `vault:<mount>/<path>#<field>` (HashiCorp Vault KV version 2), experimental                                              |
| `providers/awsSigV4.ts` | AWS Signature Version 4 with `node:crypto`                                                                               |
| `providers/aws.ts`      | `aws-sm:` (Secrets Manager) and `aws-ssm:` (Parameter Store), experimental                                               |
| `providers/azure.ts`    | `azure-kv:<vault>/<secret>` (Azure Key Vault) and its token sources, experimental                                        |
| `providers/google.ts`   | `gcp-sm:projects/…/secrets/…` (Google Secret Manager) and its token sources, experimental                                |
| `node.ts`               | The real file reader and command runner behind the two interfaces above                                                  |

## Rules

- **A value leaves a `Secret` only through `reveal()`,** called at the point of use (one header, one signature) and not kept. Do not store the revealed string in an object that outlives the call.
- **Every resolved value is handed to `onResolved` before any caller sees it.** The composition root wires that to the redactor (`SecretValueRegistry.register`, or any other), so the value cannot appear in logs, transcripts, notices or pull request text.
- **Errors, statuses and reports carry names, sources and paths, never values,** and never a provider's response body, a file's contents or a command's output or arguments.
- **Nothing is written to disk and nothing is logged here.** Values live in the resolver's memory for at most their TTL (default 5 minutes, or the provider's stated expiry if sooner). A failed lookup is not cached and is not answered with an older value.
- **Rotation needs no restart:** a value is re-resolved when its TTL passes, and `withAuthRetry` re-resolves once when the consumer reports that the credential was rejected. It does not retry when the source still returns the same value.
- **A secret reaches a child process only by name:** the resolver never exports anything into an environment. A runner's auth settings name the variables it may receive; the composition root resolves exactly those.
- **A credential is sent only where it belongs.** The HTTP providers refuse redirects, validate anything from a source URI that becomes part of a host name, and retry a rejected credential at most once.
- **Commands are argument arrays.** The `exec` provider never builds a shell command line and gives the command an allowlisted environment.

## Declaring secrets

```yaml
secrets:
  forge_token: env:HAIL_FORGE_TOKEN
  webhook_secret:
    source: file:/run/secrets/webhook
    ttl: 10m
  model_key:
    source: exec:password-manager
    command: ["pm", "read", "hail/model-key"]
    pass_env: ["PM_SESSION"]
    timeout: 10s

forges:
  main:
    token: ${secret:forge_token}
```

A configuration value that looks like a credential written inline is an audit error, and so is a reference to a name that is not declared. A declared secret that nothing refers to is a warning.

## Status

Implemented: the wrapper, the resolver, the value registry, the `env`, `file` and `exec` providers, the HTTP-API providers, reference expansion and the audit. The HTTP-API providers are **experimental**: written from the vendors' API documentation and tested against scripted responses, not yet run against a live service. The module is not yet wired into configuration loading or the command line; `formatSecretsCheck` and `formatSecretsAudit` produce the text those commands will print.

The operator's guide, with every source form, what each provider was written against, and the least privilege each secret needs, is [docs/secrets.md](../../docs/secrets.md).
