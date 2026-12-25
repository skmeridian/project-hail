Fixed: The contract for a model client that the host supplies now carries a direct agent's protocol headers, such as `anthropic-version`. Without them the Anthropic Messages API would have refused every request on that path. The path that `hail worker` uses today always sent them.

Security: A direct agent can set only the request headers `accept`, `anthropic-beta`, `anthropic-version` and `content-type`. Any other name is refused at start-up. Before, only `authorization`, `x-api-key` and values that look like a credential were refused.
