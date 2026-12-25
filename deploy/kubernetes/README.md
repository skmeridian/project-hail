# Kubernetes manifests

**Status:** never applied to a cluster. Every command shown exists, `hail worker` in shadow mode only. A test checks the commands and their flags; the manifests are not validated against a Kubernetes schema.

| File                        | Kind                | Role                                                                          |
| --------------------------- | ------------------- | ----------------------------------------------------------------------------- |
| `migrate-job.yaml`          | Job                 | Apply SQL migrations once per release                                         |
| `ingest.yaml`               | Deployment, Service | Stateless webhook ingest; scale replicas freely                               |
| `worker-short-cronjob.yaml` | CronJob             | `hail worker --mode drain --capabilities short`: run until the queue is empty |
| `worker-agent.yaml`         | Deployment          | `hail worker --mode loop --capabilities agent` with an `emptyDir` workspace   |

Before applying:

1. Replace the image reference `registry.example.org/hail:0.0.0` with your own, pinned by digest.
2. Create the Secret `hail-env` in the target namespace with the settings Hail needs (database URL, webhook secret, configuration). No Secret manifest is shipped, so no placeholder credential can be applied by accident.
3. For `worker-agent.yaml`, use an image built `FROM` the Hail image that adds the agent CLIs you configured.
4. Put an Ingress or Gateway with TLS in front of the `hail-ingest` Service.

The workers poll, clean the database and clean their own disk by themselves, so there is no CronJob for `hail tick` or `hail gc`. The agent worker takes short jobs as well: a small installation needs only `migrate-job.yaml` and `worker-agent.yaml`, with polling enabled.

The short worker is shown as a CronJob to illustrate drain mode; a Deployment running `--mode loop` works equally well and reacts faster. The agent worker is shown as a Deployment; a queue-driven autoscaler that starts `--mode once` Jobs is an equally valid shape.
