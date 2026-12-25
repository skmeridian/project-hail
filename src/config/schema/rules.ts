import { z } from "zod";
import { RULE_IDS, RULE_MODES, RULE_PARAMS } from "../../policy/rules/params.js";
import type { RuleId } from "../../policy/rules/params.js";

const mode = z.enum(RULE_MODES);

/** One rule as written: a mode, or `{ mode, ...parameters }` checked by the rule's own strict schema. */
function setting<Id extends RuleId>(id: Id) {
  return z.union([mode, z.strictObject({ mode, ...RULE_PARAMS[id].shape })]).optional();
}

type Shape = { [Id in RuleId]: ReturnType<typeof setting<Id>> };

const shape = Object.fromEntries(RULE_IDS.map((id) => [id, setting(id)])) as Shape;

/**
 * The optional rules of one repository: `<rule id>: off | advisory |
 * required`, or `<rule id>: { mode, ...parameters }`. Every rule is off
 * unless named. Strict at both levels: a rule id that is not in the
 * catalogue and a parameter the rule does not have are load errors, and so
 * is switching on, in the short form, a rule that has a required parameter.
 *
 * The ids and parameter schemas are the catalogue's own
 * (`src/policy/rules/params.ts`), so the file format and the rules cannot
 * disagree. Rules can only add conditions to the merge gate; no setting
 * here removes or relaxes a built-in predicate.
 */
export const rules = z
  .strictObject(shape)
  .superRefine((value, context) => {
    for (const id of RULE_IDS) {
      const written = value[id];
      if (typeof written !== "string" || written === "off") continue;
      if (!RULE_PARAMS[id].safeParse({}).success) {
        context.addIssue({
          code: "custom",
          path: [id],
          message: "has required parameters; write it as { mode, ... } with them",
        });
      }
    }
  })
  .prefault({});
