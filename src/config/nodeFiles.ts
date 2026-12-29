import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ConfigFiles } from "./load.js";

/** The real file system. A thin shell with no logic of its own, so everything above it is testable without disk. */
export const nodeConfigFiles: ConfigFiles = {
  readText: (path) => readFile(path, "utf8"),
  async listFiles(dir) {
    const names = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const name of names) {
      if (!name.isFile()) continue;
      const facts = await stat(path.join(dir, name.name));
      files.push({ name: name.name, modifiedAt: facts.mtime });
    }
    return files;
  },
};
