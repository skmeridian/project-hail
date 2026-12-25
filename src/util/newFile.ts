import { open, rm } from "node:fs/promises";

/**
 * Writes a file that does not exist yet, readable by its owner only.
 *
 * Invariants:
 * - Whatever is at `target` already stays as it is, a link included: the
 *   answer is then false.
 * - A write that fails on the way leaves no half-written file.
 */
export async function createNewFile(target: string, bytes: Uint8Array): Promise<boolean> {
  let file;
  try {
    file = await open(target, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
  try {
    await file.writeFile(bytes);
    await file.close();
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(target, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}
