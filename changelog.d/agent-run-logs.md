Added: Every agent run writes a log while it runs, under `workspace.host_root` in `transcripts/`: what the agent said, each tool call with its start and end, tokens, the final answer and why the run ended. It stays readable when the worker is killed. It can hold repository content; see "The log of an agent run" in `docs/observability.md`.

Changed: `cleanup.transcripts.max_age` defaults to `3d` (was `14d`).
