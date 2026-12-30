import { z } from "zod";

import { ISSUE_STATUS_STATES } from "../core/issueStatus.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { STATUS_STATES } from "../core/status.js";
import { DUE_JOBS, MOST_PAUSES, PAUSED_PROGRAMS, PAUSE_REASONS } from "../core/statusHealth.js";
import { safeCode } from "../core/statusReasons.js";
import { isValidRepoSlug } from "../util/threadKey.js";

export interface Envelope {
  readonly schema: 1;
  readonly readAt: Date;
  readonly everySeconds: number;
  readonly views: readonly {
    readonly readers: readonly string[];
    readonly snapshot: StatusSnapshot;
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
const listing = (states: readonly string[]) =>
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
    pullRequests: listing(STATUS_STATES),
    issues: listing(ISSUE_STATUS_STATES),
    /** Absent in the report of an older Hail. */
    health: healthSchema.nullable().default(null),
  })
  .strict()
  .readonly();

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
    const steps = parsed.error.issues[0]?.path.map(String) ?? [];
    // What follows `counts` is a key of the sender's own, which is not repeated.
    const counts = steps.indexOf("counts");
    const path = (counts < 0 ? steps : steps.slice(0, counts + 1)).join(".") || "envelope";
    return { ok: false, why: `field:${path}` };
  }
  return { ok: true, envelope: parsed.data };
}
