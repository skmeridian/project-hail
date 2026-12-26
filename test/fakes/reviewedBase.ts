import type { JsonObject } from "../../src/core/types.js";

/** The part of a verdict's `detail` that a review of a pull request into `main` has. */
export const ON_MAIN: JsonObject = { base: { branch: "main", diff: null, tip: null } };
