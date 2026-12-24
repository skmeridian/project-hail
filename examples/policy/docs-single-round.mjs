// Example policy plugin: a pull request that only changes documentation
// gets at most one review round.
//
// The module exports `policy` as a function of the PolicyApi, so it needs no
// import and can live anywhere on disk. The rule is invented for
// illustration; adjust the globs to your repository.

const DOCS = ["docs/**", "**/*.md"];

export const policy = (api) =>
  api.definePolicy({
    name: "docs-single-round",
    reviewRules: [
      {
        id: "one-round",
        description: "Changes that touch only documentation get one review round.",
        apply: ({ files }) => (api.allPathsMatch(files, DOCS) ? { maxRounds: 1 } : null),
      },
    ],
  });
