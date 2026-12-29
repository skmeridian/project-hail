# More setup paths

[Install Hail](setup.md) is the supported one-worker Ubuntu 24.04 setup. This page collects background and alternatives that do not belong in its step-by-step path.

## Windows and macOS

The worker supports other platforms in parts, but this setup does not claim a real-host installation there. Read [deployment](deployment.md), [runners](runners.md), and [status](status.md) before planning one. Use each vendor's documentation for agent installation and sign-in commands not listed in Hail's adapter table.

## WSL2

The main setup assumes a WSL2 distribution named exactly `Ubuntu` in example commands, with systemd enabled. Hail refuses to start when Windows drives or programs are reachable. Configure WSL to disable automount and interop using Microsoft's documentation; Hail does not accept `workspace.accept_windows_access` in this safe install. Use `jobs.concurrency: 1` at 10 GB of memory or less. Paths and unit operations in the main page are within the Linux distribution.

## More than one worker

One `hail-worker@agent` is enough for short and agent jobs. Workers share Postgres, but each concurrent agent worker needs its own work root and instance identity. Do not point two installations at the same work and host roots. Read [deployment: several workers](deployment.md#several-workers-with-a-file-each) and [configuration](configuration.md) before adding a worker.

## Two bots on one pull request

Hail cannot coordinate a merge with a second bot that does not use the same database. Keep the other bot's writes and Hail's writes distinct; start in shadow mode and compare decisions before enabling writes. See [deployment](deployment.md) and [merging](merging.md).

## Move to another machine

Take and validate a database dump, stop the old worker, restore to the same Postgres major version, and use new empty workspace and host roots on the destination. Restore the protected environment file, configuration, App key and agent sign-ins separately. Keep the same `routing.instance_id` only when transferring the one installation and leaving the old worker stopped. Run migrations and `hail doctor` before allowing repository work. See [deployment upgrades](deployment.md#upgrades) and [cleanup](cleanup.md).

## Existing Postgres

Use Postgres 17 and create a dedicated `hail` login and database. Write its URL as `HAIL_DATABASE_URL` in the root-owned service environment file. Keep the listener on localhost or a private address reachable only by Hail. Do not use a superuser role.

## Webhooks instead of polling

The main guide uses polling and no inbound endpoint. Hail also has `hail serve`, but an endpoint, TLS, GitHub webhook secret, and an ingest service need a separate deployment. See [deployment: receiving webhooks](deployment.md#receiving-webhooks) and [GitHub webhooks](forges/github.md#webhooks).

## Data and secrets

A Postgres dump does not contain the App key, environment file, configuration, agent sign-ins, or work directories. Keep those under separate access controls. A second encrypted backup copy outside the host and an alert delivered from outside the host are not built yet. A restore can repeat effects when the effect row is missing; review [deployment](deployment.md) before restoring a production database.
