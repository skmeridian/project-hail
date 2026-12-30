# config

**Responsibility:** the typed configuration of an installation: the schema of `hail.config.yaml`, loading it from a file or entirely from the environment, applying defaults, and the resolved per-repository view.

**Allowed dependencies:** `src/util`, `src/secrets` (which itself depends only on `src/util`) and third-party libraries (`zod`, `yaml`). The secrets module owns the rules for the `secrets:` section, so configuration delegates to it instead of repeating them. Configuration imports no other module of this repository, and no other module imports configuration: composition code (the CLI) loads it once and hands each module plain options. Where the schema must agree with another module (the authorization actions and their defaults, the ids and parameters of the optional rules), it mirrors the values and a test compares the two.

| File                                | Holds                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `types.ts`                          | The contract: `HailConfig`, `RepoConfig` and the section types                                                      |
| `schema/`                           | The zod schema, one file per group of sections; `schema/root.ts` assembles the document                             |
| `parse.ts`                          | YAML text or plain data in, validated and frozen `HailConfig` out (pure)                                            |
| `resolve.ts`, `merge.ts`, `checks/` | Layering `repos.<slug>` over `defaults`, and the rules that span several settings (pure)                            |
| `load.ts`                           | Choosing the source (explicit path, `HAIL_CONFIG`, `HAIL_CONFIG_FILE`, default file), `readSecret`                  |
| `nodeFiles.ts`                      | The only file-system access, behind the `ConfigFiles` interface                                                     |
| `check.ts`                          | `checkConfig`: the logic of `hail config check` (problems, warnings, effective values per repository), pure         |
| `stops.ts`                          | What a file that is not a valid configuration still says clearly: which repositories are to stop (pure)             |
| `stages.ts`                         | `stagesOf`: which stages run for a repository and who merges, in words, for the report (pure)                       |
| `jsonSchema.ts`                     | The schema as JSON Schema; `pnpm schema:write` writes it to `schema/hail.config.schema.json`                        |
| `siteSettingList.ts`                | The closed list of settings that a person may change on the website                                                 |
| `siteSettings.ts`                   | Such changes on top of the file: whether the file allows them, what results, and where each value comes from (pure) |

`src/cli/compose/siteConfig.ts` puts the two together with what `src/core/siteTree.ts` keeps. Nothing writes a change from the website yet.

**Rules:**

- **Strict.** Every object rejects unknown keys, and the error names the path. A typo never becomes a silently ignored setting.
- **No transforms.** What the schema accepts is what the loader returns: durations and sizes stay strings (`parseDuration`, `tryParseSize`), keys stay spelled as in the file.
- **Secrets only by reference** (`${secret:NAME}`, `${env:NAME}` or `file:<path>`). A value that looks like a credential is refused wherever it appears, and a `${secret:NAME}` that is not declared under `secrets:` stops loading.
- **A report never echoes a secret-like value.** `checkConfig` shows a setting with a secret-like name (`secret`, `token`, `private_key`, anything under `headers`) only as present.
- **Errors never echo values.** A `ConfigError` names settings, positions and environment variable names only, so it is always safe to log.
- **No default for the maintainer allowlist.** A repository with no source of maintainers (`trust.maintainers`, `authz.roles.maintainer`, or a forge permission level mapped to maintainer) fails to load. `trust` is shorthand that resolution folds into `authz`. `trust.bot_authors` is not folded in: it grants no role, and an empty list changes nothing.
- **Trusted accounts are stable ids.** An entry is the forge's account id, or `{ id, login }` where the login is display only. A bare login is refused, and nothing here resolves a login to an id: that would bring back trust in a name that can be renamed or re-registered.
- **Deny by default.** The permission matrix starts from the safe defaults, and the actions that release or widen what Hail does cannot be set below maintainer.
- **Configuration can only make safety rules stricter.** Role profiles are fixed, gate predicates cannot be removed, an unreadable gate input cannot be set to pass, and the secret scan of the bot's own pushes has no off switch.
- **Repositories are an explicit list.** `configFor` returns `undefined` for anything not listed, and callers treat that as "ignore". `routeRepo` answers what to do with an event: `live`, `shadow` (decide and log, write nothing) or `drop` (not listed, not owned by this instance, or off).
- **Optional rules are strict too.** `rules` accepts only ids of the rules catalogue and only each rule's own parameters; every rule is off unless named, and a rule can only add a condition to the gate.
- Model ids are configuration. No model name appears in this module.

After changing the schema, run `pnpm schema:write` and update `docs/configuration.md`; tests fail when the published JSON Schema or the reference page disagrees with the code.

Status: schema, loader, per-repository resolution and `checkConfig` are implemented and tested. The `plan` role reuses role staffing and is checked as read-only for agent fit and reading-outside locks. Planner execution is not wired. The mappers from configuration to each module's options are in `src/cli/compose`; no command calls them yet. `hail config check` (in `src/cli/commands/configCheck.ts`) prints what `checkConfig` and `formatConfigCheck` produce.

Nothing applies a change from the website yet.
