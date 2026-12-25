import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

import { isInside } from "./paths.js";

/**
 * How strongly a runner holds an agent to its directories. The same three
 * levels the runners declare; repeated here because this module does not
 * depend on the runners.
 */
export type RunnerEnforcement = "sandboxed" | "tool-policy" | "prompt-only";

/**
 * The operating-system identity agent processes run as.
 *
 * - `same-user`: the agent runs as the account the host runs as.
 * - `other-user`: the agent runs as a different account. On POSIX give its
 *   user id and every group id it belongs to, so permissions can be judged
 *   from the directory's mode.
 */
export type AgentIdentity =
  | { readonly kind: "same-user" }
  | {
      readonly kind: "other-user";
      readonly uid?: number;
      readonly gids?: readonly number[];
    };

/** What the preflight is asked. */
export interface RootIsolationQuery {
  readonly workRoot: string;
  readonly hostRoot: string;
  /** The weakest enforcement among the runners that may get a writable workspace. */
  readonly runnerEnforcement: RunnerEnforcement;
  readonly agentIdentity: AgentIdentity;
}

/**
 * One reason the host root is not isolated from agents.
 *
 * - `roots-overlap`: the roots are the same directory or one contains the other.
 * - `host-root-missing`: the host root does not exist or is not a directory.
 * - `host-root-writable-by-agent`: nothing stops an agent process writing
 *   the host root. The seal would detect a change; it would not prevent it.
 * - `cannot-verify`: the answer cannot be worked out from what was given
 *   (no user id, or a platform whose mode bits say nothing). Treat it as
 *   writable.
 */
export interface RootIsolationProblem {
  readonly code:
    "roots-overlap" | "host-root-missing" | "host-root-writable-by-agent" | "cannot-verify";
  /** A sentence for the operator. Names settings and directories' roles, never values of secrets. */
  readonly detail: string;
}

/** What the preflight reads from the file system. Only `stat` and `access`. */
export interface RootProbe {
  /** The directory's owner, group and mode, or `null` when it is not a directory. */
  stat(dir: string): Promise<{ uid: number; gid: number; mode: number } | null>;
  /** Whether the current process may write the directory. */
  canWrite(dir: string): Promise<boolean>;
  readonly platform: NodeJS.Platform;
}

/** The real probe. */
export const nodeRootProbe: RootProbe = {
  platform: process.platform,
  async stat(dir) {
    const info = await stat(dir).catch(() => null);
    return info?.isDirectory() === true ? { uid: info.uid, gid: info.gid, mode: info.mode } : null;
  },
  async canWrite(dir) {
    return access(dir, constants.W_OK).then(
      () => true,
      () => false,
    );
  },
};

/**
 * A startup check: can the agent's operating-system identity write the
 * host root? It reports problems and decides nothing. Composition refuses
 * roles that get a writable workspace while the list is not empty, unless
 * the operator explicitly accepts running with detection only.
 *
 * A `sandboxed` runner confines writes to the directories it was handed,
 * and no directory under the host root is ever handed over, so for such a
 * runner only the layout is checked. Below `sandboxed` the runner does not
 * stop a write, and file permissions are all that is left: an agent that
 * runs as the host's own account can write the host root whenever the host
 * can.
 *
 * It reads nothing but `stat` and `access` on the two roots and creates
 * nothing. An empty list means no problem was found, not a proof: access
 * control lists, a writable parent directory and privileged agents are
 * outside what it can see.
 */
export async function checkRootIsolation(
  query: RootIsolationQuery,
  probe: RootProbe = nodeRootProbe,
): Promise<RootIsolationProblem[]> {
  const problems: RootIsolationProblem[] = [];
  const work = path.resolve(query.workRoot);
  const host = path.resolve(query.hostRoot);
  const same = path.relative(work, host).length === 0 || work.toLowerCase() === host.toLowerCase();
  if (same || isInside(work, host) || isInside(host, work)) {
    problems.push({
      code: "roots-overlap",
      detail:
        "the host root and the work root must be separate directories, neither inside the other",
    });
  }
  const info = await probe.stat(host);
  if (info === null) {
    problems.push({
      code: "host-root-missing",
      detail: "the host root does not exist or is not a directory",
    });
    return problems;
  }
  if (query.runnerEnforcement === "sandboxed") return problems;

  const identity = query.agentIdentity;
  if (identity.kind === "same-user") {
    if (await probe.canWrite(host)) {
      problems.push({
        code: "host-root-writable-by-agent",
        detail:
          "agents run as the host's own account and the runner is not sandboxed, so an agent can write the host root; a change there would be detected, not prevented",
      });
    }
    return problems;
  }
  if (probe.platform === "win32" || identity.uid === undefined) {
    problems.push({
      code: "cannot-verify",
      detail:
        "whether the agent account can write the host root cannot be worked out here; check its permissions by hand",
    });
    return problems;
  }
  const gids = identity.gids ?? [];
  const writable =
    identity.uid === 0 ||
    (identity.uid === info.uid && (info.mode & 0o200) !== 0) ||
    (gids.includes(info.gid) && (info.mode & 0o020) !== 0) ||
    (info.mode & 0o002) !== 0;
  if (writable) {
    problems.push({
      code: "host-root-writable-by-agent",
      detail:
        "the agent account has write permission on the host root and the runner is not sandboxed; a change there would be detected, not prevented",
    });
  }
  return problems;
}
