import type {
  ChecksConfig,
  NormalisedCheck,
  RawCheck,
  Readable,
} from "../../../src/pipeline/checks/index.js";

/** Invented head commits. */
export const HEAD = "a".repeat(40);
export const OTHER_HEAD = "b".repeat(40);

export const CONFIG: ChecksConfig = {
  required: [],
  ignore: [],
  scope: "required",
  allowNoChecks: false,
  skippedPasses: true,
  neutralPasses: true,
  deadlineMs: 30 * 60_000,
  stuckAfterMs: 2 * 60 * 60_000,
  onFailure: "fix",
  maxInfrastructureReruns: 2,
  flaky: [],
  infrastructureMarkers: ["no space left on device", "runner lost"],
};

export function ok<T>(value: T): Readable<T> {
  return { ok: true, value };
}

export const UNREADABLE: Readable<never> = { ok: false, why: "unreadable" };

/** The invented producer every fixture result comes from unless a test says otherwise. */
export const CI = "ci-app";

/** A completed result for {@link HEAD}, produced by {@link CI}. */
export function done(name: string, conclusion: NonNullable<RawCheck["conclusion"]>): RawCheck {
  return { name, status: "completed", conclusion, headSha: HEAD, sourceId: CI };
}

/** Requirements bound to {@link CI}. */
export function requiredFrom(...names: string[]): { name: string; sourceId: string }[] {
  return names.map((name) => ({ name, sourceId: CI }));
}

export function check(name: string, state: NormalisedCheck["state"]): NormalisedCheck {
  return { name, state };
}
