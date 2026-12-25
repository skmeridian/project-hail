/**
 * The review-stage rule as one table, used by the configuration tests and
 * the gate tests alike, so the loader and the gate are held to the same
 * answers: a merge Hail writes itself is refused unless at least one stage
 * is `required` or `allow_unreviewed` is true.
 */
export type Stage = "required" | "advisory" | "off";

/** Every combination of the two stages, and whether a review can block a merge under it. */
export const STAGE_COMBINATIONS: readonly (readonly [Stage, Stage, boolean])[] = [
  ["required", "required", true],
  ["required", "advisory", true],
  ["required", "off", true],
  ["advisory", "required", true],
  ["off", "required", true],
  ["advisory", "advisory", false],
  ["advisory", "off", false],
  ["off", "advisory", false],
  ["off", "off", false],
];

/** Every merge mode, and whether Hail writes the merge itself under it. */
export const MERGE_MODES_WRITING = [
  ["direct", true],
  ["auto-merge", true],
  ["queue", true],
  ["manual", false],
  ["dry-run", false],
] as const;

/** One case of the rule. */
export interface ReviewStageCase {
  readonly name: string;
  readonly internal: Stage;
  readonly external: Stage;
  readonly allowUnreviewed: boolean;
  readonly mode: (typeof MERGE_MODES_WRITING)[number][0];
  /** False for `manual` and `dry-run`. */
  readonly mergeWrites: boolean;
  /** True when the merge must be refused, and the configuration must not load. */
  readonly refused: boolean;
}

/** All 9 x 2 x 5 cases. */
export const REVIEW_STAGE_CASES: readonly ReviewStageCase[] = STAGE_COMBINATIONS.flatMap(
  ([internal, external, reviewed]) =>
    [false, true].flatMap((allowUnreviewed) =>
      MERGE_MODES_WRITING.map(([mode, mergeWrites]) => ({
        name: `internal ${internal}, external ${external}, allow_unreviewed ${String(allowUnreviewed)}, mode ${mode}`,
        internal,
        external,
        allowUnreviewed,
        mode,
        mergeWrites,
        refused: !reviewed && !allowUnreviewed && mergeWrites,
      })),
    ),
);
