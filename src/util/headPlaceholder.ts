/**
 * Puts `value` in place of the head commit in a configured text. Pure.
 *
 * Invariant: `{head}` and `{head_sha}` mean the same wherever a text may name
 * the head commit, so no setting accepts one spelling and posts the other as
 * written.
 */
export function fillHead(text: string, value: string): string {
  return text.replace(/\{head(?:_sha)?\}/gu, () => value);
}
