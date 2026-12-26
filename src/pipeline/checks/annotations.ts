import type { CheckAnnotation } from "../../forge/types.js";
import type { FailingLine } from "./failingLine.js";

/** Where a check says that something failed. Untrusted text, already redacted. */
export interface FailurePlace {
  readonly file: string;
  readonly line?: number;
  /** Everything it says about the failure, to compare with a test's name. */
  readonly text: string;
  /** The first line of its message. */
  readonly error?: string;
}

/**
 * The directory a CI system names when it knows no file: GitHub Actions
 * attaches "the process ended with an error" to it.
 */
const NO_FILE = /^\.github\/?$/u;
const MAX_FILE_CHARS = 200;
const MAX_ERROR_CHARS = 200;

/** A plain relative path: nothing that leaves the repository or breaks out of a line. */
function isPlainPath(file: string): boolean {
  return (
    file !== "" &&
    file.length <= MAX_FILE_CHARS &&
    !NO_FILE.test(file) &&
    !/^[/\\~]|^[A-Za-z]:|[\p{Cc}\p{Cf}`]/u.test(file) &&
    !file.split(/[/\\]/u).includes("..")
  );
}

/**
 * The places of the remarks that report a failure, in the order given. Pure.
 *
 * Invariant: only the level and the path decide what is kept, never the
 * wording: the text comes from the code under test, which can write anything.
 *
 * @param clean removes credentials from a text; null when nothing is left
 */
export function failurePlaces(
  annotations: readonly CheckAnnotation[],
  clean: (text: string) => string | null,
): readonly FailurePlace[] {
  return annotations.flatMap((one): FailurePlace[] => {
    if (one.level !== "failure" || !isPlainPath(one.path) || clean(one.path) !== one.path) {
      return [];
    }
    const message = clean(one.message ?? "") ?? "";
    const error = message
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line !== "");
    return [
      {
        file: one.path,
        ...(one.line === undefined ? {} : { line: one.line }),
        text: `${clean(one.title ?? "") ?? ""}\n${message}`,
        ...(error === undefined
          ? {}
          : { error: Array.from(error).slice(0, MAX_ERROR_CHARS).join("") }),
      },
    ];
  });
}

/** The test's own name, without the file and the groups a runner prints before it; "" for none. */
function ownName(test: string): string {
  return (test.split(/::|\s+[>›](?:\s+|$)/u).at(-1) ?? "").trim();
}

/**
 * Adds to what the output says the place a check names for it. Pure.
 *
 * Invariant: a place is joined to a failure of the output only when the place
 * names that test or its file, or when it is the only one. A check can fail in
 * several places, and the wrong line is worse than none.
 */
export function withPlace(
  said: FailingLine | null,
  places: readonly FailurePlace[],
): FailingLine | null {
  const [first] = places;
  if (first === undefined) return said;
  if (said?.test === undefined && said?.loadFailed !== true) {
    // The output names no test, so the first place is the better source of both.
    const error = first.error ?? (places.length === 1 ? said?.error : undefined);
    return { ...at(first), ...(error === undefined ? {} : { error }) };
  }
  const { file } = said;
  const name = ownName(said.test ?? "");
  const place =
    // Every text contains the empty one, so no name must never look like a match.
    (name === "" ? undefined : places.find(({ text }) => text.includes(name))) ??
    (file === undefined ? undefined : places.find((one) => one.file === file)) ??
    (places.length === 1 && file === undefined ? first : undefined);
  if (place === undefined) return said;
  const error = said.error ?? place.error;
  return { ...said, ...at(place), ...(error === undefined ? {} : { error }) };
}

function at({ file, line }: FailurePlace): Pick<FailingLine, "file" | "line"> {
  return { file, ...(line === undefined ? {} : { line }) };
}
