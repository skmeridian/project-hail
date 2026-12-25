// Live, read-only verification of the GitHub adapter's read paths.
//
//   GITHUB_TOKEN="$(gh auth token)" corepack pnpm tsx scripts/verify-github.mjs <owner/name> [pull-request-number]
//
// The token is read from the environment only and is never printed. The
// transport refuses anything but GET requests and GraphQL queries, so this
// cannot change the repository. The logic lives in src/forge/github/verify.ts.
import { runVerifyCli } from "../src/forge/github/verify.ts";

process.exitCode = await runVerifyCli({
  argv: process.argv.slice(2),
  env: process.env,
  fetch: globalThis.fetch,
  write: (line) => {
    console.log(line);
  },
});
