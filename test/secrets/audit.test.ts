import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  auditSecrets,
  collectConfigStrings,
  collectSecretReferences,
  expandSecretReferences,
  formatSecretsAudit,
  formatSecretsCheck,
  hasSecretReference,
  Secret,
  SecretError,
  secretUsage,
} from "../../src/secrets/index.js";
import type { SecretStatus } from "../../src/secrets/index.js";
import { inventedValue } from "../fakes/secrets.js";

const inline = inventedValue("inline", 44);
const config = {
  database: { url: "postgres://hail:${secret:db_password}@db.internal.example:5432/hail" },
  forges: {
    main: { kind: "github", token: "${secret:forge_token}", webhook_secret: "${secret: webhook }" },
    second: { kind: "gitea", token: "${secret:forge_token}" },
  },
  runners: [
    { id: "local", api_key: inline },
    { id: "other", note: "${secret:9bad}" },
  ],
  defaults: { label: "bot", max_rounds: 5 },
};
const strings = collectConfigStrings(config);
const references = collectSecretReferences(strings);

describe("secret references", () => {
  it("finds every reference with its configuration path", () => {
    assert.deepEqual(references, [
      { name: "db_password", path: "database.url" },
      { name: "forge_token", path: "forges.main.token" },
      { name: "webhook", path: "forges.main.webhook_secret" },
      { name: "forge_token", path: "forges.second.token" },
      { name: "9bad", path: "runners.1.note" },
    ]);
    assert.equal(hasSecretReference("plain ${not:a-secret}"), false);
  });

  it("expands references into a Secret that holds the whole string", async () => {
    const password = inventedValue("db");
    const lookups: string[] = [];
    const expanded = await expandSecretReferences(config.database.url, (name) => {
      lookups.push(name);
      return Promise.resolve(new Secret(password));
    });
    assert.ok(expanded instanceof Secret);
    assert.equal(expanded.reveal(), `postgres://hail:${password}@db.internal.example:5432/hail`);
    assert.equal(String(expanded).includes(password), false);
    assert.deepEqual(lookups, ["db_password"]);
  });

  it("refuses a malformed reference and passes a lookup failure through", async () => {
    await assert.rejects(
      expandSecretReferences("${secret:9bad}", () => Promise.resolve(new Secret("x"))),
      (error) => error instanceof SecretError && error.code === "invalid",
    );
    await assert.rejects(
      expandSecretReferences("${secret:gone}", () =>
        Promise.reject(new SecretError("not-declared", "secret 'gone' is not declared", "gone")),
      ),
      (error) => error instanceof SecretError && error.code === "not-declared",
    );
  });
});

describe("auditSecrets", () => {
  const audit = auditSecrets(["forge_token", "db_password", "spare"], references, strings);

  it("reports undeclared, unused, malformed and inline, sorted", () => {
    assert.deepEqual(audit, {
      undeclared: [{ name: "webhook", paths: ["forges.main.webhook_secret"] }],
      unused: ["spare"],
      inline: ["runners.0.api_key"],
      malformed: ["runners.1.note"],
      ok: false,
    });
  });

  it("does not flag a URL whose password is a reference, but flags a literal one", () => {
    assert.equal(audit.inline.includes("database.url"), false);
    const literal = auditSecrets(
      [],
      [],
      [
        {
          path: "database.url",
          value: `postgres://hail:${inventedValue("pw", 12)}@db.example:5432/hail`,
        },
      ],
    );
    assert.deepEqual(literal.inline, ["database.url"]);
    assert.equal(literal.ok, false);
  });

  it("passes when only an unused declaration remains", () => {
    const clean = auditSecrets(
      ["a", "b"],
      [{ name: "a", path: "x.y" }],
      [{ path: "x.y", value: "${secret:a}" }],
    );
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.unused, ["b"]);
    assert.match(
      formatSecretsAudit(clean),
      /warning: secret 'b' is declared but not used\nSecrets audit: warnings only\./u,
    );
  });

  it("formats findings with names and paths and never a value", () => {
    const text = formatSecretsAudit(audit);
    assert.equal(text.includes(inline), false);
    assert.deepEqual(text.split("\n"), [
      "error: secret 'webhook' is referenced at forges.main.webhook_secret but not declared",
      "error: runners.1.note has a ${secret:NAME} reference with a malformed name",
      "error: runners.0.api_key looks like an inline secret; declare it under secrets and refer to it as ${secret:NAME}",
      "warning: secret 'spare' is declared but not used",
      "Secrets audit: failed.",
    ]);
    assert.equal(formatSecretsAudit(auditSecrets([], [], [])), "Secrets audit: no problems found.");
  });
});

describe("formatSecretsCheck", () => {
  const now = new Date("2026-01-01T00:10:00.000Z");
  const statuses: SecretStatus[] = [
    {
      name: "forge_token",
      source: "env:HAIL_FORGE_TOKEN",
      scheme: "env",
      experimental: false,
      state: "ok",
      resolvedAt: new Date("2026-01-01T00:08:30.000Z"),
    },
    {
      name: "db_password",
      source: "vault:kv/hail#db",
      scheme: "vault",
      experimental: true,
      state: "access-denied",
      error: "secret 'db_password': the provider refused the request",
    },
    {
      name: "spare",
      source: "file:/run/secrets/spare",
      scheme: "file",
      experimental: false,
      state: "unresolved",
    },
  ];

  it("lists source, state, age and users, then the failures and a total", () => {
    const usage = secretUsage(references);
    assert.deepEqual(usage.get("forge_token"), ["forges.main", "forges.second"]);
    assert.deepEqual(formatSecretsCheck(statuses, usage, now).split("\n"), [
      "NAME         SOURCE                           STATE          AGE  USED BY",
      "forge_token  env:HAIL_FORGE_TOKEN             ok             90s  forges.main, forges.second",
      "db_password  vault:kv/hail#db (experimental)  access-denied  -    database.url",
      "spare        file:/run/secrets/spare          unresolved     -    (unused)",
      "db_password: secret 'db_password': the provider refused the request",
      "1 of 3 secrets resolve.",
    ]);
  });

  it("handles no declarations", () => {
    assert.equal(formatSecretsCheck([], new Map(), now), "No secrets are declared.");
  });
});
