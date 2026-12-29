import { loadConfig } from "../../config/load.js";
import type { HailConfig } from "../../config/types.js";
import type { SeenRepos } from "../../core/issueStatusRead.js";
import { readStatuses } from "../../core/statusRead.js";
import type { StatusList } from "../../core/statusRead.js";
import { snapshotOf } from "../../core/statusSnapshot.js";
import { fitEnvelope, parseEnvelope } from "../../web/wire.js";
import type { Envelope } from "../../web/wire.js";
import { signBody, HAIL_SIGNATURE_HEADER, HAIL_TIME_HEADER } from "../../web/signature.js";
import { parseDuration } from "../../util/duration.js";
import type { FetchResponse } from "../../forge/transport.js";
import { STATUS_EFFECTS, statusWords } from "../compose/status.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { ENV_READ_DATABASE_URL } from "./status.js";

/** Setting holding the website request secret. */
export const ENV_WEBSITE_PUSH_SECRET = "HAIL_WEBSITE_PUSH_SECRET";
const MIN_SECRET = 32;
const TIMEOUT_MS = 20_000;
/** How far the website lets two clocks be apart. */
const MAX_CLOCK_GAP_MS = 5 * 60_000;

/** The repositories one reader entry may see: those Hail serves now, and never "no filter". */
function reposFor(config: HailConfig, wanted: "all" | readonly string[]): SeenRepos {
  const names = wanted === "all" ? null : new Set(wanted.map((name) => name.toLowerCase()));
  const list = Object.entries(config.repos)
    .filter(([slug, { enabled }]) => enabled && (names === null || names.has(slug.toLowerCase())))
    .map(([slug, { forge }]) => ({ forge, slug }));
  return { defaultForge: config.default_forge, list };
}

type Made =
  | { readonly kind: "good"; readonly raw: string; readonly envelope: Envelope }
  | { readonly kind: "refused"; readonly field: string };

/** The report as it is sent, after the same check the website makes. */
function made(make: (most: number) => Envelope): Made {
  let raw: string;
  try {
    raw = fitEnvelope(make);
  } catch {
    return { kind: "refused", field: "size" };
  }
  const parsed = parseEnvelope(raw);
  if (!parsed.ok) return { kind: "refused", field: parsed.why.replace(/^field:/u, "") };
  return { kind: "good", raw, envelope: parsed.envelope };
}

/** What a refusal over the signature comes from, as far as the website's own clock tells. */
function whyUnsigned(headers: FetchResponse["headers"], now: Date): string {
  let date = Number.NaN;
  headers.forEach((value, name) => {
    if (name.toLowerCase() === "date") date = Date.parse(value);
  });
  const gap = now.getTime() - date;
  if (Number.isNaN(gap)) return "the secrets differ or the clocks are more than 5 minutes apart";
  if (Math.abs(gap) <= MAX_CLOCK_GAP_MS) return "the secrets differ";
  const minutes = String(Math.round(Math.abs(gap) / 60_000));
  return `this computer's clock is ${minutes} minutes ${gap > 0 ? "ahead of" : "behind"} the website's`;
}

/** `hail publish-status`: reads each configured view once and sends one signed report. */
export const publishStatusCommand: Command = {
  path: ["publish-status"],
  summary: "Send one status snapshot to the configured website",
  positionals: [],
  flags: [],
  run: async (context) => {
    const { env, files, clock, stderr, stdout } = context;
    const fail = (sentence: string): number => {
      stderr(`hail: ${sentence}\n`);
      return EXIT_FAILURE;
    };
    const readUrl = env[ENV_READ_DATABASE_URL]?.trim() ?? "";
    if (readUrl === "")
      return fail(
        `${ENV_READ_DATABASE_URL} is not set; publish-status uses no other database account`,
      );
    let config: HailConfig;
    try {
      ({ config } = await loadConfig({ env, files }));
    } catch {
      return fail("the configuration could not be read; run hail config check");
    }
    const push = config.website?.push;
    if (push === undefined) return fail("website.push is not configured; nothing was sent");
    const secret = env[ENV_WEBSITE_PUSH_SECRET] ?? "";
    if (secret.length < MIN_SECRET)
      return fail(
        `${ENV_WEBSITE_PUSH_SECRET} must be set and have at least ${String(MIN_SECRET)} characters`,
      );

    const views: { readonly readers: readonly string[]; readonly list: StatusList }[] = [];
    try {
      const db = context.connectDb({
        ...{ connectionString: readUrl, maxConnections: 1, schema: "hail_read" },
        connectTimeoutMs: 10_000,
      });
      try {
        // Started by hand nothing else ends a read that hangs.
        await db.query("SET statement_timeout = 10000");
        // All views together, so that the send still fits into the time the service gives.
        await db.query("SET transaction_timeout = 30000");
        const { words, issueWords } = statusWords(config);
        const filters = push.readers.map(({ repos }) => ({ repos: reposFor(config, repos) }));
        const lists = await readStatuses(db, filters, STATUS_EFFECTS, words, issueWords);
        push.readers.forEach(({ accounts }, at) => {
          const list = lists[at];
          if (list !== undefined) views.push({ readers: accounts, list });
        });
      } finally {
        await db.close().catch(() => undefined);
      }
    } catch {
      return fail("the status could not be read from the database");
    }

    const everySeconds = parseDuration(push.every) / 1000;
    // All views are from one moment, so of two reports that overlap the later one is newer in every part.
    const readAt = new Date(Math.min(...views.map(({ list }) => list.readAt.getTime())));
    const envelopeWith = (most: number): Envelope => ({
      ...{ schema: 1, readAt, everySeconds },
      views: views.map(({ readers, list }) => ({
        ...{ readers, snapshot: snapshotOf(list, { everySeconds, most }) },
      })),
    });
    const whole = made(envelopeWith);
    if (whole.kind === "refused")
      fail(`this report does not pass its own check at ${whole.field}; it goes without entries`);
    // One bad entry must not make the page say that Hail is silent.
    const report = whole.kind === "good" ? whole : made(() => envelopeWith(0));
    if (report.kind === "refused")
      return fail(`the report without entries does not pass at ${report.field}; nothing was sent`);

    const signed = signBody(secret, clock.now(), new TextEncoder().encode(report.raw));
    let response: FetchResponse;
    try {
      response = await context.fetch(push.url, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          [HAIL_TIME_HEADER]: signed.time,
          [HAIL_SIGNATURE_HEADER]: signed.signature,
        },
        body: report.raw,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      return fail("the website could not be reached");
    }
    const { status, headers } = response;
    if (status === 409) {
      stdout("the website has a newer report already; nothing to do\n");
      return whole.kind === "good" ? EXIT_OK : EXIT_FAILURE;
    }
    if (status >= 200 && status < 300) {
      const shown = report.envelope.views.reduce(
        (sum, { snapshot }) => sum + snapshot.pullRequests.shown + snapshot.issues.shown,
        0,
      );
      const total = views.reduce((sum, { list }) => sum + list.total + list.issueTotal, 0);
      const left = String(Math.max(0, total - shown));
      stdout(`sent ${String(views.length)} views, ${String(shown)} entries, ${left} left out\n`);
      return whole.kind === "good" ? EXIT_OK : EXIT_FAILURE;
    }
    const why =
      status === 401
        ? `; ${whyUnsigned(headers, clock.now())}`
        : status === 422
          ? "; the website's version may be older or newer than this Hail's"
          : "";
    return fail(`the website answered with status ${String(status)}${why}`);
  },
};
