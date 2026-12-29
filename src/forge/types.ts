/**
 * Code-host ("forge") contracts: the one typed interface the rest of Hail
 * uses to read from and write to GitHub, GitLab, Azure DevOps, Bitbucket or
 * Gitea/Forgejo. Nothing outside `src/forge/<provider>/` may assume a
 * provider-specific feature; it asks {@link ForgeCapabilities} instead.
 *
 * This file only re-exports; each topic lives in `./types/`.
 */
export * from "./types/domain.js";
export * from "./types/errors.js";
export * from "./types/capabilities.js";
export * from "./types/services.js";
export * from "./types/issueSource.js";
export * from "./types/issueParts.js";
export * from "./types/optional.js";
export * from "./types/webhook.js";
export * from "./types/transport.js";
export * from "./types/codeHost.js";
export { isListedBot } from "../util/botAccounts.js";
export type { BotAccounts } from "../util/botAccounts.js";
