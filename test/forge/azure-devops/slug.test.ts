import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatAdoSlug, parseAdoSlug, prApiPath } from "../../../src/forge/azure-devops/slug.js";
import { prSubPath, repoApiPath } from "../../../src/forge/azure-devops/slug.js";
import { HostError, threadKeyFor } from "../../../src/forge/types.js";
import { isValidRepoSlug, parseThreadKey } from "../../../src/util/threadKey.js";

const isValidation = (err: unknown): boolean =>
  err instanceof HostError && err.kind === "validation";

describe("azure devops slugs", () => {
  it("parses organization/project/repository", () => {
    assert.deepEqual(parseAdoSlug("octo-org/widgets-project/widgets"), {
      organization: "octo-org",
      project: "widgets-project",
      repository: "widgets",
    });
  });

  it("round-trips names a slug cannot hold literally", () => {
    const address = {
      organization: "octo-org",
      project: "Widgets & Co #1",
      repository: "web: site@2",
    };
    const slug = formatAdoSlug(address);
    assert.equal(slug, "octo-org/Widgets%20%26%20Co%20%231/web%3A%20site%402");
    assert.ok(isValidRepoSlug(slug));
    assert.deepEqual(parseAdoSlug(slug), address);
  });

  it("produces thread keys the shared parser accepts", () => {
    const slug = formatAdoSlug({
      organization: "octo-org",
      project: "My Project",
      repository: "widgets",
    });
    const key = threadKeyFor({ repo: { forgeId: "ado", slug }, number: 7 }, "main");
    assert.equal(key, "octo-org/My%20Project/widgets#7@ado");
    assert.deepEqual(parseThreadKey(key), { repo: slug, number: 7, forgeId: "ado" });
  });

  it("refuses slugs with the wrong number of segments", () => {
    for (const slug of ["octo-org/widgets", "a/b/c/d", "", "octo-org//widgets"]) {
      assert.throws(() => parseAdoSlug(slug), isValidation, slug);
    }
  });

  it("refuses a segment that decodes to a path separator or a dot segment", () => {
    for (const slug of [
      "octo-org/a%2Fb/widgets",
      "octo-org/%2E%2E/widgets",
      "octo-org/a%5Cb/widgets",
      "octo-org/%ZZ/widgets",
    ]) {
      assert.throws(() => parseAdoSlug(slug), isValidation, slug);
    }
  });

  it("encodes every name in request paths", () => {
    const repo = { forgeId: "ado", slug: "octo-org/My%20Project/widgets" };
    assert.equal(repoApiPath(repo), "/octo-org/My%20Project/_apis/git/repositories/widgets");
    assert.equal(prApiPath({ repo, number: 7 }), `${repoApiPath(repo)}/pullrequests/7`);
    assert.equal(
      prSubPath({ repo, number: 7 }, "threads"),
      `${repoApiPath(repo)}/pullRequests/7/threads`,
    );
  });

  it("refuses a pull request number that is not a positive integer", () => {
    const repo = { forgeId: "ado", slug: "octo-org/widgets-project/widgets" };
    for (const number of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => prApiPath({ repo, number }), isValidation);
    }
  });
});
