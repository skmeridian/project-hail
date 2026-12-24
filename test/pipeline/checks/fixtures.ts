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

export function done(name: string, conclusion: NonNullable<RawCheck["conclusion"]>): RawCheck {
  return { name, status: "completed", conclusion };
}

export function check(name: string, state: NormalisedCheck["state"]): NormalisedCheck {
  return { name, state };
}
