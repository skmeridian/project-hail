import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { formatPath, issueLines } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type { RunnerRegistry } from "../../runners/registry.js";
import type { CapabilityProfile } from "../../runners/types.js";
import { ComposeError } from "./runtime.js";
import { servedRepos } from "./startChecks.js";

type Role = "review" | "fix" | "resolve";

/** What each role's agent is started with. Fixed, as in the `roles` schema. */
const PROFILES: Readonly<Record<Role, CapabilityProfile>> = {
  review: "read-only",
  fix: "workspace-write",
  resolve: "workspace-write",
};

/**
 * Where other programs usually keep a sign-in, below the home directory. Never
 * complete: a place that is not listed is not looked for.
 */
const SIGN_IN_PLACES: readonly string[] = [
  ...[".ssh", ".gnupg", ".netrc", ".git-credentials", ".config/gh", ".config/glab-cli"],
  ...[".aws", ".azure", ".config/gcloud", ".kube", ".docker/config.json"],
  ...[".npmrc", ".pypirc", ".cargo/credentials.toml"],
];

/**
 * Which of the sign-in places the user of this process can read. Asks for
 * access only: nothing is opened or listed.
 */
export async function readableSignIns(home: string = os.homedir()): Promise<string[]> {
  const found = await Promise.all(
    SIGN_IN_PLACES.map((place) =>
      fs.access(path.join(home, ...place.split("/")), constants.R_OK).then(
        () => [`~/${place}`],
        () => [],
      ),
    ),
  );
  return found.flat();
}

/** An agent of a live repository that is not known to stay inside its checkout. */
interface Reader {
  readonly settings: RepoConfig;
  readonly role: Role;
  readonly agent: string;
  readonly reads: "yes" | "unknown";
}

function readersOf(config: HailConfig, registry: RunnerRegistry): Reader[] {
  return servedRepos(config).flatMap((slug) => {
    const settings = config.repos[slug];
    if (settings === undefined || routeRepo(config, slug) !== "live") return [];
    return (["review", "fix", "resolve"] as const).flatMap((role) => {
      // Without an assignment of its own, `resolve` uses the one of `fix`.
      const staffed = settings.roles[role] ?? (role === "resolve" ? settings.roles.fix : undefined);
      if (staffed === undefined) return [];
      const { agents, failover, pinned } = staffed;
      const ids = new Set([...agents, ...failover, ...(pinned === undefined ? [] : [pinned])]);
      return [...ids].flatMap((agent) => {
        const reads = registry.get(agent)?.readsOutside?.[PROFILES[role]] ?? "unknown";
        return reads === "no" ? [] : [{ settings, role, agent, reads }];
      });
    });
  });
}

/** Whether anybody can read the repository. What cannot be asked or answered counts as public. */
async function isPublic(forges: ForgeRegistry, settings: RepoConfig): Promise<boolean> {
  const repo: RepoRef = { forgeId: settings.forge, slug: settings.slug };
  try {
    return (await forges.get(settings.forge).repo.isPublic?.(repo)) ?? true;
  } catch {
    return true;
  }
}

/** What {@link agentReadingFindings} looks at. */
export interface AgentReadingInput {
  readonly config: HailConfig;
  readonly registry: RunnerRegistry;
  readonly platform: NodeJS.Platform;
  /** Absent: the code host is not asked, and a warning says so. */
  readonly forges?: ForgeRegistry;
  /** Replaces the look at the home directory. Tests only need this seam. */
  readonly signIns?: () => Promise<readonly string[]>;
}

/**
 * The check behind "text of a live repository cannot carry the worker's files".
 *
 * Invariants:
 * - An agent counts as one that reads outside its checkout unless its adapter
 *   says `no` for the profile of the role.
 * - For a public repository nothing makes it acceptable. For a private one,
 *   `accept_agents_read_worker_files` does, for each role by itself, and not
 *   while another program's sign-in is readable.
 * - Shadow mode publishes nothing, so it is not looked at.
 */
export async function agentReadingFindings(
  input: AgentReadingInput,
): Promise<{ readonly problems: ConfigIssue[]; readonly warnings: ConfigIssue[] }> {
  const { config, registry, forges, platform } = input;
  const problems: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  const publicRepos = new Map<string, Promise<boolean>>();
  let accepted = false;
  for (const { settings, role, agent, reads } of readersOf(config, registry)) {
    const { slug } = settings;
    const at = formatPath(["repos", slug, "roles", role]);
    const setting = formatPath(["repos", slug, "accept_agents_read_worker_files"]);
    const what =
      reads === "yes"
        ? `the agent ${agent} can read files outside its checkout`
        : `nobody has seen the agent ${agent} being refused a file outside its checkout`;
    if (forges !== undefined) {
      const asked = publicRepos.get(slug) ?? isPublic(forges, settings);
      publicRepos.set(slug, asked);
      if (await asked) {
        const message = `${what}, and the repository is public or its visibility could not be read. No setting accepts that`;
        problems.push({ path: at, message });
        continue;
      }
    }
    if (!settings.accept_agents_read_worker_files.includes(role)) {
      const message = `${what}. Use another agent, or, for a private repository, accept it by adding ${role} to ${setting}`;
      problems.push({ path: at, message });
      continue;
    }
    accepted = true;
    const message =
      `${what}. It is accepted for ${role}: everything the worker's user can read may end up in what Hail publishes there` +
      (forges === undefined
        ? ". It does not count for a public repository, which only the start of a worker looks at"
        : "");
    warnings.push({ path: setting, message });
  }
  if (!accepted) return { problems, warnings };
  const places = await (input.signIns ?? readableSignIns)();
  if (places.length === 0) return { problems, warnings };
  const list = places.join(", ");
  if (platform === "win32") {
    // Node does not look at the permission lists of Windows, so "there" is all it can say.
    const message = `sign-ins of other programs are there (${list}). Whether an agent can read them cannot be told on Windows`;
    warnings.push({ path: "", message });
  } else {
    const message = `the worker's user can read sign-ins of other programs (${list}), and so could an agent. Run the worker as a user without them`;
    problems.push({ path: "", message });
  }
  return { problems, warnings };
}

/**
 * The start-up form of {@link agentReadingFindings}.
 *
 * @throws {ComposeError} with every problem at once, each naming its setting.
 */
export async function assertAgentReading(
  input: AgentReadingInput & { readonly forges: ForgeRegistry },
  warn: (issue: ConfigIssue) => void,
): Promise<void> {
  const { problems, warnings } = await agentReadingFindings(input);
  warnings.forEach(warn);
  if (problems.length === 0) return;
  throw new ComposeError(
    `agents could read files of the worker for a live repository\n${issueLines(problems)}`,
  );
}
