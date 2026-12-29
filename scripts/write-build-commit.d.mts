export function commitText(raw: unknown): string;
export function readHead(
  root: string,
  run?: (root: string) => string,
  env?: Readonly<Record<string, string | undefined>>,
): string;
export function writeBuildCommit(
  root: string,
  run?: (root: string) => string,
  env?: Readonly<Record<string, string | undefined>>,
): string;
