import type { ConsentPolicy, ForgeCapabilities } from "../../forge/types.js";
import { compileBranchPattern } from "./branchPattern.js";

/** Tag and label names used when configuration does not give any. */
export interface ConsentDefaults {
  readonly label: string;
  readonly on: string;
  readonly off: string;
}

/** The documented defaults: label `bot`, commands `bot:on` and `bot:off`. */
export const CONSENT_DEFAULTS: ConsentDefaults = { label: "bot", on: "bot:on", off: "bot:off" };

/**
 * The consent policy used when configuration names none: `label` where pull
 * requests can carry labels, otherwise `reviewer` where the bot can be
 * requested, otherwise `command` (comments exist on every forge). `branch` is
 * never chosen by default because it opts pull requests in without a
 * per-pull-request act.
 */
export function defaultConsentPolicy(
  capabilities: ForgeCapabilities,
  defaults: ConsentDefaults = CONSENT_DEFAULTS,
): ConsentPolicy {
  if (capabilities.labels) return { mode: "label", label: defaults.label };
  if (capabilities.reviewerRequest) return { mode: "reviewer" };
  return { mode: "command", on: defaults.on, off: defaults.off };
}

function tagProblem(name: string, tag: string): string | null {
  if (tag === "") return `consent.${name} is empty`;
  if (/\s/u.test(tag)) return `consent.${name} contains whitespace`;
  if (tag.startsWith(">")) return `consent.${name} starts with ">" and could never match`;
  return null;
}

/**
 * What the assembled code host offers beyond its capability flags. Composition
 * code fills it in from the `CodeHost` it built (`labelAppliedBy` is
 * `host.editHistory?.labelAppliedBy !== undefined`); a field left out is not checked.
 */
export interface ConsentServices {
  readonly labelAppliedBy?: boolean;
}

/**
 * Checks a consent policy against what the forge can do. Returns the
 * problems as plain sentences; an empty list means the policy is usable.
 * Called at startup so that a policy the forge cannot support is refused
 * there, not discovered as a pull request that silently never opts in.
 */
export function checkConsentPolicy(
  policy: ConsentPolicy,
  capabilities: ForgeCapabilities,
  services: ConsentServices = {},
): readonly string[] {
  const problems: string[] = [];
  switch (policy.mode) {
    case "label":
      if (!capabilities.labels) problems.push("label consent needs pull request labels");
      if (services.labelAppliedBy === false) {
        problems.push(
          "label consent needs the code host to say who applied a label; this one cannot, so a label would never count as consent",
        );
      }
      if (policy.label.trim() === "") problems.push("consent.label is empty");
      break;
    case "reviewer":
      if (!capabilities.reviewerRequest) {
        problems.push("reviewer consent needs the bot to be requestable as a reviewer or assignee");
      }
      break;
    case "command": {
      for (const [name, tag] of [
        ["on", policy.on],
        ["off", policy.off],
      ] as const) {
        const problem = tagProblem(name, tag);
        if (problem !== null) problems.push(problem);
      }
      if (policy.on === policy.off) problems.push("consent.on and consent.off are the same tag");
      break;
    }
    case "branch":
      if (compileBranchPattern(policy.pattern) === null) {
        problems.push("consent.pattern is not a usable branch pattern");
      }
      break;
    default:
      problems.push("unknown consent mode");
  }
  return problems;
}

/** One line saying how a human opts a pull request in, for the startup table and for notices. */
export function describeConsentPolicy(policy: ConsentPolicy): string {
  switch (policy.mode) {
    case "label":
      return `label: add the label "${policy.label}" to the pull request`;
    case "reviewer":
      return "reviewer: request the bot account as a reviewer or assign it";
    case "command":
      return `command: a trusted author comments "${policy.on}" (and "${policy.off}" to stop)`;
    case "branch":
      return `branch: the head branch matches "${policy.pattern}"`;
    default:
      return "unknown consent mode (no pull request can opt in)";
  }
}
