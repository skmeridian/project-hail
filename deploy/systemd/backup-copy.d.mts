export interface CopyPlan {
  readonly dir: string;
  readonly url: string;
  readonly tenant: string;
  readonly client: string;
  readonly signin: string;
  readonly seal: string;
  readonly minFree: string | undefined;
  readonly childEnv: Readonly<Record<string, string>>;
}
export type CopyPlanResult = CopyPlan | { readonly off: true } | { readonly error: "settings" };
export interface CopyIo {
  print(line: string): void;
  readdir(dir: string): Promise<string[]>;
  size(file: string): Promise<number>;
  freeBytes(dir: string): Promise<number>;
  unlink(file: string): Promise<void>;
  readFile(file: string): Promise<Buffer>;
  readText(file: string): Promise<string>;
  spawn(argv: readonly string[], env: Readonly<Record<string, string>>): Promise<number>;
  chmod(file: string, mode: number): Promise<void>;
  fetch(url: string, init: RequestInit & { readonly duplex?: "half" }): Promise<Response>;
  stream(file: string): NodeJS.ReadableStream;
  now(): number;
  sleep(ms: number): Promise<void>;
  atomicState(file: string, text: string): Promise<void>;
}
export function copyPlan(env: Readonly<Record<string, string | undefined>>): CopyPlanResult;
export function readCopyState(text: string): {
  readonly version: 1;
  readonly dump: string;
  readonly copiedAt: string;
  readonly bytes: number;
  /** When the sign-in certificate ends. */
  readonly signInEnds: string;
} | null;
export function sealArgs(input: string, output: string, cert: string): string[];
export function readCertificates(
  signInPem: Buffer,
  sealPem: Buffer,
): { readonly signInDer: Buffer; readonly signInEnds: string } | null;
export function systemIo(): CopyIo;
export function applyCopy(plan: CopyPlanResult, io: CopyIo): Promise<boolean>;

export function makeClientAssertion(
  plan: CopyPlan,
  certDer: Buffer,
  keyPem: Buffer,
  now: number,
): string;
