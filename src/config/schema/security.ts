import { z } from "zod";
import { SEVERITIES } from "./policy.js";
import { argv, duration, glob, globs, id, text } from "./primitives.js";

/**
 * The secret scan: of every diff the bot is about to push and of every head
 * it reviews. It cannot be turned off for pushes. An allowance needs a
 * reason, and it comes from this file only: a pull request cannot allow-list
 * itself.
 */
const secretScan = z
  .strictObject({
    /** Scan pull request heads as well as the bot's own pushes. */
    scan_pull_requests: z.boolean().default(true),
    /** Flag high-entropy values assigned to secret-like names. */
    entropy: z.boolean().default(true),
    /** Files that must not be added at all. */
    forbidden_files: globs.default([".env", ".env.*", "*.pem", "*.key"]),
    allow: z
      .array(
        z
          .strictObject({
            path: glob.optional(),
            rule: id.optional(),
            reason: text,
          })
          .refine((value) => value.path !== undefined || value.rule !== undefined, {
            message: "must set path or rule",
          }),
      )
      .default([]),
    /** A comment pragma that allows one line. Honoured only when the line is already on the base branch. */
    inline_pragma: text.default("hail:allow-secret"),
  })
  .prefault({});

/** Severity scale of vulnerability advisories, weakest first. */
export const VULN_SEVERITIES = ["low", "moderate", "high", "critical"] as const;

/** Output formats the host knows how to read without a mapping. */
export const AUDIT_FORMATS = [
  "pnpm-audit",
  "npm-audit",
  "pip-audit",
  "cargo-audit",
  "osv-scanner",
] as const;

/**
 * Where vulnerability findings come from: the forge's own alerts, its
 * dependency review, or an audit command run on the host. A command either
 * names a known output format or supplies a mapping for JSON output.
 */
const vulnSource = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("forge-alerts") }),
  z.strictObject({ type: z.literal("dependency-review") }),
  z.strictObject({
    type: z.literal("command"),
    name: text,
    run: argv,
    format: z.enum(AUDIT_FORMATS).optional(),
    /** For other tools: dotted paths into the tool's JSON output. */
    mapping: z
      .strictObject({
        items: text,
        id: text,
        severity: text,
        package: text.optional(),
      })
      .optional(),
    timeout: duration.default("5m"),
    /** Files that configure this tool, such as its ignore list. The base branch's version is used. */
    config_files: globs.default([]),
  }),
]);

const vulnerabilities = z
  .strictObject({
    sources: z.array(vulnSource).default([]),
    /** A vulnerability the pull request introduces blocks at or above this severity. */
    block_severity: z.enum(VULN_SEVERITIES).default("high"),
    /** Also block on vulnerabilities that were already on the base branch. */
    block_preexisting: z.boolean().default(false),
    /** A scanner error or timeout blocks the merge. */
    required: z.boolean().default(true),
    /** How long a result counts. New advisories appear for old code, so a clean result does not stay true. */
    max_age: duration.default("24h"),
  })
  .prefault({});

/**
 * A class of change that needs a human or raises a finding. It matches
 * either paths or one built-in detector.
 */
const riskyChange = z
  .strictObject({
    id,
    paths: globs.min(1).optional(),
    detect: z.enum(["lockfile-without-manifest", "dependency-added"]).optional(),
    action: z.enum(["require-approval", "finding"]),
    severity: z.enum(SEVERITIES).default("MAJOR"),
  })
  .refine((value) => (value.paths === undefined) !== (value.detect === undefined), {
    message: "must set exactly one of paths and detect",
  });

/** The security gate. All of it is host-side and coded; no model is called. */
export const security = z
  .strictObject({
    secret_scan: secretScan,
    vulnerabilities,
    risky_changes: z.array(riskyChange).default([]),
  })
  .prefault({});
