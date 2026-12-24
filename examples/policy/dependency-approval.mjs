// Example policy plugin: a change to a dependency manifest needs a human
// approval of the current head commit before Hail merges.
//
// The rule is invented for illustration; list the manifests your
// repository uses.

const MANIFESTS = ["**/package.json", "**/requirements.txt", "**/Cargo.toml", "**/go.mod"];

export const policy = (api) =>
  api.definePolicy({
    name: "dependency-approval",
    riskyChangeRules: [
      {
        id: "manifest-changed",
        description: "A dependency manifest changed.",
        requires: "human-approval",
        matches: ({ files }) => api.anyPathMatches(files, MANIFESTS),
      },
    ],
    noticeTemplates: {
      "risky-change-unapproved": {
        actions: ["Ask a maintainer to review the dependency change and approve this commit."],
      },
    },
  });
