import type { CliContext } from "../commands.js";

/** A port number, or null. 0 lets the operating system choose; the log says which it was. */
export function portOf(text: string): number | null {
  const port = /^\d{1,5}$/u.test(text) ? Number(text) : Infinity;
  return port <= 65_535 ? port : null;
}

/** The option `--metrics-port` as composition takes it. Null after saying what is wrong with it. */
export function metricsPortOf(
  context: Pick<CliContext, "stderr">,
  flag: string | boolean | undefined,
): { readonly metricsPort?: number } | null {
  if (typeof flag !== "string") return {};
  const port = portOf(flag);
  if (port !== null) return { metricsPort: port };
  context.stderr("hail: --metrics-port needs a number from 0 to 65535\n");
  return null;
}
