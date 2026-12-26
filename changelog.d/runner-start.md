Fixed: The `gemini` and `aider` adapters start with Gemini CLI 0.74.1 and aider 0.86.2. `gemini` runs in the CLI's restricted mode, which reads no settings and starts no hook or tool server of the checkout. With a subscription, `gemini` needs `security.folderTrust.enabled: false` in the settings of the worker; see `docs/runners.md`.

Security: **Behaviour change:** `aider` in `api-key` mode is now refused for a pull request from a fork or from an author who is not on the allowlist, as in `subscription` mode, because aider reads configuration files of the checkout in both.
