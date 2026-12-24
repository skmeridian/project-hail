import type {
  ProvidedSecret,
  SecretExecResult,
  SecretExecRunner,
  SecretExecSpec,
  SecretFileReader,
  SecretProvider,
  SecretRequest,
} from "../../src/secrets/index.js";
import { Secret, SecretError } from "../../src/secrets/index.js";

/**
 * An invented, secret-looking value assembled at run time, so no literal in
 * the repository has the shape of a credential. Different seeds give
 * different values.
 */
export function inventedValue(seed: string, length = 40): string {
  const alphabet = "Qw3rTy7UiOp9AsDf1GhJk5LzXc2VbNm8";
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    const code = seed.charCodeAt(i % seed.length) + i * 7;
    out += alphabet[code % alphabet.length] ?? "x";
  }
  return out;
}

/** An in-memory file system for the file provider: paths map to contents or to an error code. */
export class FakeSecretFiles implements SecretFileReader {
  readonly files = new Map<string, string>();
  readonly failures = new Map<string, string>();
  readonly reads: string[] = [];

  read(path: string, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
    this.reads.push(path);
    const failure = this.failures.get(path);
    const text = this.files.get(path);
    if (failure !== undefined || text === undefined) {
      return Promise.reject(
        Object.assign(new Error("fake fs failure"), { code: failure ?? "ENOENT" }),
      );
    }
    if (Buffer.byteLength(text, "utf8") > maxBytes)
      return Promise.resolve({ text: "", tooLarge: true });
    return Promise.resolve({ text, tooLarge: false });
  }
}

/** A scripted command runner: records every spec and answers from a queue (the last answer repeats). */
export class FakeSecretExec implements SecretExecRunner {
  readonly calls: SecretExecSpec[] = [];
  private readonly answers: Partial<SecretExecResult>[];

  constructor(...answers: Partial<SecretExecResult>[]) {
    this.answers = answers;
  }

  run(spec: SecretExecSpec): Promise<SecretExecResult> {
    this.calls.push(spec);
    const answer = this.answers.length > 1 ? this.answers.shift() : this.answers[0];
    return Promise.resolve({
      exitCode: 0,
      stdout: "",
      timedOut: false,
      outputTooLarge: false,
      launchFailed: false,
      ...answer,
    });
  }
}

/**
 * A scripted provider for resolver tests. Each `resolve` takes the next
 * scripted step for the secret's name (the last step repeats): a string is
 * returned as the value, an error is thrown.
 */
export class FakeSecretProvider implements SecretProvider {
  readonly experimental = false;
  readonly calls: string[] = [];
  private readonly script = new Map<string, (string | Error | ProvidedSecret)[]>();
  /** When set, `resolve` waits for this before answering, so tests can overlap calls. */
  gate: Promise<void> | undefined;

  constructor(readonly scheme = "fake") {}

  set(name: string, ...steps: (string | Error | ProvidedSecret)[]): this {
    this.script.set(name, steps);
    return this;
  }

  async resolve(request: SecretRequest): Promise<ProvidedSecret> {
    const { name } = request.declaration;
    this.calls.push(name);
    if (this.gate !== undefined) await this.gate;
    const steps = this.script.get(name) ?? [];
    const step = steps.length > 1 ? steps.shift() : steps[0];
    if (step === undefined)
      throw new SecretError("not-found", `secret '${name}': not scripted`, name);
    if (step instanceof Error) throw step;
    return typeof step === "string" ? { secret: new Secret(step) } : step;
  }
}
