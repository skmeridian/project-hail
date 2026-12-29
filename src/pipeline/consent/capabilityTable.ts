import type { CapabilityRow, ForgeCapabilities, ForgeKind } from "../../forge/types.js";

type Fallbacks = {
  readonly [K in keyof ForgeCapabilities]: (value: ForgeCapabilities[K]) => string | null;
};

const missing =
  (text: string) =>
  (value: boolean): string | null =>
    value ? null : text;

/** What Hail does when a capability is missing or weaker. One entry per capability, checked by the compiler. */
const FALLBACKS: Fallbacks = {
  labels: missing("consent by reviewer request, command or branch"),
  hiddenMarkers: missing("state is in the database; markers are left out"),
  threadResolve: missing("the host replies and records the resolution itself"),
  drafts: (value) =>
    value === "native"
      ? null
      : value === "title-prefix"
        ? "draft state is read from the title prefix"
        : "drafts are not detected",
  mergeHeadGuard: (value) =>
    value === "native" ? null : "the head is re-read before the merge and verified after",
  mergeQueue: missing("direct merge only"),
  checks: missing("checks are unreadable; the gate blocks unless configuration allows no checks"),
  requiredChecks: missing(
    "only checks that reported or are named in checks.required count; the forge enforces its own rules at the merge",
  ),
  approvals: (value) =>
    value === "commit-bound" ? null : "approval is bound to a commit by Hail's stored verdict",
  webhookAuth: (value) => (value === "none" ? "polling ingest" : null),
  editHistory: missing("body trust falls back to the author"),
  reviewerRequest: missing("consent by label, command or branch"),
  branchSync: missing("the host merges the base locally and pushes"),
  issueSource: missing("issues are not read; the builder cannot be turned on"),
  issueParts: missing("parts of an issue are not created"),
};

function show(value: boolean | string): string {
  return typeof value === "boolean" ? (value ? "yes" : "no") : value;
}

/**
 * The capability rows of one forge instance, one per capability, in a fixed
 * order. Every capability appears, so a table never hides a missing one.
 */
export function capabilityRows(
  forgeId: string,
  kind: ForgeKind,
  capabilities: ForgeCapabilities,
): CapabilityRow[] {
  const row = <K extends keyof ForgeCapabilities>(capability: K): CapabilityRow => ({
    forgeId,
    kind,
    capability,
    value: show(capabilities[capability]),
    fallback: FALLBACKS[capability](capabilities[capability]),
  });
  return [
    row("labels"),
    row("reviewerRequest"),
    row("hiddenMarkers"),
    row("threadResolve"),
    row("drafts"),
    row("approvals"),
    row("checks"),
    row("requiredChecks"),
    row("mergeHeadGuard"),
    row("mergeQueue"),
    row("branchSync"),
    row("editHistory"),
    row("webhookAuth"),
    row("issueSource"),
    row("issueParts"),
  ];
}

/**
 * Renders capability rows as a plain-text table for startup output. Lines are
 * joined with `\n`; the caller owns the final line ending. Contains only
 * configuration keys and capability values, never a credential or a URL.
 */
export function formatCapabilityTable(rows: readonly CapabilityRow[]): string {
  const header = ["forge", "kind", "capability", "value", "fallback"];
  const cells = rows.map((row) => [
    row.forgeId,
    row.kind,
    row.capability,
    row.value,
    row.fallback ?? "-",
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((line) => (line[column] ?? "").length)),
  );
  const render = (line: readonly string[]): string =>
    line
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  const rule = widths.map((width) => "-".repeat(width));
  return [render(header), render(rule), ...cells.map(render)].join("\n");
}
