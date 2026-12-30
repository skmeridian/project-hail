import { z } from "zod";

import { ISSUE_STATUS_STATES } from "../core/issueStatus.js";
import { MOST_STEPS, PATH_STEPS } from "../core/statusSnapshot.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { STATUS_STATES } from "../core/status.js";
import { DUE_JOBS, MOST_PAUSES, PAUSED_PROGRAMS, PAUSE_REASONS } from "../core/statusHealth.js";
import { safeCode } from "../core/statusReasons.js";
import { isValidRepoSlug } from "../util/threadKey.js";
import { SITE_SETTINGS } from "../util/siteSettingList.js";
import { SITE_REFUSALS } from "../util/siteRefusal.js";
import type { SiteRefusal } from "../util/siteRefusal.js";
import { validChangeValue } from "./changeMessage.js";

export interface Envelope {
  readonly schema: 1;
  readonly readAt: Date;
  readonly everySeconds: number;
  readonly views: readonly {
    readonly readers: readonly string[];
    readonly snapshot: StatusSnapshot;
  }[];
  readonly changes?: SiteFacts | null;
}

export interface SiteFacts {
  readonly revision: number;
  readonly state: "on" | "refused" | "too-large";
  readonly people: readonly {
    readonly account: string;
    readonly repositories: readonly string[];
  }[];
  readonly settings: readonly {
    readonly repo: string | null;
    readonly path: string;
    readonly value: unknown;
    readonly source: "file" | "default" | "website";
    readonly by: string | null;
    readonly at: Date | null;
    readonly until: Date | null;
    readonly covers: boolean;
    readonly beaten: boolean;
  }[];
  readonly agents: readonly { readonly name: string; readonly models: readonly string[] }[];
  readonly max: Readonly<Record<string, number | string>>;
  readonly loosen: readonly string[];
  readonly results: readonly {
    readonly id: string;
    readonly state: "received" | "applied" | "refused";
    readonly reason: SiteRefusal | null;
    readonly at: Date;
  }[];
}

/** The largest envelope that is sent or taken. */
export const MAX_BYTES = 256 * 1024;
const MAX_NUMBER = 2_147_483_647;
const positive = z.number().int().min(1).max(MAX_NUMBER);
const nonnegative = z.number().int().min(0).max(MAX_NUMBER);
const isoDate = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value));
const state = z.enum([...STATUS_STATES, ...ISSUE_STATUS_STATES]);
const code = z.string().refine((value) => safeCode(value) !== null);
const plainText = z
  .string()
  .max(400)
  .regex(/^[^\p{Cc}\p{Cf}]*$/u);
const narrowText = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9.:/_-]*$/u);
const workRun = z
  .object({
    job: z.enum(["plan", "build", "review", "fix", "resolve", "external", "other"]),
    model: narrowText.nullable(),
    effort: narrowText.nullable(),
    startedAt: isoDate,
    endedAt: isoDate.nullable(),
    ended: z.enum(["running", "done", "failed", "unknown"]),
    tokens: nonnegative.nullable(),
    costUsd: z.number().finite().min(0).max(1_000_000_000).nullable(),
  })
  .strict()
  .readonly();
const pathSchema = z
  .array(
    z
      .object({ step: z.enum(PATH_STEPS), at: isoDate })
      .strict()
      .readonly(),
  )
  .max(MOST_STEPS)
  .refine((steps) => steps.every(({ at }, index) => at >= (steps[index - 1]?.at ?? at)))
  .readonly();
const healthSchema = z
  .object({
    pauses: z
      .array(
        z
          .object({
            program: z.enum(PAUSED_PROGRAMS),
            reason: z.enum(PAUSE_REASONS),
            until: isoDate.nullable(),
          })
          .strict()
          .readonly(),
      )
      .max(MOST_PAUSES)
      .readonly(),
    mergingStopped: z.boolean(),
    oldestDue: z
      .object({
        job: z.enum(DUE_JOBS),
        since: isoDate,
      })
      .strict()
      .readonly()
      .nullable(),
  })
  .strict()
  .readonly();
const repository = plainText.refine(isValidRepoSlug);
const entrySchema = z
  .object({
    repository,
    number: positive,
    place: positive.max(100_000).nullable(),
    order: z
      .object({
        kind: z.enum(["next", "position", "not-now"]),
        position: positive.max(1_000).nullable(),
      })
      .strict()
      .refine((value) => (value.kind === "position") === (value.position !== null))
      .nullable(),
    state,
    who: z.enum(["nobody", "author", "maintainer", "operator"]),
    cause: plainText,
    code: code.nullable(),
    assumed: z.boolean(),
    since: isoDate.nullable(),
    next: isoDate.nullable(),
    doingSince: isoDate.nullable(),
    reviews: z
      .array(
        z
          .object({
            source: z.enum(["internal", "external", "decline"]),
            verdict: z.enum(["pass", "changes", "other"]),
            forThisHead: z.boolean(),
            at: isoDate,
          })
          .strict()
          .readonly(),
      )
      .max(10)
      .readonly(),
    command: plainText.nullable(),
    kind: z.enum(["pull-request", "issue"]),
    shadow: z.boolean().nullable(),
    waitsFor: positive.nullable(),
    pullRequest: positive.nullable(),
    parent: positive.nullable(),
    part: positive.nullable(),
    parts: z
      .array(
        z
          .object({ number: positive, issue: positive.nullable(), done: z.boolean() })
          .strict()
          .readonly(),
      )
      .max(20)
      .readonly(),
    runs: z.array(workRun).max(10).readonly(),
    usage: z
      .object({
        runs: nonnegative,
        tokens: nonnegative,
        costUsd: z.number().finite().min(0).max(1_000_000_000).nullable(),
        unpriced: nonnegative,
      })
      .strict()
      .readonly(),
    /** Missing in reports from an older Hail. */
    path: pathSchema.optional(),
  })
  .strict()
  .readonly();

const entryList = z.array(entrySchema).max(50).readonly();
const countRecord = (states: readonly string[]) =>
  z
    .record(z.string(), positive)
    .superRefine((counts, context) => {
      for (const key of Object.keys(counts)) {
        if (!states.includes(key)) {
          context.addIssue({ code: "custom", message: "state" });
        }
      }
    })
    .readonly();
const listing = (kind: SnapshotEntry["kind"], states: readonly string[]) =>
  z
    .object({
      total: nonnegative,
      shown: nonnegative,
      counts: countRecord(states),
      entries: entryList,
    })
    .strict()
    .readonly()
    .superRefine((value, context) => {
      if (value.shown !== value.entries.length) {
        context.addIssue({ code: "custom", path: ["shown"], message: "shown" });
      }
      if (value.total < value.shown) {
        context.addIssue({ code: "custom", path: ["total"], message: "total" });
      }
      value.entries.forEach((entry, index) => {
        if (entry.kind !== kind)
          context.addIssue({ code: "custom", path: ["entries", index, "kind"], message: "kind" });
        if (!states.includes(entry.state)) {
          context.addIssue({ code: "custom", path: ["entries", index, "state"], message: "state" });
        }
      });
    });

const snapshotSchema = z
  .object({
    schema: z.literal(1),
    readAt: isoDate,
    everySeconds: positive,
    worker: z
      .object({
        state: z.enum(["running", "stopped", "lost", "unknown"]),
        lastSign: isoDate.nullable(),
      })
      .strict()
      .readonly(),
    pullRequests: listing("pull-request", STATUS_STATES),
    issues: listing("issue", ISSUE_STATUS_STATES),
    /** Absent in the report of an older Hail. */
    health: healthSchema.nullable().default(null),
  })
  .strict()
  .readonly();

const jsonValue = z.unknown().refine(validChangeValue);
const factsSchema = z
  .object({
    revision: nonnegative,
    state: z.enum(["on", "refused", "too-large"]),
    people: z
      .array(
        z
          .object({
            account: z.string().regex(/^\d{1,20}$/u),
            repositories: z.array(repository).max(200),
          })
          .strict()
          .readonly(),
      )
      .max(200)
      .readonly(),
    settings: z
      .array(
        z
          .object({
            repo: repository.nullable(),
            path: z
              .string()
              .refine((value) => SITE_SETTINGS.some((setting) => setting.path === value)),
            value: jsonValue.nullable(),
            source: z.enum(["file", "default", "website"]),
            by: z
              .string()
              .regex(/^\d{1,20}$/u)
              .nullable(),
            at: isoDate.nullable(),
            until: isoDate.nullable(),
            covers: z.boolean(),
            beaten: z.boolean(),
          })
          .strict()
          .readonly(),
      )
      .max(2000)
      .readonly(),
    agents: z
      .array(
        z
          .object({ name: narrowText, models: z.array(narrowText).max(50).readonly() })
          .strict()
          .readonly(),
      )
      .max(50)
      .readonly(),
    max: z.record(
      z.string().refine((value) => SITE_SETTINGS.some((setting) => setting.path === value)),
      z.union([z.number().finite().positive(), narrowText]),
    ),
    loosen: z
      .array(z.string().refine((value) => SITE_SETTINGS.some((setting) => setting.path === value)))
      .readonly(),
    results: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            state: z.enum(["received", "applied", "refused"]),
            reason: z.enum(SITE_REFUSALS).nullable(),
            at: isoDate,
          })
          .strict()
          .readonly(),
      )
      .max(500)
      .readonly(),
  })
  .strict()
  .readonly();

/** The first field of the block that the website would not take, or null. */
export function wrongFact(facts: SiteFacts): string | null {
  const read = factsSchema.safeParse(JSON.parse(JSON.stringify(facts)));
  return read.success ? null : pathOf(read.error);
}

const envelopeSchema = z
  .object({
    schema: z.literal(1),
    readAt: isoDate,
    everySeconds: positive,
    views: z
      .array(
        z
          .object({
            readers: z.array(z.string().regex(/^\d+$/u).max(20)).max(200).readonly(),
            snapshot: snapshotSchema,
          })
          .strict()
          .readonly(),
      )
      .max(100)
      .readonly(),
    /** Absent or null in reports from older Hail versions. */
    changes: factsSchema.nullable().default(null),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const readers = new Set<string>();
    value.views.forEach((view, viewIndex) => {
      // The envelope's time is the earliest one: nothing in it is older than it says.
      if (view.snapshot.readAt < value.readAt)
        context.addIssue({
          ...{ code: "custom", path: ["views", viewIndex, "snapshot", "readAt"] },
          message: "readAt",
        });
      view.readers.forEach((reader, readerIndex) => {
        if (readers.has(reader)) {
          context.addIssue({
            code: "custom",
            path: ["views", viewIndex, "readers", readerIndex],
            message: "reader",
          });
        }
        readers.add(reader);
      });
    });
  });

type ParsedSnapshot = z.output<typeof snapshotSchema>;
const schemaToSnapshot = (value: ParsedSnapshot): StatusSnapshot => value;
const snapshotToSchema = (value: StatusSnapshot): ParsedSnapshot => value;
const schemaToEntry = (value: z.output<typeof entrySchema>): SnapshotEntry => value;
const entryToSchema = (value: SnapshotEntry): z.output<typeof entrySchema> => value;
void [schemaToSnapshot, snapshotToSchema, schemaToEntry, entryToSchema];

/** Where the first problem is. What follows `counts` or `max` is a key of the sender's own, which is not repeated. */
function pathOf({ issues }: z.ZodError): string {
  const steps = issues[0]?.path.map(String) ?? [];
  const last = steps.findIndex((step) => step === "counts" || step === "max");
  return (last < 0 ? steps : steps.slice(0, last + 1)).join(".") || "envelope";
}

const fits = (raw: string): boolean => Buffer.byteLength(raw, "utf8") <= MAX_BYTES;

export function encodeEnvelope(envelope: Envelope): string {
  const raw = JSON.stringify(envelope);
  if (!fits(raw)) throw new RangeError("Envelope exceeds 256 KiB");
  return raw;
}

/**
 * The envelope with as many entries as fit. The last try has none: the state
 * of the worker and the counts still arrive, and the page says what is missing.
 */
export function fitEnvelope(make: (most: number, runMost?: number) => Envelope): string {
  for (const [most, runMost] of [
    [50, 10],
    [50, 3],
    [50, 0],
    [25, 10],
    [25, 3],
    [25, 0],
    [10, 3],
    [10, 0],
    [5, 0],
    [0, 0],
  ] as const) {
    const raw = JSON.stringify(make(most, runMost));
    if (fits(raw)) return raw;
  }
  throw new RangeError("Envelope exceeds 256 KiB at the smallest snapshot size");
}

export type ParseEnvelopeResult =
  { readonly ok: true; readonly envelope: Envelope } | { readonly ok: false; readonly why: string };

export function parseEnvelope(raw: string | Uint8Array): ParseEnvelopeResult {
  const small = typeof raw === "string" ? fits(raw) : raw.byteLength <= MAX_BYTES;
  if (!small) return { ok: false, why: "size" };
  let text: string;
  try {
    text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return { ok: false, why: "json" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, why: "json" };
  }
  const parsed = envelopeSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, why: `field:${pathOf(parsed.error)}` };
  }
  return { ok: true, envelope: parsed.data };
}
