import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { capabilityRows, formatCapabilityTable } from "../../../src/pipeline/consent/index.js";
import { checkConsentPolicy, defaultConsentPolicy } from "../../../src/pipeline/consent/index.js";
import { describeConsentPolicy } from "../../../src/pipeline/consent/index.js";
import { capabilities } from "./support.js";

describe("defaultConsentPolicy", () => {
  it("prefers label, then reviewer, then command", () => {
    assert.deepEqual(defaultConsentPolicy(capabilities()), { mode: "label", label: "bot" });
    assert.deepEqual(defaultConsentPolicy(capabilities({ labels: false })), { mode: "reviewer" });
    assert.deepEqual(
      defaultConsentPolicy(capabilities({ labels: false, reviewerRequest: false })),
      { mode: "command", on: "bot:on", off: "bot:off" },
    );
  });

  it("uses configured names", () => {
    const names = { label: "hail", on: "hail:on", off: "hail:off" };
    assert.deepEqual(defaultConsentPolicy(capabilities(), names), { mode: "label", label: "hail" });
  });

  it("always yields a policy the forge supports", () => {
    for (const labels of [true, false]) {
      for (const reviewerRequest of [true, false]) {
        const caps = capabilities({ labels, reviewerRequest });
        assert.deepEqual(checkConsentPolicy(defaultConsentPolicy(caps), caps), []);
      }
    }
  });
});

describe("checkConsentPolicy", () => {
  it("refuses a policy that needs a missing capability", () => {
    const bare = capabilities({ labels: false, reviewerRequest: false });
    assert.equal(checkConsentPolicy({ mode: "label", label: "bot" }, bare).length, 1);
    assert.equal(checkConsentPolicy({ mode: "reviewer" }, bare).length, 1);
    assert.deepEqual(checkConsentPolicy({ mode: "branch", pattern: "hail/*" }, bare), []);
  });

  it("refuses unusable names and patterns", () => {
    const caps = capabilities();
    assert.equal(checkConsentPolicy({ mode: "label", label: " " }, caps).length, 1);
    const labelPolicy = { mode: "label", label: "bot" } as const;
    assert.deepEqual(checkConsentPolicy(labelPolicy, caps, { labelAppliedBy: true }), []);
    assert.match(
      checkConsentPolicy(labelPolicy, caps, { labelAppliedBy: false }).join(" "),
      /who applied a label/u,
    );
    assert.deepEqual(checkConsentPolicy({ mode: "reviewer" }, caps, { labelAppliedBy: false }), []);
    assert.equal(checkConsentPolicy({ mode: "branch", pattern: "" }, caps).length, 1);
    assert.equal(checkConsentPolicy({ mode: "command", on: "go", off: "go" }, caps).length, 1);
    assert.equal(checkConsentPolicy({ mode: "command", on: "", off: "a b" }, caps).length, 2);
    assert.equal(checkConsentPolicy({ mode: "command", on: ">on", off: "off" }, caps).length, 1);
  });
});

describe("describeConsentPolicy", () => {
  it("names the act that opts a pull request in", () => {
    assert.match(describeConsentPolicy({ mode: "label", label: "bot" }), /label "bot"/u);
    assert.match(
      describeConsentPolicy({ mode: "command", on: "bot:on", off: "bot:off" }),
      /bot:on/u,
    );
  });
});

describe("capability table", () => {
  it("lists every capability once, with no fallback on a full forge", () => {
    const caps = capabilities();
    const rows = capabilityRows("main", "github", caps);
    assert.deepEqual(rows.map((row) => row.capability).sort(), Object.keys(caps).sort());
    assert.equal(
      rows.every((row) => row.fallback === null),
      true,
    );
  });

  it("states the fallback for each missing or weaker capability", () => {
    const rows = capabilityRows(
      "bb",
      "bitbucket",
      capabilities({
        labels: false,
        hiddenMarkers: false,
        threadResolve: false,
        drafts: "none",
        mergeHeadGuard: "emulated",
        mergeQueue: false,
        checks: false,
        requiredChecks: false,
        approvals: "unbound",
        webhookAuth: "none",
        editHistory: false,
        reviewerRequest: false,
        branchSync: false,
        issueSource: false,
        issueParts: false,
      }),
    );
    assert.equal(
      rows.every((row) => row.fallback !== null),
      true,
    );
    const of = (name: string) => rows.find((row) => row.capability === name);
    assert.equal(of("labels")?.value, "no");
    assert.equal(of("webhookAuth")?.fallback, "polling ingest");
    assert.equal(of("drafts")?.value, "none");
  });

  it("renders aligned plain text without trailing spaces", () => {
    const text = formatCapabilityTable(
      capabilityRows("main", "gitea", capabilities({ labels: false })),
    );
    const lines = text.split("\n");
    assert.equal(lines.length, 17);
    assert.match(lines[0] ?? "", /^forge +kind +capability +value +fallback$/u);
    assert.equal(
      lines.some((line) => /\s$/u.test(line)),
      false,
    );
    assert.equal(text.includes("\r"), false);
    const labels = lines.find((line) => line.includes("labels")) ?? "";
    assert.match(labels, /^main +gitea +labels +no +consent by reviewer request/u);
    assert.equal(labels.indexOf("no"), (lines[0] ?? "").indexOf("value"));
  });
});
