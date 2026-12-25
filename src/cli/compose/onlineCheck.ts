import { formatPath } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import type { HailConfig } from "../../config/types.js";
import type { Clock, Logger } from "../../core/types.js";
import type { FetchFn } from "../../forge/transport.js";
import { isHostError } from "../../forge/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { composeForges } from "./forges.js";
import { composeSecrets } from "./secrets.js";
import { servedRepos } from "./startChecks.js";

/** What the online part of `hail config check` found, in the shape of the offline findings. */
export interface OnlineFindings {
  readonly warnings: readonly ConfigIssue[];
  readonly notes: readonly ConfigIssue[];
}

const SILENT: Logger = { event: () => undefined, child: () => SILENT };

const BYPASS = {
  yes: "The bot account administers the repository or may bypass its rules, so the gate refuses every merge into it",
  no: "The bot account cannot bypass the rules, so the gate goes on with what it can see and the code host refuses the rest",
  unknown:
    "It is not known whether the bot account may bypass these rules, so the gate refuses every merge into it",
} as const;

/**
 * Asks the code host of every served repository which checks its default
 * branch requires, and says once per repository what could not be read.
 *
 * Invariants:
 * - Only reads are sent.
 * - A list that could not be read is a warning, never "nothing is required".
 * - Text from the code host is not repeated: a finding counts the checks and
 *   names settings, so nothing untrusted reaches a terminal.
 */
export async function requiredCheckFindings(
  config: HailConfig,
  forges: ForgeRegistry,
): Promise<OnlineFindings> {
  const warnings: ConfigIssue[] = [];
  const notes: ConfigIssue[] = [];
  for (const slug of servedRepos(config)) {
    const settings = config.repos[slug];
    if (settings?.checks.use_branch_protection !== true) continue;
    const path = formatPath(["repos", slug, "checks", "use_branch_protection"]);
    const repo: RepoRef = { forgeId: settings.forge, slug: settings.slug };
    const host = forges.get(settings.forge);
    const { checks } = host;
    if (checks.requiredFor === undefined) {
      notes.push({
        path,
        message: `a ${host.kind} forge cannot say which checks it requires; name them in checks.required`,
      });
      continue;
    }
    try {
      const branch = await host.repo.defaultBranch(repo);
      const { checks: found, unread } = await checks.requiredFor(repo, branch);
      const count = String(found.length);
      if (unread === null) {
        notes.push({
          path,
          message: `checks the code host requires on the default branch: ${count}`,
        });
        continue;
      }
      const { mayBypass } = unread;
      const permissions = unread.parts.map((part) => part.permission).join(" and ");
      const effect = BYPASS[mayBypass === null ? "unknown" : mayBypass ? "yes" : "no"];
      warnings.push({
        path,
        message:
          `could not read ${unread.parts.map((part) => part.rules).join(" and ")} of the default branch ` +
          `(required checks that could be read: ${count}). ${effect}. ` +
          `Give the bot account ${permissions} to remove this`,
      });
    } catch (error) {
      const why = isHostError(error) ? error.kind : "unexpected error";
      warnings.push({ path, message: `could not ask the code host (${why})` });
    }
  }
  return { warnings, notes };
}

/** What {@link onlineFindings} needs of the process it runs in. */
export interface OnlineRuntime {
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
  readonly fetch: FetchFn;
  readonly clock: Clock;
}

/**
 * Composes the code hosts as the worker does and runs
 * {@link requiredCheckFindings} over them. Needs no database.
 *
 * @throws {ComposeError} or a secret error, naming a setting and never a value.
 */
export async function onlineFindings(
  config: HailConfig,
  runtime: OnlineRuntime,
): Promise<OnlineFindings> {
  const { env, files, fetch, clock } = runtime;
  const secrets = composeSecrets(config, { env, files, now: () => clock.now() });
  const forges = await composeForges(config, { secrets, fetch, clock, log: SILENT });
  return requiredCheckFindings(config, forges);
}
