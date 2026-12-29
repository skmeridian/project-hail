import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { commitText as scriptCommit, writeBuildCommit } from "../../scripts/write-build-commit.mjs";
import {
  commitText,
  formatVersion,
  plainVersion,
  sourceModule,
  versionOf,
} from "../../src/cli/buildVersion.js";
import { reportVersion } from "../../src/cli/reportFile.js";

const HEX = "ab".repeat(20);

describe("hail --version", () => {
  it("names the package version and a forty-digit commit, or unknown", () => {
    assert.equal(formatVersion("0.0.0", HEX), `0.0.0 (${HEX})`);
    assert.equal(formatVersion("0.0.0", "nope"), "0.0.0 (unknown)");
    assert.equal(formatVersion("0.0.0", `  ${HEX.toUpperCase()}\n`), `0.0.0 (${HEX})`);
    assert.equal(commitText("nope"), scriptCommit("nope"));
    assert.equal(commitText(HEX.toUpperCase()), scriptCommit(HEX.toUpperCase()));
    const SHA256 = "cd".repeat(32);
    assert.equal(formatVersion("0.0.0", SHA256), `0.0.0 (${SHA256})`);
    assert.equal(commitText(SHA256), scriptCommit(SHA256));
    assert.equal(plainVersion(`0.0.0 (${SHA256})`), `0.0.0 (${SHA256})`);
  });

  it("reads the source commit when the file is under src/cli, and the built file otherwise", () => {
    const source = path.join("work", "src", "cli", "main.ts");
    const built = path.join("work", "dist", "cli", "main.js");
    assert.equal(sourceModule(source), true);
    assert.equal(sourceModule(built), false);
    let sourceReads = 0;
    let builtReads = 0;
    const fromSource = versionOf({
      moduleFile: source,
      pkg: "0.0.0",
      readSource: () => {
        sourceReads += 1;
        return HEX;
      },
      readBuilt: () => {
        builtReads += 1;
        return "ff".repeat(20);
      },
    });
    assert.equal(fromSource, `0.0.0 (${HEX})`);
    assert.equal(sourceReads, 1);
    assert.equal(builtReads, 0);
    const fromBuild = versionOf({
      moduleFile: built,
      pkg: "0.0.0",
      readSource: () => {
        throw new Error("git must not run");
      },
      readBuilt: () => "cd".repeat(20),
    });
    assert.equal(fromBuild, `0.0.0 (${"cd".repeat(20)})`);
    const missing = versionOf({
      moduleFile: source,
      pkg: "0.0.0",
      readSource: () => {
        throw new Error("no git");
      },
      readBuilt: () => HEX,
    });
    assert.equal(missing, "0.0.0 (unknown)");
  });

  it("prints a stored version only when it is plain", () => {
    assert.equal(plainVersion("0"), "0");
    assert.equal(plainVersion(`0.0.0 (${HEX})`), `0.0.0 (${HEX})`);
    assert.equal(plainVersion("  0.0.0   (unknown) "), "0.0.0 (unknown)");
    assert.equal(plainVersion("evil\nline"), "?");
    assert.equal(plainVersion("postgres://db.example.test/hail"), "?");
    const releaseCandidate = `0.1.0-rc.1 (${HEX})`;
    assert.equal(formatVersion("0.1.0-rc.1", HEX), releaseCandidate);
    assert.equal(plainVersion(releaseCandidate), releaseCandidate);
    assert.equal(reportVersion(releaseCandidate), releaseCandidate);
  });

  it("the build writes the commit the script was given and does not change a worktree", () => {
    const root = mkdtempSync(path.join(tmpdir(), "hail-commit-"));
    try {
      const dest = writeBuildCommit(root, () => HEX);
      assert.equal(readFileSync(dest, "utf8"), `${HEX}\n`);
      assert.equal(
        writeBuildCommit(root, () => {
          throw new Error("git failed");
        }) && readFileSync(dest, "utf8"),
        "unknown\n",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as {
      scripts: { build: string };
    };
    assert.match(
      pkg.scripts.build,
      /tsc -p tsconfig\.build\.json && node scripts\/write-build-commit\.mjs/u,
    );
    const script = readFileSync(
      new URL("../../scripts/write-build-commit.mjs", import.meta.url),
      "utf8",
    );
    assert.match(script, /rev-parse/u);
    assert.match(script, /GIT_OPTIONAL_LOCKS/u);
    assert.doesNotMatch(script, /\bgit\s+(add|commit|push|checkout|reset|clean)\b/u);
  });

  it("reads real temporary repositories using both git object formats", async () => {
    const { execFileSync } = await import("node:child_process");
    for (const format of ["sha1", "sha256"]) {
      const root = mkdtempSync(path.join(tmpdir(), "hail-object-format-"));
      try {
        execFileSync("git", ["init", "--object-format", format, root], { stdio: "ignore" });
        execFileSync(
          "git",
          [
            "-C",
            root,
            "-c",
            "user.name=Alice",
            "-c",
            "user.email=bot@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
          ],
          { stdio: "ignore" },
        );
        const ref = readFileSync(path.join(root, ".git", "HEAD"), "utf8")
          .trim()
          .slice(5);
        const id = readFileSync(path.join(root, ".git", ref), "utf8").trim();
        assert.equal(id.length, format === "sha1" ? 40 : 64);
        assert.equal(
          readFileSync(
            writeBuildCommit(root, () => id),
            "utf8",
          ),
          `${id}\n`,
        );
        assert.equal(
          readFileSync(
            writeBuildCommit(root, () => "unavailable", { HAIL_BUILD_COMMIT: `${id}+changed` }),
            "utf8",
          ),
          `${id}+changed\n`,
        );
        assert.equal(
          readFileSync(
            writeBuildCommit(root, () => id, { HAIL_BUILD_COMMIT: "invalid" }),
            "utf8",
          ),
          "unknown\n",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
