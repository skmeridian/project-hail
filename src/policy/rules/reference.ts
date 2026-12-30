import { RULES } from "./catalogue.js";
import { RULE_PARAMS } from "./params.js";
import type { RuleId } from "./params.js";

/** One parameter of a rule, as the reference page shows it. */
export interface RuleParamReference {
  readonly name: string;
  /** The default as JSON, `none` when it may stay out, or null when the parameter is required. */
  readonly default: string | null;
  readonly help: string;
}

/** One rule, as the reference page shows it. */
export interface RuleReference {
  readonly id: RuleId;
  readonly title: string;
  readonly defaultMode: "off";
  readonly fixable: boolean;
  readonly waivableBy: string;
  readonly params: readonly RuleParamReference[];
}

/**
 * The catalogue as data for documentation and listings, derived from the
 * rules and their schemas so a page built from it cannot describe a rule,
 * a parameter or a default that the code does not have.
 */
export function ruleReference(): RuleReference[] {
  return RULES.map((rule) => {
    const shape = RULE_PARAMS[rule.id].shape as Readonly<
      Record<string, { safeParse(value: unknown): { success: boolean; data?: unknown } }>
    >;
    const help = rule.paramHelp as Readonly<Record<string, string>>;
    const params = Object.keys(shape).map((name) => {
      const absent = shape[name]?.safeParse(undefined);
      return {
        name,
        default:
          absent?.success !== true
            ? null
            : absent.data === undefined
              ? "none"
              : JSON.stringify(absent.data),
        help: help[name] ?? "",
      };
    });
    return {
      id: rule.id,
      title: rule.title,
      defaultMode: rule.defaultMode,
      fixable: rule.fixable,
      waivableBy: rule.waivableBy,
      params,
    };
  });
}

/** The cells of a rule's row in the reference table: rule, what it checks, default, fixable, who can waive it. */
export function ruleTableCells(rule: RuleReference): string[] {
  return [
    `\`${rule.id}\``,
    rule.title,
    `\`${rule.defaultMode}\``,
    rule.fixable ? "yes" : "no",
    rule.waivableBy,
  ];
}

/** The reference line of one parameter: its name, its default or `required`, and what it means. */
export function ruleParamLine(param: RuleParamReference): string {
  const value = param.default === null ? "required" : `default \`${param.default}\``;
  return `- \`${param.name}\` (${value}): ${param.help}`;
}
