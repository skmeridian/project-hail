import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { formatPath, issueLines } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import { configFor, routeRepo } from "../../config/resolve.js";
import type { AGENT_ROLES } from "../../config/schema/agents.js";
import { agentReviewersOf } from "../../config/reviewStages.js";
import { seatAgentIds } from "../../config/seats.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import { isHostError } from "../../forge/types.js";
import type { CodeHost, ForgeRegistry, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { ReadingLook } from "../../pipeline/handlers/ports.js";
import type { CapabilityProfile, RunnerRegistry } from "../../runners/types.js";
import { readsOutsideHere } from "../../runners/readsOutside.js";
import { parseThreadKey } from "../../util/threadKey.js";
import { conflictRole } from "./conflictRole.js";
import { ComposeError } from "./runtime.js";
import { servedRepos } from "./startChecks.js";

/** One place of a repository that an agent works in. */
export interface AgentSeat {
  readonly role: (typeof AGENT_ROLES)[number];
  readonly profile: CapabilityProfile;
  /** Every agent that may take it: by rotation, pinned or as a stand-in. */
  readonly agents: readonly string[];
}

/**
 * Every seat that runs an agent for this repository. The checks of agents go
 * over this list, so another source of agents is one more line here.
 */
export function agentSeats(
  config: Pick<HailConfig, "reviewers">,
  repo: RepoConfig,
): readonly AgentSeat[] {
  const { roles } = repo;
  const seat = (
    role: AgentSeat["role"],
    profile: CapabilityProfile,
    from: Parameters<typeof seatAgentIds>[0] | undefined,
  ): AgentSeat[] => {
    if (from === undefined) return [];
    return [{ role, profile, agents: seatAgentIds(from) }];
  };
  return [
    ...seat("review", "read-only", roles.review),
    // Only where building is on: nobody has to accept a role that never runs.
    ...seat("plan", "read-only", repo.build.enabled ? (roles.plan ?? roles.review) : undefined),
    ...seat("fix", "workspace-write", roles.fix),
    ...seat("resolve", "workspace-write", conflictRole(repo) ?? undefined),
    // Every reviewer of the external review that is an agent.
    ...agentReviewersOf(config, repo).flatMap((id) => {
      const reviewer = config.reviewers[id];
      return reviewer?.type === "agent" ? seat("external", "read-only", reviewer) : [];
    }),
  ];
}

/**
 * Programs that keep a sign-in below the home directory, and where. Never
 * complete: a program that is not listed is not looked for.
 */
const SIGN_INS: readonly (readonly [program: string, ...places: string[]])[] = [
  ["SSH", ".ssh"],
  ["GnuPG", ".gnupg"],
  ["git", ".git-credentials", ".netrc"],
  ["the GitHub command line", ".config/gh/hosts.yml"],
  ["the GitLab command line", ".config/glab-cli/config.yml"],
  ["the AWS command line", ".aws/credentials", ".aws/sso/cache"],
  ["the Azure command line", ".azure/msal_token_cache.json"],
  ["the Google Cloud command line", ".config/gcloud/credentials.db"],
  ["Kubernetes", ".kube/config"],
  ["Docker", ".docker/config.json"],
  ["npm", ".npmrc"],
  ["PyPI", ".pypirc"],
  ["Cargo", ".cargo/credentials.toml"],
];

/**
 * The programs whose sign-in the user of this process may open. Asks for
 * access only: nothing is opened or listed.
 */
export async function readableSignIns(home: string = os.homedir()): Promise<string[]> {
  const readable = (place: string): Promise<boolean> =>
    fs.access(path.join(home, ...place.split("/")), constants.R_OK).then(
      () => true,
      () => false,
    );
  const found: string[] = [];
  for (const [program, ...places] of SIGN_INS) {
    if ((await Promise.all(places.map(readable))).includes(true)) found.push(program);
  }
  return found;
}

/** An agent of a live repository that is not known to stay inside its checkout. */
interface Reader {
  readonly settings: RepoConfig;
  readonly role: AgentSeat["role"];
  /** What is known about its agent, as a sentence without its end. */
  readonly what: string;
}

/** The version an agent's CLI names now, or null. */
async function versionNow(registry: RunnerRegistry, id: string): Promise<string | null> {
  try {
    const answer = await registry.get(id)?.probe?.();
    return answer?.ok === true ? (answer.version ?? null) : null;
  } catch {
    return null;
  }
}

async function readersOf(input: AgentReadingInput): Promise<Reader[]> {
  const { config, registry, platform, forges } = input;
  const found: Reader[] = [];
  const versionOf = once((id) => versionNow(registry, id));
  for (const slug of servedRepos(config)) {
    const settings = config.repos[slug];
    if (settings === undefined || routeRepo(config, slug) !== "live") continue;
    for (const { role, profile, agents } of agentSeats(config, settings)) {
      for (const agent of agents) {
        const { reads, untried } = await readsOutsideHere(
          registry.get(agent),
          profile,
          platform,
          forges === undefined ? undefined : () => versionOf(agent),
        );
        if (reads === "no") continue;
        const what =
          reads === "yes"
            ? `the agent ${agent} can read files outside its checkout`
            : `whether the agent ${agent} can read files outside its checkout is unknown: ${untried ?? "not tried"}`;
        found.push({ settings, role, what });
      }
    }
  }
  return found;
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
  /** Absent, as in a look without a start: neither the code host nor a CLI (for its version) is asked. */
  readonly forges?: ForgeRegistry;
  /** Replaces the look at the home directory. Tests only need this seam. */
  readonly signIns?: () => Promise<readonly string[]>;
  /**
   * The configuration as the file says now. A running worker passes the file
   * it follows, so a change to who may read outside is seen before the next
   * run. Absent: `config`, the configuration the look was built with.
   */
  readonly configNow?: () => HailConfig;
}

/**
 * The check behind "text of a live repository cannot carry the worker's files".
 *
 * Invariants:
 * - An agent counts as one that reads outside its checkout unless its adapter
 *   says `no` for the profile of the role, and that was tried on this
 *   platform with this version or an older one.
 * - For a public repository nothing makes it acceptable. For a private one,
 *   `accept_agents_read_worker_files` does, for each role by itself, and not
 *   while another program's sign-in is readable.
 * - Shadow mode publishes nothing, so it is not looked at.
 */
export async function agentReadingFindings(
  input: AgentReadingInput,
): Promise<{ readonly problems: ConfigIssue[]; readonly warnings: ConfigIssue[] }> {
  const { forges, platform } = input;
  const problems: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  const publicRepos = new Map<string, Promise<boolean>>();
  let accepted = false;
  for (const { settings, role, what } of await readersOf(input)) {
    const { slug } = settings;
    const at = formatPath(["repos", slug, ...(role === "external" ? [] : ["roles", role])]);
    const setting = formatPath(["repos", slug, "accept_agents_read_worker_files"]);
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
  const programs = await (input.signIns ?? readableSignIns)();
  if (programs.length === 0) return { problems, warnings };
  const list = programs.join(", ");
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

/** What `ask` answers, asked once for each key. A failure is kept as well. */
function once<T>(ask: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (key) => {
    const answer = answers.get(key) ?? ask(key);
    answers.set(key, answer);
    return answer;
  };
}

/** {@link isPublic}, except that no answer at all throws: the job comes back and asks again. */
async function isPublicNow(host: CodeHost, repo: RepoRef): Promise<boolean> {
  try {
    return (await host.repo.isPublic?.(repo)) ?? true;
  } catch (error) {
    if (isHostError(error, "transient") || isHostError(error, "rate_limited")) throw error;
    return true;
  }
}

/**
 * The look of a job before it starts agents, behind the port `readingLook`.
 * It asks what the start asked, again: the version of the CLI and the
 * visibility of the repository can have changed under a running worker.
 *
 * Invariants:
 * - Only a repository that is in shadow mode NOW, by the answer of the write
 *   guard, is let through without a look. That is asked before every turn,
 *   including after the file moves the repository between shadow and live.
 *   A process that started in shadow cannot become live: the guard stays the
 *   stricter of the two, so this look is not the place that would allow it.
 * - Who may read outside is read from the file as it is now (`configNow`),
 *   not from the copy taken when the worker was composed.
 * - The code host and each CLI are asked at most once for a look.
 * - No answer of the code host is no permission: it throws, so the job comes
 *   back. A refusal to answer counts as public.
 */
export function createReadingLook(
  input: AgentReadingInput & { readonly forges: ForgeRegistry },
): () => ReadingLook {
  const { registry, platform, forges } = input;
  return () => {
    const versionOf = once((id) => versionNow(registry, id));
    const visible = new Map<string, Promise<boolean>>();
    return async ({ threadKey, repository, role, profile, runner }) => {
      const thread = parseThreadKey(threadKey);
      const repo =
        repository ??
        (thread === null
          ? null
          : {
              forgeId: thread.forgeId ?? forges.defaultForgeId,
              slug: thread.repo,
            });
      if (repo === null) return "not-accepted";
      const host = forges.get(repo.forgeId);
      if (writeModeOf(host, repo) === "shadow") return null;
      const { reads } = await readsOutsideHere(registry.get(runner), profile, platform, () =>
        versionOf(runner),
      );
      if (reads === "no") return null;
      const asked = visible.get(threadKey) ?? isPublicNow(host, repo);
      visible.set(threadKey, asked);
      if (await asked) return "public";
      const current = input.configNow?.() ?? input.config;
      const settings = configFor(current, repo.slug);
      const accepted: readonly string[] =
        settings?.forge === repo.forgeId ? settings.accept_agents_read_worker_files : [];
      if (!accepted.includes(role)) return "not-accepted";
      if (platform === "win32") return null;
      return (await (input.signIns ?? readableSignIns)()).length === 0 ? null : "sign-ins";
    };
  };
}
