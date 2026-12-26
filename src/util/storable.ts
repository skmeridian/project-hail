/** Postgres stores neither NUL nor half a surrogate pair; text of a model or of a person may hold either. */
export function storable(text: string): string {
  return text.replace(/\0|\p{Surrogate}/gu, "\uFFFD");
}
