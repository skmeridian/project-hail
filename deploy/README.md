# Deployment files

Manifests and instructions for running Project Hail as a VM service, as containers, or with serverless webhook ingest. The topologies, and which worker capability runs where, are explained in [`docs/deployment.md`](../docs/deployment.md).

| Path                                            | What it is                                                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [`../Dockerfile`](../Dockerfile)                | One image for every role; non-root, `tini`, health check                                                        |
| [`compose/`](compose/docker-compose.yml)        | Docker Compose: Postgres, migrate, ingest, short worker, agent worker                                           |
| [`systemd/`](systemd/)                          | Units for a VM: ingest, worker template, nightly backup, doctor watcher, status publisher and local status site |
| [`postgres/`](postgres/reader.sql)              | The account that only reads, for `hail status` ([docs/ask-hail.md](../docs/ask-hail.md))                        |
| [`kubernetes/`](kubernetes/)                    | Deployment, Job and CronJob manifests                                                                           |
| [`aws-lambda/`](aws-lambda/README.md)           | Webhook ingest behind a Lambda function URL or an API Gateway HTTP API                                          |
| [`azure-functions/`](azure-functions/README.md) | Webhook ingest as an Azure Functions (Node.js v4 model) HTTP trigger                                            |
| [`cloudflare/`](cloudflare/README.md)           | Signed status report receiver and per-account status site                                                       |

## Status: read this first

Hail is pre-alpha. What exists and is tested today:

- the `Dockerfile` (it builds this repository and runs `hail --version`);
- the two serverless wrappers and the container health check in [`src/deploy`](../src/deploy/README.md), with unit tests.

- every command the manifests start: `hail migrate`, `hail serve` and `hail worker`. A test checks their names and flags.

A running worker does the scheduled work and cleans its own disk by itself, so there is no timer for `hail tick` or `hail gc` here. `hail-backup.timer` and `hail-watch.timer` are separate: a database dump and `hail doctor --quick`. Both are Linux only. None of these files has been run on a VM, a cluster or a cloud account; names and settings may change before v0.1.

`hail-publish.timer` starts `hail publish-status` every two minutes. It uses `/etc/hail/publish.env` with only the reader database URL, website push secret and configuration file setting. The units have never been installed on a host. The receiver exists in [`cloudflare/`](cloudflare/README.md), and has never been uploaded to Cloudflare.

`hail-site.service` runs `hail site` with `/etc/hail/site.env`. Its set-up is in [deployment](../docs/deployment.md#the-site-on-the-computer-that-runs-hail). The unit has never been installed on a host.

No file here contains a credential. Every secret is a reference to something you supply at deploy time.
