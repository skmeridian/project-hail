# Kubernetes manifests

**Status:** target shape. The image builds and `hail --version` works; the commands these manifests run (`migrate`, `serve`, `worker`, `tick`) are not implemented yet, and their names, flags and the ingest port are placeholders. The manifests parse as YAML but have not been applied to a cluster.

| File                        | Kind                | Role                                                                     |
| --------------------------- | ------------------- | ------------------------------------------------------------------------ |
| `migrate-job.yaml`          | Job                 | Apply SQL migrations once per release                                    |
| `ingest.yaml`               | Deployment, Service | Stateless webhook ingest; scale replicas freely                          |
| `worker-short-cronjob.yaml` | CronJob             | `hail worker --drain --capabilities short`: run until the queue is empty |
| `worker-agent.yaml`         | Deployment          | `hail worker --loop --capabilities agent` with an `emptyDir` workspace   |
| `tick-cronjob.yaml`         | CronJob             | One idempotent scheduler tick per minute                                 |

Before applying:

1. Replace the image reference `registry.example.org/hail:0.0.0` with your own, pinned by digest.
2. Create the Secret `hail-env` in the target namespace with the settings Hail needs (database URL, webhook secret, configuration). No Secret manifest is shipped, so no placeholder credential can be applied by accident.
3. For `worker-agent.yaml`, use an image built `FROM` the Hail image that adds the agent CLIs you configured.
4. Put an Ingress or Gateway with TLS in front of the `hail-ingest` Service.

The short worker is shown as a CronJob to illustrate drain mode; a Deployment running `--loop` works equally well and reacts faster. The agent worker is shown as a Deployment; a queue-driven autoscaler that starts `--once` Jobs is an equally valid shape.
