import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { readFacts } from "../../scripts/status/facts.js";
import { STATUS_PAGE_PATH, renderStatusPage } from "../../scripts/status/render.js";
import { formatDedupeKey, formatThreadKey } from "../../src/util/threadKey.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git", ".claude", ".tools", "coverage"]);

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.toLowerCase().endsWith(".md") ? [path] : [];
  });
}

const STATUS_PAGE = join(ROOT, ...STATUS_PAGE_PATH.split("/"));

/**
 * The text of a page. The status page is read as its facts render today: the
 * committed one may be older and link to a file that has been renamed since.
 */
function read(path: string): string {
  if (path !== STATUS_PAGE) return readFileSync(path, "utf8");
  const facts = readFacts(ROOT);
  assert.ok(facts.ok, facts.ok ? "" : facts.problems.join("\n"));
  return renderStatusPage(facts.data, "2026-01-01");
}

/** Text with fenced code removed, so example links inside code are not checked. */
function prose(text: string): string {
  return text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gmu, "");
}

/** Heading anchors the way the code host derives them. */
function anchorsOf(text: string): Set<string> {
  const anchors = new Set<string>();
  for (const line of prose(text).split(/\r?\n/u)) {
    const heading = /^#{1,6}\s+(.*)$/u.exec(line);
    if (heading === null) continue;
    const title = (heading[1] ?? "")
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/[`*_]/gu, "")
      .replace(/[^\p{L}\p{N}\- ]/gu, "")
      .replace(/ /gu, "-");
    anchors.add(title);
  }
  return anchors;
}

function relativeLinks(text: string): string[] {
  return [...prose(text).matchAll(/\]\(([^)\s]+)\)/gu)]
    .map((match) => match[1] ?? "")
    .filter((target) => target !== "" && !/^[a-z][a-z0-9+.-]*:/iu.test(target));
}

const name = (path: string): string => relative(ROOT, path).split(sep).join("/");

describe("documentation", () => {
  const files = markdownFiles(ROOT);

  it("says GitHub assembles a CodeHost", () => {
    const text = read(join(ROOT, "src/forge/README.md"));
    assert.match(
      text,
      /GitHub, GitLab, Gitea\/Forgejo, Azure DevOps and Bitbucket Cloud each assemble a `CodeHost`/u,
    );
    assert.doesNotMatch(text, /no assembled `CodeHost`/u);
  });

  it("has no relative link to a missing file or heading", () => {
    const broken: string[] = [];
    for (const file of files) {
      for (const target of relativeLinks(read(file))) {
        const [path = "", fragment = ""] = target.split("#");
        const resolved = path === "" ? file : resolve(dirname(file), decodeURIComponent(path));
        if (!existsSync(resolved)) {
          broken.push(`${name(file)} -> ${target} (no such file)`);
        } else if (fragment !== "" && resolved.toLowerCase().endsWith(".md")) {
          if (!anchorsOf(read(resolved)).has(fragment)) {
            broken.push(`${name(file)} -> ${target} (no such heading)`);
          }
        }
      }
    }
    assert.deepEqual(broken, []);
  });

  it("lists every page under docs/ in the documentation index", () => {
    const docs = join(ROOT, "docs");
    const index = join(docs, "README.md");
    const linked = new Set(
      relativeLinks(read(index)).map((target) =>
        resolve(docs, decodeURIComponent(target.split("#")[0] ?? "")),
      ),
    );
    const unlisted = readdirSync(docs, { withFileTypes: true })
      .flatMap((entry) => {
        if (entry.isFile()) return entry.name.endsWith(".md") ? [join(docs, entry.name)] : [];
        // A directory counts as listed through its README or any page in it.
        if (entry.name === "decisions" || entry.name === "memory") return [];
        return markdownFiles(join(docs, entry.name));
      })
      .filter((page) => page !== index && !linked.has(page))
      .map(name);
    assert.deepEqual(unlisted, []);
  });

  it("links the deployment guide from the main README and the index", () => {
    assert.ok(relativeLinks(read(join(ROOT, "README.md"))).includes("docs/deployment.md"));
    assert.ok(relativeLinks(read(join(ROOT, "docs", "README.md"))).includes("deployment.md"));
  });

  it("describes dedupe keys the way the code builds them", () => {
    const text = read(join(ROOT, "docs", "architecture.md"));
    const head = formatDedupeKey(formatThreadKey("octo-org/widgets", 7), "pr.synchronize");
    const push = formatDedupeKey("octo-org/widgets", "push", "refs/heads/main");
    assert.equal(push, "octo-org/widgets:push:refs/heads/main");
    assert.ok(text.includes(`\`${head}\``), head);
    assert.ok(text.includes(`\`${push}\``), push);
    assert.doesNotMatch(text, /a push to a ref\) have no discriminator/u);
  });

  it("states the notice rule and the carry exception in the binding rules", () => {
    const agents = read(join(ROOT, "AGENTS.md"));
    assert.match(agents, /`refuse` always posts a notice/u);
    assert.match(agents, /`park` and `wait` post a notice only when/u);
    assert.match(agents, /`skip`, `retry` and `route` never post/u);
    assert.doesNotMatch(agents, /Every stop posts one clear notice/u);
    const carry =
      /a clean merge of the base branch into the pull request, where the files the base changed do not overlap the files the pull request changes/iu;
    assert.match(agents, carry);
    assert.match(read(join(ROOT, "docs", "concepts.md")), carry);
  });

  it("does not say the fixer pushes", () => {
    const readme = read(join(ROOT, "README.md"));
    assert.doesNotMatch(readme, /Fixer pushes/iu);
    assert.match(readme, /Host checks the commits and pushes them/u);
  });
});
