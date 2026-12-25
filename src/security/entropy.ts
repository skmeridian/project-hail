/**
 * Shannon entropy in bits per character. Used to tell a random credential
 * from a word or an identifier: `aaaaaaaa` scores 0, a random base64 string
 * scores well above 4.
 */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let total = 0;
  for (const count of counts.values()) total += count;
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / total;
    bits -= p * Math.log2(p);
  }
  return bits;
}

const PLACEHOLDER_WORD =
  /^(?:x+|\*+|\.+|-+|_+|changeme|change-me|change_me|example|placeholder|password|passwd|secret|token|redacted|todo|dummy|none|null|nil|undefined|true|false|your[-_a-z0-9]*|my[-_]?(?:password|secret|token))$/iu;

/**
 * True when a value is visibly a stand-in rather than a credential: a
 * variable reference (`${NAME}`, `$NAME`, `{{ name }}`, `%s`, `<name>`), a
 * redaction marker, or a conventional filler word. A placeholder is never
 * reported, so templates and documentation do not drown real findings.
 */
export function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return true;
  if (PLACEHOLDER_WORD.test(trimmed)) return true;
  if (/^\$[A-Za-z_({]/u.test(trimmed) || /^%[A-Za-z_]/u.test(trimmed)) return true;
  if (/\$\{|\$\(|\{\{|%s|\[REDACTED/u.test(trimmed)) return true;
  return /^<[^>]*>$/u.test(trimmed) || /^\[[^\]]*\]$/u.test(trimmed);
}
