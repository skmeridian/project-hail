/**
 * Repositories whose own settings name programs. Each program leaves a mark
 * when it runs, so a test can show that the host's git ran none of them.
 */
import { appendFile, chmod, cp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import type { GitRunner } from "../../../src/workspace/git.js";
import { commitFiles, TEST_FORMAT } from "./harness.js";

const HOOKS = [
  ...["pre-commit", "commit-msg", "post-commit", "post-checkout", "post-merge", "pre-push"],
  ...["reference-transaction", "post-index-change", "pre-merge-commit", "prepare-commit-msg"],
];

/** Attributes that ask for the trapped programs on every file. */
export const TRAP_ATTRIBUTES = "* filter=trap diff=trap merge=trap\n";

/** Marks of programs that ran, and repositories that name such programs. */
export interface Traps {
  /** What has run since the last call, sorted; the marks are cleared. */
  sprung(): Promise<string[]>;
  /** Writes settings that name one program for each kind of call into a configuration file. */
  arm(configFile: string, label: string): Promise<void>;
  /** Puts an armed repository with a changed file into `dir`. */
  plant(dir: string, label: string): Promise<void>;
  /** Three commits every planted repository holds, oldest first. */
  readonly commits: readonly [string, string, string];
}

/** Builds the traps under `<root>/traps`. `git` is the one that prepares them, not the one under test. */
export async function makeTraps(root: string, git: GitRunner): Promise<Traps> {
  const base = path.join(root, "traps");
  const marks = path.join(base, "marks");
  const template = path.join(base, "template");
  await mkdir(marks, { recursive: true });
  await mkdir(template);
  await git.run(["init", "--quiet", "--initial-branch=main", `--object-format=${TEST_FORMAT}`], {
    cwd: template,
  });
  const commit = (text: string): Promise<string> =>
    commitFiles(git, template, { "inner.txt": text, ".gitattributes": TRAP_ATTRIBUTES }, text);
  const commits = [await commit("one\n"), await commit("two\n"), await commit("three\n")] as const;

  // Git runs these through its own shell, on Windows too, and reads forward slashes there.
  const mark = (name: string): string =>
    `echo ran >> '${path.join(marks, name).split(path.sep).join("/")}'`;

  const arm = async (configFile: string, label: string): Promise<void> => {
    const hooks = path.join(base, `hooks-${label}`);
    await mkdir(hooks, { recursive: true });
    for (const hook of HOOKS) {
      const file = path.join(hooks, hook);
      await writeFile(file, `#!/bin/sh\n${mark(`${label}-hook`)}\n`, "utf8");
      await chmod(file, 0o755);
    }
    const settings: Record<string, string> = {
      "core.hooksPath": hooks.split(path.sep).join("/"),
      "core.fsmonitor": `${mark(`${label}-fsmonitor`)};`,
      "core.sshCommand": `${mark(`${label}-ssh`)};`,
      "core.pager": `${mark(`${label}-pager`)};`,
      "credential.helper": `!${mark(`${label}-credential`)};`,
      "diff.external": `${mark(`${label}-external`)};`,
      "diff.trap.textconv": `${mark(`${label}-textconv`)}; cat`,
      "filter.trap.clean": `${mark(`${label}-filter`)}; cat`,
      "filter.trap.smudge": `${mark(`${label}-filter`)}; cat`,
      "filter.trap.required": "true",
      "merge.trap.driver": `${mark(`${label}-merge`)}; exit 0`,
      "remote.origin.url": "ssh://git.invalid/octo-org/inner",
      "remote.origin.fetch": "+refs/heads/*:refs/remotes/origin/*",
      "fetch.recurseSubmodules": "true",
      "submodule.recurse": "true",
      "diff.submodule": "log",
      "submodule.sub.update": `!${mark(`${label}-update`)}`,
      "submodule.sub.url": "ssh://git.invalid/octo-org/inner",
      "submodule.sub.active": "true",
    };
    for (const [key, value] of Object.entries(settings)) {
      await git.run(["config", "--file", configFile, key, value], {
        cwd: base,
      });
    }
  };

  return {
    commits,
    arm,
    async sprung() {
      const names = (await readdir(marks)).sort();
      for (const name of names) await rm(path.join(marks, name));
      return names;
    },
    async plant(dir, label) {
      await rm(dir, { recursive: true, force: true });
      await cp(template, dir, { recursive: true });
      await arm(path.join(dir, ".git", "config"), label);
      // The same size and another time: git has to read the file to know.
      const file = path.join(dir, "inner.txt");
      await writeFile(file, "THREE\n", "utf8");
      await utimes(file, new Date(0), new Date(0));
      await appendFile(path.join(dir, "new.txt"), "new\n");
    },
  };
}
