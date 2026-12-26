/** Symbolic links a commit holds, and where they lead. */

/** Most links that are followed for one, as in most operating systems. */
const MAX_FOLLOWED = 40;

/**
 * Which links lead out of the directory the commit is written to, or cannot
 * be followed to an end. Links that pass through each other are followed.
 * A target that does not exist counts too: it could be created. Pure.
 *
 * @param links every link of the commit: its path, with `/`, and its target
 */
export function linksLeadingOut(links: ReadonlyMap<string, string>): string[] {
  return [...links.keys()].filter((link) =>
    // A backslash is part of a name on one system and a separator on another.
    [/\//u, /[\\/]/u].some((separator) => leadsOut(links, link, separator)),
  );
}

function leadsOut(links: ReadonlyMap<string, string>, link: string, separator: RegExp): boolean {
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
    const target = links.get(at.join("/"));
    if (target === undefined) continue;
    followed += 1;
    if (followed > MAX_FOLLOWED || /^(?:[\\/]|[a-z]:)/iu.test(target)) return true;
    at.pop();
    rest.unshift(...target.split(separator));
  }
  return false;
}
