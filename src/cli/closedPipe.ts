/**
 * Commands whose output is their log. When nobody can read it any more they
 * fail as before: a worker that goes on unheard is worse than one that stops.
 */
const LOGS: readonly string[] = ["worker", "serve", "tick", "poll", "gc"];

/**
 * What to do when standard output fails. The reader of a list may close it
 * early (`hail decisions | head`); that is no fault, so the command ends as it
 * would have and prints no error. With `--follow` it would go on for as long as
 * the run does, so there the error ends it. Every other failure is thrown on.
 */
export function onOutputError(argv: readonly string[]): (error: Error) => void {
  const goesOn = LOGS.includes(argv[0] ?? "") || argv.includes("--follow");
  const logs = goesOn && !argv.includes("--help");
  return (error) => {
    const closed = "code" in error && (error.code === "EPIPE" || error.code === "EOF");
    if (!closed || logs) throw error;
  };
}
