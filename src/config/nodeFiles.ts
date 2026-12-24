import { readFile } from "node:fs/promises";
import type { ConfigFiles } from "./load.js";

/** The real file system. A thin shell with no logic of its own, so everything above it is testable without disk. */
export const nodeConfigFiles: ConfigFiles = {
  readText: (path) => readFile(path, "utf8"),
};
