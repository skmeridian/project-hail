/** Title prefixes GitLab reads as "draft": `[Draft]`, `Draft:` and `(Draft)`, at the start of the title. */
const DRAFT_PREFIX_RE = /^\s*(?:\[draft\]|draft:|\(draft\))\s*/iu;

/** True when the title starts with a draft prefix. */
export function hasDraftPrefix(title: string): boolean {
  return DRAFT_PREFIX_RE.test(title);
}

/**
 * The title that puts a merge request in the wanted draft state. Draft status
 * on GitLab is carried by the title, so this is the whole mechanism. Marking
 * ready removes every leading draft prefix; marking draft adds one `Draft:`
 * only if none is there, so the function is idempotent in both directions.
 */
export function titleForDraft(title: string, draft: boolean): string {
  let bare = title;
  while (DRAFT_PREFIX_RE.test(bare)) bare = bare.replace(DRAFT_PREFIX_RE, "");
  if (!draft) return bare;
  return hasDraftPrefix(title) ? title : `Draft: ${bare}`;
}
