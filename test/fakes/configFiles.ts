import type { ConfigFiles } from "../../src/config/load.js";

/**
 * In-memory files for configuration loading. A path that was not added
 * rejects the way a missing file does, and every read is recorded so a test
 * can assert that nothing was read at all.
 */
export class FakeConfigFiles implements ConfigFiles {
  readonly reads: string[] = [];
  private readonly contents = new Map<string, string>();

  constructor(files: Readonly<Record<string, string>> = {}) {
    for (const [path, content] of Object.entries(files)) this.contents.set(path, content);
  }

  readText(path: string): Promise<string> {
    this.reads.push(path);
    const content = this.contents.get(path);
    if (content === undefined) {
      return Promise.reject(Object.assign(new Error("no such file"), { code: "ENOENT" }));
    }
    return Promise.resolve(content);
  }

  listFiles(): Promise<readonly { readonly name: string; readonly modifiedAt: Date }[]> {
    return Promise.resolve([]);
  }
}
