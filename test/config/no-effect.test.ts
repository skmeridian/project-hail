import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  noEffectWarnings,
  SETTINGS_WITHOUT_EFFECT,
  valuesAt,
} from "../../src/config/checks/noEffect.js";
import { checkConfig } from "../../src/config/check.js";
import { toJsonSchema } from "../../src/config/jsonSchema.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const table = readFileSync(path.join(root, "docs", "configuration.md"), "utf8").split(/\r?\n/u);
const nameOf = (setting: string): string => setting.split(".").at(-1) ?? "";
const listed = SETTINGS_WITHOUT_EFFECT.map((entry) => entry.path);

/** The code that could act on a setting: all of `src` but the configuration loader, without comments. */
const text = (function read(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return file === path.join(root, "src", "config") ? "" : read(file);
      return entry.name.endsWith(".ts") ? readFileSync(file, "utf8") : "";
    })
    .join("\n");
})(path.join(root, "src"))
  .replace(/\/\*[\s\S]*?\*\//gu, "")
  .replace(/^\s*\/\/.*$/gmu, "");
/** How often each word occurs, without the import and re-export lists. */
const uses = new Map<string, number>();
for (const [word] of text
  .replace(/^(?:import|export) (?:type )?\{[^}]*\} from .*$/gmu, "")
  .matchAll(/\w+/gu)) {
  uses.set(word, (uses.get(word) ?? 0) + 1);
}
/** {@link text} without the exported functions nobody uses: a mapper that is never called reads nothing. */
const code = text.replace(
  /^export (?:async )?function (\w+)[\s\S]*?^\}$/gmu,
  (whole, name: string) => (uses.get(name) === 1 ? "" : whole),
);
const named = (name: string): boolean => new RegExp(`\\b${name}\\b`, "u").test(code);

/** Every setting in the published schema, as a path with `*` for any key. */
function settings(): ReadonlySet<string> {
  const schema = toJsonSchema() as Raw;
  const found = new Set<string>();
  const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null;
  const walk = (node: unknown, at: readonly string[], refs: readonly string[]): void => {
    if (Array.isArray(node)) {
      for (const part of node) walk(part, at, refs);
      return;
    }
    if (!isRaw(node)) return;
    const { $ref: ref } = node;
    if (typeof ref === "string" && !refs.includes(ref)) {
      const target = ref.replace(/^#\//u, "").split("/");
      const next = target.reduce<unknown>((part, key) => (isRaw(part) ? part[key] : null), schema);
      walk(next, at, [...refs, ref]);
    }
    for (const key of ["anyOf", "oneOf", "allOf"]) walk(node[key], at, refs);
    walk(node["additionalProperties"], [...at, "*"], refs);
    for (const [key, value] of Object.entries(
      isRaw(node["properties"]) ? node["properties"] : {},
    )) {
      found.add([...at, key].join("."));
      walk(value, [...at, key], refs);
    }
  };
  walk(schema, [], []);
  return found;
}

/**
 * Settings on the list whose name is also an ordinary word in the code. The
 * name says nothing about them: each was read by hand when it was added.
 */
const COMMON_NAMES = new Set([
  ...["enabled", "webhook", "lookback", "max_size", "level", "sinks", "exporter", "endpoint"],
  // Website-change guard names are read in the configuration rules, which this scan excludes.
  ...["accounts", "max", "models", "loosen"],
  ...["headers", "incremental", "waive", "review", "gate", "drain_timeout"],
  // The pull request opt-in label, and words the build settings share with other code.
  ...["label", "order", "attempts", "oversized"],
  ...["jobs", "effects", "audit", "usage", "deliveries", "max_age", "agent_runs"],
  // `sync` has it as well; the word that is read belongs to `jobs`.
  "max_attempts",
  // Also a type of rule in a GitHub ruleset, which the host's rules are read by.
  "max_file_size",
  // The new roles, and an adapter mode of the same words. Nothing runs the roles.
  "plan",
  "build",
]);

/**
 * What these tests prove, and what they do not. They compare names. A setting
 * whose name appears nowhere outside the loader cannot have an effect, and
 * has to be on the list. An exported function that nothing uses does not count
 * as code. A name that does appear proves nothing: the word may mean something
 * else, and a value that is read may still be ignored.
 */
/** The one code host of {@link minimal}, as one whose commits Hail does not read. */
const GITLAB = {
  forges: {
    main: {
      kind: "gitlab",
      auth: { type: "token", token: "${env:HAIL_GITLAB_TOKEN}" },
      bot_id: "4000",
      webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
    },
  },
};

describe("the list of settings without effect", () => {
  it("warns when website changes are enabled without allowed accounts", () => {
    const config = parseConfig(minimal({ website: { changes: { enabled: true } } }));
    assert.ok(
      noEffectWarnings(config).some(
        ({ path, message }) =>
          path === "website.changes.accounts" && message.includes("nobody can change"),
      ),
    );
  });
  it("holds every setting whose name appears nowhere in the code that could act on it", () => {
    // Two fill `authz.roles` inside the loader. `tenant_id` belongs to a kind of forge the start refuses.
    const elsewhere = ["maintainers", "command_authors", "tenant_id", "loosen"];
    const missing = [...settings()]
      .filter((setting) => !/^(?:defaults|secrets\.providers)\b/u.test(setting))
      .map((setting) => setting.replace(/\.roles\.\w+\./u, ".roles.*."))
      .filter((setting) => nameOf(setting) !== "*" && !named(nameOf(setting)))
      .filter((setting) => !elsewhere.includes(nameOf(setting)) && !listed.includes(setting));
    assert.deepEqual(
      missing,
      [],
      "add these to SETTINGS_WITHOUT_EFFECT and mark their rows, or build them",
    );
  });

  it("holds nothing the code names, unless the name is an ordinary word", () => {
    const built = SETTINGS_WITHOUT_EFFECT.filter(({ blocks }) => blocks !== true)
      .map((entry) => nameOf(entry.path))
      .filter((name) => named(name) && !COMMON_NAMES.has(name));
    assert.deepEqual(built, [], "take these off SETTINGS_WITHOUT_EFFECT and unmark their rows");
  });

  it("names settings that exist, with their real defaults", () => {
    const model = {
      type: "direct",
      api: "openai-compatible",
      model: "example",
      base_url: "https://model.example.net",
    };
    const cli = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
    const config = parseConfig(
      minimal({ agents: { helper: cli, model }, website: { changes: {} } }),
    );
    const all = settings();
    for (const { path: setting, normal } of SETTINGS_WITHOUT_EFFECT) {
      const known = setting.replace(".roles.*.", ".roles.review.");
      assert.ok(all.has(known), `${setting} is not in the schema`);
      const values = valuesAt(config, setting.split(".")).map(({ value }) => value);
      assert.deepEqual(values, normal === undefined ? [] : values.map(() => normal), setting);
      if (normal !== undefined) assert.notEqual(values.length, 0, setting);
    }
  });

  it("agrees with the marks in docs/configuration.md", () => {
    let section = "";
    const marked = new Set<string>();
    for (const line of table) {
      section = /^#{2,3} `(\w+)`/u.exec(line)?.[1] ?? section;
      const key = /^\| `([\w.]+)`/u.exec(line)?.[1];
      if (key !== undefined && /\*\*(?:No effect|Not built) yet[.:]\*\*/u.test(line)) {
        marked.add(`${section}.${key}`);
      }
    }
    const rows = listed
      // An option of one kind of login, described in a row about all of them.
      .filter((setting) => !setting.endsWith(".installation_id"))
      .map((setting) => setting.replace(/^repos\.\*\./u, "").replace(/\.\*\./gu, "."));
    assert.deepEqual([...marked].sort(), rows.sort());
  });
});

describe("hail config check, for a setting without effect", () => {
  const warned = (patch: Raw): string[] =>
    checkConfig(minimal(patch))
      .warnings.filter(({ message }) =>
        /effect yet|not built yet|treats as|does not check|no effect (?:on|for)/u.test(message),
      )
      .map(({ path: at, message }) => `${at} ${message}`);
  const repo = (settingsOf: Raw): string[] => warned({ repos: { "octo-org/widgets": settingsOf } });

  it("warns when it is changed, and is quiet about defaults and repositories that are off", () => {
    assert.deepEqual(warned({}), []);
    assert.deepEqual(repo({ review: { skip_paths: [] }, merge: { co_author_trailers: true } }), []);
    const [skip = "", ...others] = repo({ review: { skip_paths: ["docs/**"] } });
    assert.deepEqual(others, []);
    assert.match(skip, /octo-org\/widgets.*review\.skip_paths is set and has no effect yet:/u);
    assert.deepEqual(repo({ mode: "off", review: { skip_paths: ["docs/**"] } }), []);
    assert.match(warned({ supervisor: { version_file: "VERSION" } })[0] ?? "", /version_file/u);
  });

  it("says once how many repositories share it", () => {
    const own = { merge: { ready_label: "ready" } };
    const found = warned({ repos: { "octo-org/a": own, "octo-org/b": own, "octo-org/c": {} } });
    assert.equal(found.length, 1);
    assert.match(found[0] ?? "", /octo-org\/a.*\(and in 1 more places\)/u);
  });

  it("says that a promise of protection is not kept but refused", () => {
    const [first = "", ...others] = repo({
      gate: { on_unreadable: { "checks-green": "refuse" } },
    });
    assert.deepEqual(others, []);
    assert.match(first, /not built yet.*every merge is refused/u);
  });

  it("is quiet about the rules that are checked, and about required approvals", () => {
    const rules = { "conventional-title": "required", "linked-issue": { mode: "advisory" } };
    assert.deepEqual(repo({ rules, approval: { human_approvals: 1 } }), []);
  });

  it("says that an advisory rule and a finding for a risky change report nothing", () => {
    const finding = { id: "ci-files", paths: ["ci/**"], action: "finding" };
    const settings = {
      rules: { "conventional-title": "advisory", "commit-signoff": { mode: "advisory" } },
      security: { risky_changes: [finding] },
    };
    const [risky = "", ...others] = repo(settings);
    assert.deepEqual(others, []);
    const [rules = "", ...rest] = warned({ ...GITLAB, repos: { "octo-org/widgets": settings } });
    assert.equal(rest.length, 1);
    assert.match(rules, /rules\.commit-signoff is set, but .*reports nothing$/u);
    assert.match(risky, /risky_changes\.ci-files is set, but .*raises no finding for it$/u);
    const quiet = (one: Raw) => warned({ ...GITLAB, repos: { "octo-org/widgets": one } });
    assert.deepEqual(quiet({ rules: { "commit-signoff": "off" } }), []);
    assert.deepEqual(quiet({ mode: "off", rules: { "commit-signoff": "advisory" } }), []);
  });

  it("says once that required rules it does not check refuse every merge, and nothing about a risky change that needs an approval", () => {
    const approval = { id: "ci-files", paths: ["ci/**"], action: "require-approval" };
    const settings = {
      rules: { "conventional-title": "required", "commit-signoff": { mode: "required" } },
      security: { risky_changes: [approval] },
    };
    assert.deepEqual(repo(settings), [], "GitHub names the commits, so the rule is checked");
    const [line = "", ...others] = warned({ ...GITLAB, repos: { "octo-org/widgets": settings } });
    assert.deepEqual(others, []);
    assert.match(line, /commit-signoff is set, but .*refuses every merge$/u);
    const two = warned({
      ...GITLAB,
      repos: { "octo-org/widgets": settings, "octo-org/gadgets": settings },
    });
    assert.equal(two.length, 1);
    assert.match(two[0] ?? "", /Set in 2 repositories$/u);
  });

  it("says that teams give nobody a role on GitHub", () => {
    const [line = "", ...others] = repo({
      authz: { roles: { maintainer: { teams: ["widget-owners"] } } },
    });
    assert.deepEqual(others, []);
    assert.match(line, /authz\.roles\.maintainer\.teams is set, but it has no effect on GitHub/u);
  });

  it("says that the role for conflicts does not rotate, and only where that is set", () => {
    const roles = (resolve: Raw) => ({
      roles: { review: { agents: ["helper"] }, fix: { agents: ["helper"] }, resolve },
    });
    const [line = "", ...others] = repo(roles({ agents: ["helper"], rotate_every_rounds: 1 }));
    assert.deepEqual(others, []);
    assert.match(
      line,
      /roles\.resolve\.rotate_every_rounds is set, but it has no effect for this/u,
    );
    assert.deepEqual(repo(roles({ agents: ["helper"] })), []);
  });

  it("warns about a secret store and about trusting an author", () => {
    const vault = { address: "https://vault.example.net", token: "${env:HAIL_VAULT_TOKEN}" };
    assert.match(warned({ secrets: { providers: { vault } } })[0] ?? "", /no secret store/u);
    assert.match(repo({ trust: { body_trust: "author" } })[0] ?? "", /treats as last-editor/u);
    assert.deepEqual(repo({ trust: { body_trust: "none" } }), []);
  });
});
