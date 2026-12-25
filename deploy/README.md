# Deployment files

Manifests and instructions for running Project Hail as a VM service, as containers, or with serverless webhook ingest. The topologies, and which worker capability runs where, are explained in [`docs/deployment.md`](../docs/deployment.md).

| Path                                            | What it is                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`../Dockerfile`](../Dockerfile)                | One image for every role; non-root, `tini`, health check                                 |
| [`compose/`](compose/docker-compose.yml)        | Docker Compose: Postgres, migrate, ingest, short worker, agent worker, tick              |
| [`systemd/`](systemd/)                          | Units for a VM: ingest, worker template, tick timer                                      |
| [`postgres/`](postgres/reader.sql)              | The account that only reads, for `hail status` ([docs/ask-hail.md](../docs/ask-hail.md)) |
| [`kubernetes/`](kubernetes/)                    | Deployment, Job and CronJob manifests                                                    |
| [`aws-lambda/`](aws-lambda/README.md)           | Webhook ingest behind a Lambda function URL or an API Gateway HTTP API                   |
| [`azure-functions/`](azure-functions/README.md) | Webhook ingest as an Azure Functions (Node.js v4 model) HTTP trigger                     |

## Status: read this first

Hail is pre-alpha. What exists and is tested today:

- the `Dockerfile` (it builds this repository and runs `hail --version`);
- the two serverless wrappers and the container health check in [`src/deploy`](../src/deploy/README.md), with unit tests.

- `hail migrate`, `hail serve`, `hail gc`, `hail tick` (it cleans the database but no disk) and, in shadow mode only, `hail worker` (its flags differ from the ones in the manifests).

A running worker does the scheduled work and cleans its own disk by itself, so an installation with a worker in loop mode needs none of the timers for `hail tick` shown here. The manifests here describe the intended shape so the pieces can be reviewed together; command names, flags, ports and setting names in them are placeholders that may change before v0.1. None of them has been run against a cluster, a VM or a cloud account.

No file here contains a credential. Every secret is a reference to something you supply at deploy time.
