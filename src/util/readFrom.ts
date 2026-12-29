import { open } from "node:fs/promises";

/**
 * The bytes of a regular file from an offset to its present end, or null when
 * there is no such file. Used to follow a file that another process appends
 * to. Anything but a regular file counts as absent.
 */
export async function readFrom(target: string, offset: number): Promise<Uint8Array | null> {
  let handle;
  try {
    handle = await open(target, "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const start = offset < 0 ? Math.max(0, stat.size + offset) : Math.min(offset, stat.size);
    const bytes = new Uint8Array(Math.max(0, stat.size - start));
    let filled = 0;
    while (filled < bytes.byteLength) {
      const left = bytes.byteLength - filled;
      const { bytesRead } = await handle.read(bytes, filled, left, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } finally {
    await handle.close();
  }
}
