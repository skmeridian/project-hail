export const TEST_ALERT: string;
export const RECOVERY_TEXT: string;
export function parseTimeout(raw: string | undefined): number;
export function alertEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string>;
export function watchOnce(io: {
  doctor(): Promise<{ readonly code: number; readonly stdout: string }>;
  readState(): Promise<string>;
  alert(send: "alert" | "recovery", stdin: string): Promise<boolean>;
  writeState(state: "clear" | "firing"): Promise<void>;
}): Promise<{
  readonly ok: boolean;
  readonly state: "clear" | "firing";
  readonly send: "none" | "alert" | "recovery";
}>;

export function watchRefused(platform: string): string | null;
export function readState(text: unknown): "clear" | "firing";
export function stateText(state: "clear" | "firing"): string;
export function nextWatch(
  state: "clear" | "firing",
  problem: boolean,
): { state: "clear" | "firing"; send: "none" | "alert" | "recovery" };
export function decide(
  text: unknown,
  exitCode: number,
): { state: "clear" | "firing"; send: "none" | "alert" | "recovery" };
export function commandFileAllowed(facts: {
  readonly platform: string;
  readonly uid: number;
  readonly mode: number;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
}): boolean;
export function parseAlertCommand(text: string): string[] | null;
export function alertStdin(send: string, doctorStdout: string): string;
export function writeState(
  file: string,
  state: "clear" | "firing",
  io: {
    write(target: string, text: string): Promise<void>;
    chmod(target: string, mode: number): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    unlink(target: string): Promise<void>;
  },
): Promise<void>;
