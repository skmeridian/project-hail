/** Symbolic links a commit holds, and where they lead. */

/** Most links that are followed for one, as in most operating systems. */
const MAX_FOLLOWED = 40;

/**
 * Which links lead out of the directory the commit is written to, or cannot
 * be followed to an end. Links that pass through each other are followed.
 * A target that does not exist counts too: it could be created.
 *
 * Some file systems do not tell names apart by case, or by how an accent is
 * written. A commit does not say where it will be written, so each link is
 * followed once by its exact name and once without that difference. Pure.
 *
 * @param links every link of the commit: its path, with `/`, and its target
 */
export function linksLeadingOut(links: ReadonlyMap<string, string>): string[] {
  const folded = new Map<string, string | null>();
  for (const [link, target] of links) {
    const name = fold(link);
    // Two links that are one there: which of them counts is not known.
    folded.set(name, folded.has(name) && folded.get(name) !== target ? null : target);
  }
  const lookups: readonly Lookup[] = [(at) => links.get(at), (at) => folded.get(fold(at))];
  return [...links.keys()].filter((link) =>
    // A backslash is part of a name on one system and a separator on another.
    [/\//u, /[\\/]/u].some((separator) =>
      lookups.some((lookup) => leadsOut(lookup, link, separator)),
    ),
  );
}

/** The target of the link at a path. Undefined: no link. Null: a link, but it is not known which. */
type Lookup = (at: string) => string | null | undefined;

function fold(name: string): string {
  return name.normalize("NFC").toLowerCase().normalize("NFC");
}

function leadsOut(targetOf: Lookup, link: string, separator: RegExp): boolean {
  const at: string[] = [];
  const rest = link.split("/");
  let followed = 0;
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at.pop() === undefined) return true;
      continue;
    }
    at.push(part);
    const target = targetOf(at.join("/"));
    if (target === undefined) continue;
    if (target === null) return true;
    followed += 1;
    if (followed > MAX_FOLLOWED || /^(?:[\\/]|[a-z]:)/iu.test(target)) return true;
    at.pop();
    rest.unshift(...target.split(separator));
  }
  return false;
}
