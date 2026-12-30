import { loadConfig } from "../../config/load.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import type { StatusList } from "../../core/statusRead.js";
import { fitEnvelope, parseEnvelope, wrongFact } from "../../web/wire.js";
import type { Envelope } from "../../web/wire.js";
import { signBody, HAIL_SIGNATURE_HEADER, HAIL_TIME_HEADER } from "../../web/signature.js";
import { MAX_ANSWER_BYTES, parseAnswer } from "../../web/changeAnswer.js";
import { parseDuration } from "../../util/duration.js";
import type { FetchResponse } from "../../forge/transport.js";
import { readStatusViews } from "../compose/statusEnvelope.js";
import { siteFactsOf } from "../compose/siteFacts.js";
import type { SiteChangeRow } from "../compose/siteFacts.js";
import { parseSiteTree } from "../../core/siteTree.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { JsonValue } from "../../core/types/json.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { ENV_READ_DATABASE_URL } from "./status.js";

/** Setting holding the website request secret. */
export const ENV_WEBSITE_PUSH_SECRET = "HAIL_WEBSITE_PUSH_SECRET";
const MIN_SECRET = 32;
const TIMEOUT_MS = 20_000;
/** How far the website lets two clocks be apart. */
const MAX_CLOCK_GAP_MS = 5 * 60_000;

/** The answer of the website, or null when it is larger than one can be. */
async function answerText(response: FetchResponse): Promise<string | null> {
  const { body } = response;
  if (body === undefined || body === null) return response.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Brings the changes in the website's answer to where they wait. What they ask for is judged by `hail tick`. */
async function takeChanges(
  response: FetchResponse,
  connect: () => Db,
): Promise<{ readonly arrived: number } | { readonly failed: string }> {
  const raw = await answerText(response).catch(() => null);
  const changes = raw === null ? null : parseAnswer(raw);
  if (changes === null) return { failed: "the website's answer with changes could not be used" };
  if (changes.length === 0) return { arrived: 0 };
  let arrived = 0;
  try {
    const db = connect();
    try {
      for (const { id, raw: message, signature } of changes) {
        const { rows } = await db.query<{ readonly keep: boolean }>(
          "SELECT hail_site.keep($1::uuid, $2, $3) AS keep",
          [id, message, signature],
        );
        if (rows[0]?.keep === true) arrived += 1;
      }
    } finally {
      await db.close().catch(() => undefined);
    }
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    return {
      failed: ["42501", "3F000", "42883"].includes(code)
        ? "changes of the website were not taken: the database login must be in hail_publisher, and reader.sql must have run"
        : "changes of the website could not be stored in the database",
    };
  }
  return { arrived };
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

/** The stored changes, and what became of the messages of the last day. */
async function readSiteRows(
  db: Db,
): Promise<{ readonly tree: SiteTreeRead; readonly rows: readonly SiteChangeRow[] }> {
  const stored = await db.query<{ readonly value: JsonValue }>(
    "SELECT value FROM hail_site.runtime_config",
  );
  const { rows } = await db.query<SiteChangeRow>(
    `SELECT id, state, reason, received_at, settled_at FROM hail_site.site_change
      WHERE received_at > now() - interval '1 day' ORDER BY received_at DESC, id LIMIT 500`,
  );
  return { tree: parseSiteTree(stored.rows[0]?.value ?? null), rows };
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
    let rawConfig: unknown;
    try {
      ({ config, raw: rawConfig } = await loadConfig({ env, files }));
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

    const connect = (): Db =>
      context.connectDb({
        ...{ connectionString: readUrl, maxConnections: 1, schema: "hail_read" },
        connectTimeoutMs: 10_000,
      });
    let envelopeWith: (most: number, runMost?: number) => Envelope;
    let lists: readonly StatusList[];
    let factsFailed = false;
    try {
      const db = connect();
      try {
        const data = await readStatusViews(
          db,
          config,
          push.readers,
          parseDuration(push.every) / 1000,
        );
        lists = data.lists;
        envelopeWith = data.envelopeWith;
        if (config.website?.changes?.enabled === true) {
          try {
            const facts = siteFactsOf({
              ...{ raw: rawConfig, file: config, now: clock.now() },
              ...(await readSiteRows(db)),
            });
            const wrong = wrongFact(facts);
            // One bad value must not make the page say that Hail is silent.
            if (wrong === null)
              envelopeWith = (most, runMost) => ({
                ...data.envelopeWith(most, runMost),
                changes: facts,
              });
            else {
              factsFailed = true;
              stderr(
                `hail: the settings do not pass the website's check at ${wrong}; they are left out\n`,
              );
            }
          } catch {
            stderr(
              "hail: the settings could not be read and are left out: the database login must be in hail_publisher, and reader.sql must have run\n",
            );
            factsFailed = true;
          }
        }
      } finally {
        await db.close().catch(() => undefined);
      }
    } catch {
      return fail("the status could not be read from the database");
    }

    const views = push.readers.flatMap(({ accounts }, at) => {
      const list = lists[at];
      return list === undefined ? [] : [{ readers: accounts, list }];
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
      return whole.kind === "good" && !factsFailed ? EXIT_OK : EXIT_FAILURE;
    }
    if (status >= 200 && status < 300) {
      const shown = report.envelope.views.reduce(
        (sum, { snapshot }) => sum + snapshot.pullRequests.shown + snapshot.issues.shown,
        0,
      );
      const total = views.reduce((sum, { list }) => sum + list.total + list.issueTotal, 0);
      const left = String(Math.max(0, total - shown));
      stdout(`sent ${String(views.length)} views, ${String(shown)} entries, ${left} left out\n`);
      if (config.website?.changes?.enabled === true) {
        if (status === 204)
          stderr("hail: the website hands out no changes (HAIL_WEBSITE_CHANGES)\n");
        else {
          const taken = await takeChanges(response, connect);
          if ("failed" in taken) return fail(taken.failed);
          stdout(`${String(taken.arrived)} new changes from the website\n`);
        }
      }
      return whole.kind === "good" && !factsFailed ? EXIT_OK : EXIT_FAILURE;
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
