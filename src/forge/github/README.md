# forge/github

**Responsibility:** the GitHub implementation of the forge interface: REST and GraphQL calls through one typed client, webhook signature verification inputs, and mapping GitHub payloads to host-neutral events.

**Allowed dependencies:** `src/forge` (the interface), `src/core` (types only), `src/util`.

**Rules:**

- Talks to the GitHub API over HTTP; it never shells out to a command-line client.
- Tokens are held here and are never passed to agent processes.

Status: not implemented yet.
