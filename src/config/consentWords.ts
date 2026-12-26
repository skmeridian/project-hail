import { DEFAULT_CONSENT_WORDS } from "./schema/policy.js";
import type { RepoConfig } from "./types.js";

/**
 * The words Hail listens for to give and withdraw consent: those that the
 * `consent` section names, else the defaults. Pure.
 */
export function consentWords(consent: RepoConfig["consent"]): {
  readonly on: string;
  readonly off: string;
} {
  return consent.mode === "command" ? { on: consent.on, off: consent.off } : DEFAULT_CONSENT_WORDS;
}
