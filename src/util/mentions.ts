/**
 * How each code host writes a mention of a person or a team in a comment.
 *
 * One table for the configuration check and for what Hail posts, so a name
 * the check accepts is a name that is mentioned. It holds only syntax the
 * host documents; `null` means the host documents none, and Hail then
 * mentions no team there rather than posting text that notifies nobody.
 */

/** The code hosts, as the configuration names them. */
export type MentionHost = "github" | "gitlab" | "azure-devops" | "bitbucket" | "gitea";

/** Who is mentioned. A team is a group on GitLab. */
export type MentionTarget = "person" | "team";

interface Syntax {
  /** The whole name as the operator writes it, without the `@`. */
  readonly name: RegExp;
  /** What the operator must write, for the message about a name that does not fit. */
  readonly expected: string;
  readonly write: (name: string) => string;
}

const at = (name: string): string => `@${name}`;

const SYNTAX: Readonly<Record<MentionHost, Readonly<Record<MentionTarget, Syntax | null>>>> = {
  github: {
    person: {
      name: /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u,
      expected: "a login, without the @",
      write: at,
    },
    team: {
      name: /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u,
      expected: "organization/team, without the @",
      write: at,
    },
  },
  gitlab: {
    // `@all` would address everybody, so it is not a name.
    person: {
      name: /^(?!all$)[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,253}[A-Za-z0-9_-])?$/iu,
      expected: "a username, without the @ (`all` is refused)",
      write: at,
    },
    team: {
      name: /^(?!all$)[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*(?<!\.)$/iu,
      expected: "the path of a group or subgroup, without the @ (`all` is refused)",
      write: at,
    },
  },
  gitea: {
    person: {
      name: /^[A-Za-z0-9_-](?:[A-Za-z0-9_.-]{0,99}[A-Za-z0-9_-])?$/u,
      expected: "a username, without the @",
      write: at,
    },
    team: {
      name: /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_-](?:[A-Za-z0-9_.-]{0,99}[A-Za-z0-9_-])?$/u,
      expected: "organization/team, without the @",
      write: at,
    },
  },
  bitbucket: {
    person: {
      name: /^[A-Za-z0-9][A-Za-z0-9:-]{0,127}$/u,
      expected: "an Atlassian account id",
      write: (name) => `@{${name}}`,
    },
    team: null,
  },
  "azure-devops": {
    person: {
      name: /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/u,
      expected: "the user's id, a UUID",
      write: (name) => `@<${name}>`,
    },
    team: null,
  },
};

/** Whether Hail can mention this kind of target on the host. */
export function canMention(host: MentionHost, target: MentionTarget): boolean {
  return SYNTAX[host][target] !== null;
}

/** What is wrong with a configured name on this host, or null when it fits. A target the host cannot mention has no names to judge. */
export function mentionNameProblem(
  host: MentionHost,
  target: MentionTarget,
  name: string,
): string | null {
  const syntax = SYNTAX[host][target];
  return syntax === null || syntax.name.test(name) ? null : `must be ${syntax.expected}`;
}

/**
 * The text that mentions `name`, or null when the host cannot mention such a
 * target or the name does not fit.
 *
 * Invariant: the result is exactly one mention. A name that could end it
 * early, or add a second one, is never written.
 */
export function mentionText(host: MentionHost, target: MentionTarget, name: string): string | null {
  const syntax = SYNTAX[host][target];
  return syntax !== null && syntax.name.test(name) ? syntax.write(name) : null;
}
