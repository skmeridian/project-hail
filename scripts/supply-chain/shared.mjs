// Constants and text helpers shared by the supply-chain checks. Pure: no IO.

/** Runtime dependencies that may appear in package.json. Changing this list is a maintainer decision. */
export const RUNTIME_ALLOW_LIST = Object.freeze(["pg", "yaml", "zod"]);

/** Dependencies allowed to run install scripts. Empty on purpose; adding a name is a maintainer decision. */
export const BUILD_SCRIPT_ALLOW_LIST = Object.freeze([]);

/**
 * Actions a workflow may use: an owner with all its actions (`owner/*`) or one
 * action. The repository's settings on the code host hold the same list; change
 * both together. Changing it is a maintainer decision.
 */
export const ACTION_ALLOW_LIST = Object.freeze(["actions/*", "github/*", "ossf/scorecard-action"]);

/** Cooldown before a newly published version may be adopted (7 days, in minutes as pnpm counts it). */
export const MIN_RELEASE_AGE_MINUTES = 7 * 24 * 60;

export const DIGEST = /@sha256:[0-9a-f]{64}$/;
export const PINNED_ACTION = /^[\w.-]+\/[\w.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
export const PINNED_PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:-[\w.]+)?$/;
export const EXOTIC_SOURCE =
  /(?:^|[\s'"@(])(?:git\+[a-z]+|git|github|gitlab|bitbucket|https?|ssh|file|link|portal):\S|(?:^|[\s'"@(])git@[\w.-]+:\S|\btarball:/;

export const finding = (file, line, rule, message) => ({ file, line, rule, message });
export const splitLines = (text) => text.split(/\r?\n/);
export const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, "$2");

/** Removes a trailing YAML comment (a `#` at line start or after white space, outside quotes). */
export function stripYamlComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const char = line.charAt(i);
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(line.charAt(i - 1)))) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function yamlLines(text) {
  return splitLines(text)
    .map((raw, index) => {
      const code = stripYamlComment(raw).trimEnd();
      return { n: index + 1, raw, code, indent: code.search(/\S/) };
    })
    .filter((line) => line.indent >= 0);
}

/** Splits YAML into its top-level keys, each with its inline value and the lines nested under it. */
export function topLevelSections(lines) {
  const sections = new Map();
  let current;
  for (const line of lines) {
    const match = line.indent === 0 ? /^["']?([\w-]+)["']?\s*:\s*(.*)$/.exec(line.code) : null;
    if (match) {
      current = { line: line.n, value: match[2] ?? "", children: [] };
      sections.set(match[1], current);
    } else if (current) {
      current.children.push(line);
    }
  }
  return sections;
}
