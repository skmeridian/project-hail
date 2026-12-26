/** Major, minor and patch of a version text such as `22.14` or `v22.14.1`, or null. */
function partsOf(text: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(text.trim());
  return match === null ? null : [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * Why this Node does not run Hail, or null when it does. Pure.
 *
 * @param running the version of the running Node, as `process.versions.node` gives it
 * @param required `engines.node` of the package, a single `>=` range. Any
 *   other text is not judged here: the package manager reads it too.
 */
export function nodeTooOld(running: string, required: unknown): string | null {
  const range = typeof required === "string" ? /^>=\s*(\S+)$/u.exec(required.trim()) : null;
  const least = range?.[1] === undefined ? null : partsOf(range[1]);
  const have = partsOf(running);
  if (least === null || have === null) return null;
  const at = [0, 1, 2].find((index) => have[index] !== least[index]);
  if (at === undefined || (have[at] ?? 0) > (least[at] ?? 0)) return null;
  return `Hail needs Node ${least.join(".")} or newer, and this is Node ${have.join(".")}`;
}
