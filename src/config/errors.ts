/** One problem in a configuration: where it is and what is wrong. */
export interface ConfigIssue {
  /** Dotted path to the setting, such as `repos["octo-org/widgets"].merge.mode`; empty for the whole document. */
  readonly path: string;
  /** What is wrong. It never contains the offending value, so an error is always safe to log. */
  readonly message: string;
}

/**
 * Thrown when a configuration cannot be used. It carries every problem
 * found, not only the first, and its text names settings and never echoes
 * their values: a config error must be safe to print even when someone pasted
 * a credential into the file.
 */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(formatIssues(issues));
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Formats issues as one headline and one line per problem. */
export function formatIssues(issues: readonly ConfigIssue[]): string {
  const noun = issues.length === 1 ? "problem" : "problems";
  return `invalid configuration (${String(issues.length)} ${noun}):\n${issueLines(issues)}`;
}

/** One line per problem, naming the setting. */
export function issueLines(issues: readonly ConfigIssue[]): string {
  return issues
    .map(({ path, message }) => (path === "" ? `  - ${message}` : `  - ${path}: ${message}`))
    .join("\n");
}

/**
 * Formats a path of keys and indexes. Plain keys are joined with dots; any
 * other key (a repository slug, a key with a dot) is bracketed and quoted so
 * the path is unambiguous.
 */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") {
      out += `[${String(part)}]`;
    } else if (typeof part === "string" && /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(part)) {
      out += out === "" ? part : `.${part}`;
    } else {
      out += `[${JSON.stringify(String(part))}]`;
    }
  }
  return out;
}
