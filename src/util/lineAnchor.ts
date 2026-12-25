/** Whether a valid pattern has an alternative outside every group: `^a|b` anchors only `a`. */
function hasOpenAlternative(source: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") i += 1;
    else if (inClass) inClass = char !== "]";
    else if (char === "[") inClass = true;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "|" && depth === 0) return true;
  }
  return false;
}

/**
 * Whether a valid regular expression, used with the multi-line flag, can match
 * only text that a line begins with. Pure.
 *
 * Invariant: true only for a source that starts with `^`, has no alternative
 * outside a group, and does not go on with something that matches any
 * character (`^.*`, `^[^x]*`, `^(?:.*)`), which would undo the anchor.
 */
export function isLineAnchored(source: string): boolean {
  if (!source.startsWith("^") || hasOpenAlternative(source)) return false;
  return !/^\^(?:\((?:\?:)?)*(?:\.|\[\^|\\[SWD]|\[(?:\\[sS]\\[sS]|\\[wW]\\[wW]|\\[dD]\\[dD]))/u.test(
    source,
  );
}
