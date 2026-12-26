/**
 * Where the last run of characters of one kind begins: the length of the
 * text when it does not end in one. Reads from the end, so it costs the
 * length of that run and nothing more. Pure.
 *
 * @param kind matches exactly one character
 */
export function startOfLastRun(text: string, kind: RegExp): number {
  let at = text.length;
  while (at > 0 && kind.test(text.charAt(at - 1))) at -= 1;
  return at;
}
