import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { NodeExec } from "../../src/workspace/exec.js";
import { GitError, GitRunner } from "../../src/workspace/git.js";
import { TEST_IDENTITY } from "./support/harness.js";

/** A server that answers only `/old.git/info/refs` with a 301 to `/new.git`. */
async function redirecting(): Promise<{
  readonly origin: string;
  readonly paths: () => readonly string[];
  close(): Promise<void>;
}> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    const asked = url.split("?")[0] ?? url;
    paths.push(asked);
    if (asked.startsWith("/old.git/info/refs")) {
      const host = request.headers.host ?? "127.0.0.1";
      const target = url.replace("/old.git/", "/new.git/");
      response.writeHead(301, { Location: `http://${host}${target}` });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return {
    origin: `http://127.0.0.1:${String(address.port)}/old.git`,
    paths: () => paths,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

/** The calls so far must have stayed on the old address. */
function stayed(paths: readonly string[]): void {
  assert.ok(paths.some((asked) => asked.startsWith("/old.git/")));
  assert.equal(
    paths.some((asked) => asked.includes("/new.git")),
    false,
  );
}

describe("host git and a redirect", () => {
  it("does not follow one, on a fetch or a push, even when a file and the environment say to", async () => {
    const server = await redirecting();
    const dir = await mkdtemp(path.join(tmpdir(), "hail-git-redirect-"));
    const git = new GitRunner({ exec: new NodeExec(), hostEnv: process.env });
    const local = { cwd: dir };
    // Both say to follow. The runner's `-c` has to win, or the test sees `/new.git`.
    const stubborn = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.followRedirects",
      GIT_CONFIG_VALUE_0: "true",
    };
    const refused = async (args: readonly string[]): Promise<void> => {
      const before = server.paths().length;
      await assert.rejects(
        git.run(args, { ...local, auth: { url: server.origin }, transfer: true, env: stubborn }),
        (error: unknown) => {
          assert.ok(error instanceof GitError);
          assert.equal(error.retryClass, "fatal");
          assert.match(error.message, /address of the repository has changed/u);
          assert.match(error.message, /http\.followRedirects/u);
          assert.equal(error.message.includes("new.git"), false);
          assert.equal(error.stderr.includes("new.git"), false);
          return true;
        },
      );
      stayed(server.paths().slice(before));
    };
    try {
      await git.run(["init", "--quiet", "--initial-branch=main", "--", dir], local);
      await git.run(["config", "http.followRedirects", "true"], local);
      await git.run(["commit", "--allow-empty", "-m", "probe"], {
        ...local,
        identity: TEST_IDENTITY,
      });
      await refused(["fetch", "--", server.origin]);
      await refused(["push", "--", server.origin, "HEAD:refs/heads/main"]);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
