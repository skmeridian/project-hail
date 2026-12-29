/**
 * `hail report`: one local file a person can attach to a bug report.
 * It sends nothing. The person has to read the file before sharing it.
 */
import type { HailConfig } from "../../config/types.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { gatherDoctor } from "../doctorGather.js";
import { buildReport, LOG_TAIL, type LogInput } from "../reportFile.js";
import { installation } from "./doctor.js";
import { SCHEMA } from "./breaker.js";

/** The first file log, if the configuration names one. The path is used to read and is not reported. */
function fileLogPath(config: HailConfig): string | null {
  for (const sink of config.observability.logs.sinks) {
    if (sink.type === "file") return sink.path;
  }
  return null;
}

async function logInput(context: CliContext, config: HailConfig | null): Promise<LogInput> {
  if (config === null) return { kind: "skipped" };
  const path = fileLogPath(config);
  if (path === null) return { kind: "none" };
  try {
    const bytes = await context.readFrom(path, -LOG_TAIL * 512);
    if (bytes === null) return { kind: "unread" };
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (bytes.byteLength < LOG_TAIL * 512) return { kind: "text", text };
    const boundary = text.indexOf("\n");
    return { kind: "text", text: boundary < 0 ? "" : text.slice(boundary + 1) };
  } catch {
    return { kind: "unread" };
  }
}

/**
 * Exit codes: 0 when the file was written, even if a check found a problem;
 * 1 when the file exists or cannot be written; 2 for a usage error.
 */
export const reportCommand: Command = {
  path: ["report"],
  summary: "Write a local file for a bug report and send nothing",
  positionals: [],
  flags: [
    {
      name: "output",
      kind: "value",
      placeholder: "<file>",
      help: "Where to write the file. Omitted: hail-report.json. An existing file is left as it is",
    },
    {
      name: "config",
      kind: "value",
      placeholder: "<file>",
      help: "The configuration file. Omitted: HAIL_CONFIG, HAIL_CONFIG_FILE, then hail.config.yaml",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const output =
      typeof args.flags["output"] === "string" ? args.flags["output"] : "hail-report.json";
    const { ports, close, config } = installation(context, args);
    try {
      const checks = await gatherDoctor(ports, { quick: false });
      const loaded = config();
      const document = buildReport({
        version: context.version,
        os: context.platform,
        arch: context.arch,
        node: context.node,
        checks,
        config: loaded,
        log: await logInput(context, loaded),
      });
      const body = new TextEncoder().encode(`${JSON.stringify(document, null, 2)}\n`);
      let wrote = false;
      try {
        wrote = await context.createFile(output, body);
      } catch {
        context.stderr("hail: the report file could not be written\n");
        return EXIT_FAILURE;
      }
      if (!wrote) {
        context.stderr("hail: the report file already exists\n");
        return EXIT_FAILURE;
      }
      context.stdout(`Wrote ${output}.\nRead that file before you share it. Hail sends nothing.\n`);
      return EXIT_OK;
    } catch {
      context.stderr("hail: the report file could not be written\n");
      return EXIT_FAILURE;
    } finally {
      await close();
    }
  },
};
