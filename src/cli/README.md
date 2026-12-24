# cli

**Responsibility:** the `hail` command: argument parsing and composition of the other modules into processes (webhook server, worker, scheduler tick, janitor).

**Allowed dependencies:** any module under `src/`. Nothing imports from `cli`.

**Layout:** `run.ts` holds pure, unit-tested command logic; `main.ts` is the only file that touches `process`.

Status: only `hail --version` and `hail --help` exist.
