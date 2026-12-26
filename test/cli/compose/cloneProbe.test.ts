import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gitCloneProbe } from "../../../src/cli/compose/cloneProbe.js";
import type { ExecResult, ExecSpec } from "../../../src/workspace/exec.js";

const ENDED: ExecResult = {
  ...{ exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") },
  ...{ timedOut: false, aborted: false, truncated: false },
};
const PASSWORD = "invented-clone-value";
const remote = {
  url: "https://forge.example/octo-org/widgets.git",
  credentials: { username: "x-access-token", password: PASSWORD },
};

async function probe(result: Partial<ExecResult>) {
  const seen: ExecSpec[] = [];
  const exec = {
    run: (spec: ExecSpec) => {
      seen.push(spec);
      return Promise.resolve({ ...ENDED, ...result });
    },
  };
  const answer = await gitCloneProbe({ exec, hostEnv: {}, cwd: "somewhere" })(remote);
  return { answer, seen };
}

describe("the question whether a repository can be cloned", () => {
  it("lists the remote's head once, with the credential only in the environment", async () => {
    const { answer, seen } = await probe({});
    assert.equal(answer, "readable");
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.args.slice(-4), ["ls-remote", "--", remote.url, "HEAD"]);
    assert.equal(JSON.stringify(seen[0]?.args).includes(PASSWORD), false);
    assert.match(seen[0]?.env["GIT_CONFIG_VALUE_0"] ?? "", /^Authorization: Basic /u);
  });

  it("tells a refusal, a silence and a missing git apart", async () => {
    assert.equal((await probe({ exitCode: 128 })).answer, "refused");
    assert.equal((await probe({ exitCode: null, timedOut: true })).answer, "no-answer");
    assert.equal((await probe({ exitCode: null, launchError: "not found" })).answer, "no-git");
  });
});
