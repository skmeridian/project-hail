/**
 * Reads a table by a name that came from outside, such as an event name or
 * a state on the wire. A plain `table[name]` also finds what every object
 * inherits, so an event called `constructor` would find a function.
 */
export function ownValue<T>(table: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}
