import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fingerprintFinding } from "../../../src/pipeline/protocol/index.js";
import * as protocol from "../../../src/pipeline/protocol/index.js";
import { FINGERPRINT_LINE_WINDOW, sameFinding } from "../../../src/pipeline/types.js";

const base = { title: "Retry loop never stops", file: "src/widgets/retry.ts", line: 40 };

describe("fingerprintFinding", () => {
  it("fills in the contract's fingerprint and ignores wording noise", () => {
    const print = fingerprintFinding(base, "internal");
    assert.deepEqual(
      { source: print.source, path: print.path, line: print.line },
      { source: "internal", path: "src/widgets/retry.ts", line: 40 },
    );
    assert.match(print.titleHash, /^[0-9a-f]{16}$/u);
    assert.deepEqual(fingerprintFinding({ ...base }, "internal"), print);
    const noisy = {
      ...base,
      title: "  retry LOOP — never stops!",
      file: "./src\\widgets\\retry.ts",
    };
    assert.deepEqual(fingerprintFinding(noisy, "internal"), print);
  });

  it("changes with the title or the file, and uses null for no file and no line", () => {
    const print = fingerprintFinding(base, "internal");
    const retitled = fingerprintFinding({ ...base, title: "Retry loop leaks" }, "internal");
    assert.notEqual(retitled.titleHash, print.titleHash);
    assert.equal(
      fingerprintFinding({ ...base, file: "src/widgets/other.ts" }, "internal").path,
      "src/widgets/other.ts",
    );
    const bare = fingerprintFinding({ title: base.title }, "internal");
    assert.deepEqual([bare.path, bare.line], [null, null]);
  });
});

describe("one fingerprint, one comparison", () => {
  const first = fingerprintFinding(base, "internal");
  const at = (line: number) => fingerprintFinding({ ...base, line }, "internal");

  it("is compared by the contract's sameFinding, within its line window", () => {
    assert.equal(sameFinding(first, at(40 + FINGERPRINT_LINE_WINDOW)), true);
    assert.equal(sameFinding(first, at(41 + FINGERPRINT_LINE_WINDOW)), false);
    assert.equal(sameFinding(first, at(60), 20), true);
  });

  it("never matches across sources, however alike the findings are", () => {
    assert.equal(sameFinding(first, fingerprintFinding(base, "external")), false);
  });

  it("the protocol module has no comparison or fingerprint type of its own", () => {
    for (const name of ["sameFinding", "fingerprinted", "DEFAULT_LINE_WINDOW"]) {
      assert.equal(name in protocol, false, name);
    }
  });
});
