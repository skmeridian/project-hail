/**
 * Splits the log of one GitHub Actions job into its steps. The log has no
 * step names; what it has is the line with which the runner opens each step.
 */

/** A step in whose part of the log the runner reported an error. */
export interface FailedStep {
  /** True only for a step known to do nothing but prepare the job. */
  readonly setup: boolean;
  /** Its part of the log. Untrusted text. */
  readonly text: string;
}

const STEP = /^##\[group\]Run (.*)$/u;
const AFTER_STEPS = /^Post job cleanup\.$/u;
/** The first line of every complete log. Without it the start was cut off, and may have held anything. */
const LOG_START = /^Current runner version: /u;

/** Actions that fetch the code, a tool or a cache. */
const SETUP_ACTION =
  /^(?:actions\/(?:checkout|cache|cache\/restore|download-artifact)|docker\/login-action|[\w.-]+\/(?:setup-[\w.-]+|action-setup))@\S+$/u;
/**
 * One command that installs dependencies. The character class of the options
 * keeps out everything a shell could start a second command with.
 */
const INSTALL =
  /^(?:npm (?:ci|install)|pnpm (?:install|i)|yarn install|bun install|pip3? install|poetry install|uv sync|bundle install|composer install|go mod download|cargo fetch|dotnet restore)(?: [\w@./=:^~-]+)*$/u;

/** Whether the step that `lines` opens only prepares the job. */
function isSetup(title: string, lines: readonly string[]): boolean {
  if (SETUP_ACTION.test(title)) return true;
  if (!INSTALL.test(title)) return false;
  // The title is only the first line of a script. The runner prints the whole script below it.
  return lines[1]?.trim() === title && /^shell: /u.test(lines[2] ?? "");
}

/**
 * The steps that failed, in order. `log` is the cleaned log of one job, with
 * no line in front of it that the runner did not write.
 *
 * Invariants: a part of the log that belongs to no known step is never
 * called setup, and a log of another CI system yields no step. The program
 * under test can print such lines too, so the answer is a hint and may only
 * decide on something harmless.
 */
export function failedSteps(log: string): readonly FailedStep[] {
  const lines = log.split(/\r\n|\n|\r/u);
  const steps: { setup: boolean; readonly lines: string[] }[] = [
    { setup: LOG_START.test(lines[0] ?? ""), lines: [] },
  ];
  for (const [index, line] of lines.entries()) {
    const title = STEP.exec(line)?.[1]?.trim();
    if (title !== undefined) {
      steps.push({ setup: isSetup(title, lines.slice(index, index + 3)), lines: [] });
    } else if (AFTER_STEPS.test(line)) {
      steps.push({ setup: false, lines: [] });
    }
    steps.at(-1)?.lines.push(line);
  }
  return steps
    .filter((step) => step.lines.some((line) => line.startsWith("##[error]")))
    .map((step) => ({ setup: step.setup, text: step.lines.join("\n") }));
}
