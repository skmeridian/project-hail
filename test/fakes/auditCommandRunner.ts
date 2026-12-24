import type {
  AuditCommandResult,
  AuditCommandRunner,
} from "../../src/security/vuln/commandSource.js";

/**
 * In-memory {@link AuditCommandRunner}. Returns the scripted result (or
 * throws the scripted error) and records every call, so tests can check the
 * argument array and working directory without starting a process.
 */
export class FakeAuditCommandRunner implements AuditCommandRunner {
  readonly calls: { argv: readonly string[]; cwd: string; timeoutMs: number }[] = [];

  constructor(private readonly script: AuditCommandResult | Error) {}

  run(
    argv: readonly string[],
    options: { readonly cwd: string; readonly timeoutMs: number },
  ): Promise<AuditCommandResult> {
    this.calls.push({ argv, cwd: options.cwd, timeoutMs: options.timeoutMs });
    return this.script instanceof Error
      ? Promise.reject(this.script)
      : Promise.resolve(this.script);
  }
}
