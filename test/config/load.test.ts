import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stringify } from "yaml";
import { ConfigError } from "../../src/config/errors.js";
import {
  DEFAULT_FILE,
  ENV_FILE,
  ENV_INLINE,
  chooseOrigin,
  decodeInline,
  loadConfig,
  readSecret,
} from "../../src/config/load.js";
import { parseConfigText, readYaml } from "../../src/config/parse.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { minimal } from "./fixtures.js";

const yamlText = stringify(minimal());
const base64 = Buffer.from(yamlText, "utf8").toString("base64");

async function rejection(promise: Promise<unknown>): Promise<ConfigError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ConfigError, "expected a ConfigError");
    return error;
  }
  return assert.fail("expected a rejection");
}

describe("choosing where configuration comes from", () => {
  it("prefers the explicit path, then the environment, then the default file", () => {
    const env = { [ENV_FILE]: "from-env.yaml" };
    assert.deepEqual(chooseOrigin({ path: "given.yaml", env }), {
      kind: "file",
      path: "given.yaml",
      chosenBy: "option",
    });
    assert.deepEqual(chooseOrigin({ env }), {
      kind: "file",
      path: "from-env.yaml",
      chosenBy: "env",
    });
    assert.deepEqual(chooseOrigin({ env: {} }), {
      kind: "file",
      path: DEFAULT_FILE,
      chosenBy: "default",
    });
    assert.deepEqual(chooseOrigin({ env: { [ENV_INLINE]: yamlText } }), {
      kind: "env",
      name: ENV_INLINE,
      encoding: "yaml",
    });
    assert.deepEqual(chooseOrigin({ env: { [ENV_INLINE]: "  ", [ENV_FILE]: "" } }).kind, "file");
  });

  it("refuses to guess when both environment variables are set", () => {
    assert.throws(
      () => chooseOrigin({ env: { [ENV_INLINE]: yamlText, [ENV_FILE]: "a.yaml" } }),
      /not both/u,
    );
  });
});

describe("loading configuration", () => {
  it("loads from a file", async () => {
    const files = new FakeConfigFiles({ "hail.config.yaml": yamlText });
    const { config, origin } = await loadConfig({ env: {}, files });
    assert.equal(config.default_forge, "main");
    assert.equal(origin.kind, "file");
    assert.deepEqual(files.reads, ["hail.config.yaml"]);
  });

  it("loads entirely from the environment, inline or base64, without touching the file system", async () => {
    for (const value of [
      yamlText,
      base64,
      `base64:${base64}`,
      base64.replace(/(.{60})/gu, "$1\n"),
    ]) {
      const files = new FakeConfigFiles();
      const { config, origin } = await loadConfig({ env: { [ENV_INLINE]: value }, files });
      assert.ok(config.repos["octo-org/widgets"]);
      assert.equal(origin.kind, "env");
      assert.deepEqual(files.reads, []);
    }
    assert.equal(decodeInline(base64).encoding, "base64");
    assert.equal(decodeInline(yamlText).encoding, "yaml");
    const urlSafe = base64.replace(/\+/gu, "-").replace(/\//gu, "_");
    assert.equal(decodeInline(urlSafe).text, yamlText);
  });

  it("rejects a value that claims to be base64 and is not", () => {
    assert.throws(() => decodeInline("base64:not base64 at all!"), /not valid base64/u);
    assert.throws(() => decodeInline(Buffer.from([0xff, 0xfe, 0xfd]).toString("base64")), /UTF-8/u);
  });

  it("explains a missing file without echoing an environment value", async () => {
    const files = new FakeConfigFiles();
    const byDefault = await rejection(loadConfig({ env: {}, files }));
    assert.match(byDefault.message, /hail\.config\.yaml/u);
    assert.match(byDefault.message, /HAIL_CONFIG/u);
    const byEnv = await rejection(
      loadConfig({ env: { [ENV_FILE]: "private-place/conf.yaml" }, files }),
    );
    assert.match(byEnv.message, /HAIL_CONFIG_FILE/u);
    assert.ok(!byEnv.message.includes("private-place"));
  });

  it("reports validation problems from any source as a ConfigError", async () => {
    const error = await rejection(
      loadConfig({
        env: { [ENV_INLINE]: "version: 1\nsurprise: true\n" },
        files: new FakeConfigFiles(),
      }),
    );
    assert.ok(error.issues.some((issue) => issue.path === "surprise"));
  });
});

describe("reading YAML", () => {
  it("accepts CRLF line endings and a byte order mark", () => {
    const windows = `\uFEFF${yamlText.replace(/\n/gu, "\r\n")}`;
    assert.deepEqual(parseConfigText(windows), parseConfigText(yamlText));
  });

  it("reports a syntax error by position, never by quoting the source", () => {
    const marker = "do-not-echo-this-value";
    assert.throws(
      () => readYaml(`version: 1\r\nforges: [${marker}\r\n`),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /YAML syntax error .* at line \d+, column \d+/u);
        assert.ok(!error.message.includes(marker));
        return true;
      },
    );
  });

  it("rejects duplicate keys, merge keys, and documents that are not a mapping", () => {
    assert.throws(() => readYaml("jobs: {}\njobs: {}\n"), ConfigError);
    assert.throws(() => parseConfigText("- a\n- b\n"), /must be a mapping/u);
    assert.throws(() => parseConfigText(""), /must be a mapping/u);
    const merged = readYaml("base: &b { lease: 1m }\njobs:\n  <<: *b\n") as { jobs: object };
    assert.ok("<<" in merged.jobs, "a merge key is an ordinary (and therefore unknown) key");
    const bomb = [
      "a: &a [x, x, x, x, x, x, x, x, x]",
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]",
      "c: [*b, *b, *b, *b, *b, *b, *b, *b, *b]",
    ];
    assert.throws(() => readYaml(bomb.join("\n")), /aliases/u);
  });

  it("keeps on and off as text, so command tags and booleans cannot be confused", () => {
    assert.deepEqual(readYaml("a: on\nb: off\nc: yes\n"), { a: "on", b: "off", c: "yes" });
  });
});

describe("reading a referenced secret", () => {
  const files = new FakeConfigFiles({ "/run/secrets/hook": "invented-value\r\n" });
  const source = { env: { HAIL_HOOK: "invented-value" }, files };

  it("reads from the environment or a file, dropping one trailing line break", async () => {
    assert.equal(await readSecret("${env:HAIL_HOOK}", source), "invented-value");
    assert.equal(await readSecret("file:/run/secrets/hook", source), "invented-value");
  });

  it("names the missing variable and nothing else", async () => {
    assert.match(
      (await rejection(readSecret("${env:HAIL_MISSING}", source))).message,
      /HAIL_MISSING is not set/u,
    );
    assert.match((await rejection(readSecret("file:/nowhere", source))).message, /cannot be read/u);
    assert.match((await rejection(readSecret("literal", source))).message, /must be referenced/u);
  });
});
