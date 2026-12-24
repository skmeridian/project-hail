/**
 * The adapter specs shipped with Hail. Each is plain data in the declarative
 * spec format; none names a model. `claude-code` and `codex` were checked
 * against the installed CLI's help; `gemini`, `opencode` and `aider` were
 * written from documentation and are labelled experimental in docs/runners.md.
 */
import type { AdapterSpecInput } from "../spec/schema.js";
import { aider } from "./aider.js";
import { claudeCode } from "./claudeCode.js";
import { codex } from "./codex.js";
import { gemini } from "./gemini.js";
import { opencode } from "./opencode.js";

/** Bundled adapter specs by name. Frozen so one runner cannot alter the spec another is built from. */
export const BUNDLED_ADAPTERS: Readonly<Record<string, AdapterSpecInput>> = Object.freeze({
  "claude-code": claudeCode,
  codex,
  gemini,
  opencode,
  aider,
});

/** The names of the bundled adapters. */
export function bundledAdapterNames(): string[] {
  return Object.keys(BUNDLED_ADAPTERS);
}
