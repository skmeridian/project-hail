export function parseKeep(raw: unknown): number | null;
export function backupTimeout(raw: string | undefined): number;
export function stampName(date: Date): string;
export function chooseDrops(names: readonly string[], keep: number, made?: string): string[];
export function libpqEnv(url: string): Record<string, string> | { readonly error: string } | null;

export interface BackupPlan {
  readonly argv: readonly string[];
  readonly childEnv: Readonly<Record<string, string>>;
  readonly partial: string;
  readonly finalPath: string;
  readonly dir: string;
  readonly keep: number;
  readonly minFreeDisk: string | undefined;
}

export interface BackupIo {
  readonly platform?: string;
  failure?(
    kind: "space" | "dump" | "invalid" | "save",
    details?: { readonly neededBytes: number; readonly freeBytes: number },
  ): void;
  spawn(argv: readonly string[], env: Readonly<Record<string, string>>): Promise<number>;
  chmod(target: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(target: string): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  age(file: string): Promise<number | null>;
  complete(file: string): Promise<boolean>;
  size(file: string): Promise<number>;
  freeBytes(dir: string): Promise<number>;
  sync(file: string): Promise<void>;
  syncDir(dir: string): Promise<void>;
}

export function backupPlan(
  env: Readonly<Record<string, string | undefined>>,
  now: Date,
): BackupPlan | { readonly error: string };
export function applyBackup(plan: BackupPlan, io: BackupIo): Promise<boolean>;
