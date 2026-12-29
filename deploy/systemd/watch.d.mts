export const TEST_ALERT: string;
export const SIGN_OF_LIFE_TEXT: string;
export function parseTimeout(raw: string | undefined): number;
export function alertEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string>;
export function watchOnce(io: {
  doctor(): Promise<{ readonly code: number; readonly stdout: string }>;
  readState(): Promise<string | null>;
  alert(send: string, stdin: string): Promise<boolean>;
  writeState(state: string): Promise<void>;
  now?(): number;
  signOfLife?(stdin: string): Promise<boolean>;
}): Promise<{
  readonly ok: boolean;
  readonly state: unknown;
  readonly send: string;
  readonly stateUnreadable: boolean;
  readonly stored: boolean;
  readonly delivered: boolean;
}>;

export function watchRefused(platform: string): string | null;
export function readWatchState(text: string | null): {
  readonly entries: Readonly<
    Record<string, { readonly looks: number; readonly lastMessageAt: number | null }>
  >;
};
export function watchStateText(state: unknown): string;
export function doctorProblems(result: { readonly code: number; readonly stdout: string }): {
  readonly readable: boolean;
  readonly checks: readonly {
    readonly id: string;
    readonly level: "ok" | "warning" | "problem";
    readonly detail?: string;
    readonly about?: readonly { readonly kind: string; readonly value: string }[];
  }[];
};
export function decideDoctor(
  state: {
    readonly entries: Readonly<
      Record<string, { readonly looks: number; readonly lastMessageAt: number | null }>
    >;
  },
  result: { readonly code: number; readonly stdout: string },
  now: number,
  remembers?: boolean,
): {
  readonly state: unknown;
  readonly messages: readonly {
    readonly id: string;
    readonly kind: "problem" | "recovery";
    readonly text: string;
  }[];
};
export function commandFileAllowed(facts: {
  readonly platform: string;
  readonly uid: number;
  readonly mode: number;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
}): boolean;
export function parseAlertCommand(text: string): string[] | null;
export function writeState(
  file: string,
  state: string,
  io: {
    write(target: string, text: string): Promise<void>;
    chmod(target: string, mode: number): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    unlink(target: string): Promise<void>;
  },
): Promise<void>;
