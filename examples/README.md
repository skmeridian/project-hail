# examples

Example configurations for Project Hail (HAIL: Human AI Loop).

| File                           | Shows                                                                                                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`minimal.yaml`](minimal.yaml) | The smallest useful configuration: one forge, one agent, one repository, every default.                                                                   |
| [`full.yaml`](full.yaml)       | Two forges, two rotating CLI agents and a local model, an external reviewer, budgets and the exhaustion policy, the security gate, checks, merge windows. |

Every setting is described in [`docs/configuration.md`](../docs/configuration.md).

**These are design sketches, not working setups.** Hail is pre-alpha. The test suite checks that each file here is a valid configuration, but the loop a configuration describes cannot be run yet.

All values are invented placeholders: organisation and repository names, logins, hosts, agent adapter ids and every model id. Hail has no built-in model name; replace the placeholders with your own. No file here contains a secret, and none ever should: a secret is declared under `secrets` as the place it lives and referenced as `${secret:NAME}`.

Deployment recipes will be added once v0.1 is usable.
