import type { Exec } from "../../workspace/exec.js";
import { GitError, GitRunner } from "../../workspace/git.js";
import type { GitAuth } from "../../workspace/git.js";

/** How a remote answered: readable, not readable, or git itself could not be run. */
export type CloneAnswer = "readable" | "refused" | "no-answer" | "no-git";

/** Asks whether a remote can be read with the given credentials, or anonymously without any. */
export type CloneProbe = (remote: GitAuth) => Promise<CloneAnswer>;

const TIMEOUT_MS = 60_000;

/**
 * Asks with `git ls-remote`, which begins as a clone does and fetches nothing.
 *
 * Invariants:
 * - It never tries a write, and it says nothing about whether the credential could.
 * - The credential travels as in every other call of the host's git: in the
 *   environment of the child, never in an argument. What git prints is
 *   dropped, because the text is the remote's.
 */
export function gitCloneProbe(options: {
  readonly exec: Exec;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** An existing directory that is no repository. */
  readonly cwd: string;
}): CloneProbe {
  const { exec, hostEnv, cwd } = options;
  const git = new GitRunner({ exec, hostEnv });
  return async (auth) => {
    const call = { cwd, auth, transfer: true, timeoutMs: TIMEOUT_MS };
    try {
      await git.run(["ls-remote", "--", auth.url, "HEAD"], call);
      return "readable";
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      if (error.timedOut) return "no-answer";
      return error.exitCode === null ? "no-git" : "refused";
    }
  };
}
