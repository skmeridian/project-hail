/** What a split part has recorded so far. `none` is a part that has not run yet. */
export type PartResultState =
  "none" | "built" | "no-change/full" | "no-change/partial" | "blocked" | "too-large";

/** Decisions for one part, including every non-built result that stops the split. */
export type PartOutcome =
  | "build"
  | "plan again"
  | "check again"
  | "wait"
  | "stop"
  | "done"
  | "no-change/partial"
  | "blocked"
  | "too-large";
