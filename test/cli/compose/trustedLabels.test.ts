import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createTrustedLabels,
  labelGrant,
  trustedLabelNames,
} from "../../../src/cli/compose/trustedLabels.js";
import { parseConfig } from "../../../src/config/parse.js";
import type {
  CodeHost,
  ConsentGrant,
  ForgeRegistry,
  PullRequest,
} from "../../../src/forge/types.js";
import { chooseRole } from "../../../src/runners/choice.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";

const grant = (id: string, login: string, isBot?: boolean): ConsentGrant => ({
  actor: { id, login, ...(isBot === undefined ? {} : { isBot }) },
  at: "2026-01-01T00:00:00Z",
});

const pull = {
  labels: ["Bug"],
  ref: { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 },
} as unknown as PullRequest;

function withAuthz(authz: Raw): Raw {
  const base = minimal();
  return { ...base, defaults: { ...(base["defaults"] as Raw), authz } };
}

function registry(appliedBy?: () => Promise<ConsentGrant | null>): ForgeRegistry {
  const host = {
    prs: { get: () => Promise.resolve(pull) },
    ...(appliedBy === undefined ? {} : { editHistory: { labelAppliedBy: () => appliedBy() } }),
  } as unknown as CodeHost;
  return { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
}

describe("labelGrant", () => {
  it("grants a person who is already high enough", () => {
    assert.equal(
      labelGrant({ role: "maintainer", unreadable: ["forge-permission"] }, "maintainer"),
      true,
    );
  });

  it("fails closed when an unread source could still raise a low role", () => {
    assert.equal(
      labelGrant({ role: "none", unreadable: ["forge-permission"] }, "maintainer"),
      null,
    );
  });

  it("refuses a known account that is too low", () => {
    assert.equal(labelGrant({ role: "contributor", unreadable: [] }, "maintainer"), false);
  });
});

describe("trustedLabelNames", () => {
  it("keeps granted labels in the pull request's spelling", () => {
    assert.deepEqual(
      trustedLabelNames(
        ["Bug", "wontfix"],
        ["bug"],
        [
          { label: "Bug", granted: true },
          { label: "wontfix", granted: false },
        ],
      ),
      ["Bug"],
    );
  });

  it("returns null when one present wanted label cannot be judged", () => {
    assert.equal(trustedLabelNames(["Bug"], ["bug"], [{ label: "Bug", granted: null }]), null);
  });

  it("returns an empty list when no wanted label is present", () => {
    assert.deepEqual(trustedLabelNames(["other"], ["bug"], []), []);
  });

  it("judges case variants by their exact spelling and retains any granted spelling", () => {
    const facts = [
      { label: "Bug", granted: false },
      { label: "bug", granted: true },
      { label: "fast", granted: true },
    ] as const;
    assert.deepEqual(trustedLabelNames(["Bug", "bug", "fast"], ["bug", "fast"], facts), [
      "bug",
      "fast",
    ]);
    assert.deepEqual(trustedLabelNames(["bug", "Bug", "fast"], ["bug", "fast"], facts), [
      "bug",
      "fast",
    ]);
    const labels = trustedLabelNames(["Bug", "bug", "fast"], ["bug", "fast"], facts);
    assert.equal(
      chooseRole({
        assignment: {
          role: "review",
          profile: "read-only",
          runners: ["alpha"],
          failover: [],
          when: [
            { labels: ["bug"], agents: ["beta"] },
            { labels: ["fast"], agents: ["gamma"] },
          ],
        },
        turns: [],
        breakers: [],
        enforcement: { alpha: "sandboxed", beta: "sandboxed", gamma: "sandboxed" },
        labels,
      }).agent,
      "beta",
    );
  });
});

describe("createTrustedLabels", () => {
  const read = (configText: Raw, appliedBy: (() => Promise<ConsentGrant | null>) | undefined) =>
    createTrustedLabels(parseConfig(configText), registry(appliedBy));

  it("accepts a label a listed maintainer set", async () => {
    const labels = await read(minimal(), () => Promise.resolve(grant("1001", "alice")))(
      "octo-org/widgets#7",
      "review",
      ["bug"],
    );
    assert.deepEqual(labels, ["Bug"]);
  });

  it("ignores a label set by someone who may not command the role", async () => {
    const labels = await read(minimal(), () => Promise.resolve(grant("9", "mallory")))(
      "octo-org/widgets#7",
      "fix",
      ["bug"],
    );
    assert.deepEqual(labels, []);
  });

  it("ignores a bot without failing the whole read", async () => {
    const labels = await read(minimal(), () =>
      Promise.resolve(grant("4000", "hail-bot[bot]", true)),
    )("octo-org/widgets#7", "review", ["bug"]);
    assert.deepEqual(labels, []);
  });

  it("returns null when who set the label cannot be read", async () => {
    const missing = await read(minimal(), () => Promise.resolve(null))(
      "octo-org/widgets#7",
      "review",
      ["bug"],
    );
    assert.equal(missing, null);
    const unspoken = await read(minimal(), undefined)("octo-org/widgets#7", "review", ["bug"]);
    assert.equal(unspoken, null);
  });

  it("returns null when an unread permission could still raise the account", async () => {
    const labels = await read(withAuthz({ forge_permission: { enabled: true } }), () =>
      Promise.resolve(grant("9", "mallory")),
    )("octo-org/widgets#7", "review", ["bug"]);
    assert.equal(labels, null);
  });
});
