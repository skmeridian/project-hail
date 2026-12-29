export function parseKeep(raw: unknown): number | null;
export function backupTimeout(raw: string | undefined): number;
export function completeDumpTail(bytes: Uint8Array): boolean;
export function stampName(date: Date): string;
export function chooseDrops(names: readonly string[], keep: number): string[];
export function libpqEnv(url: string): Record<string, string> | { readonly error: string } | null;

export interface BackupPlan {
  readonly argv: readonly string[];
  readonly childEnv: Readonly<Record<string, string>>;
  readonly partial: string;
  readonly finalPath: string;
  readonly dir: string;
  readonly keep: number;
}

export interface BackupIo {
  readonly platform?: string;
  spawn(argv: readonly string[], env: Readonly<Record<string, string>>): Promise<number>;
  chmod(target: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(target: string): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  age(file: string): Promise<number | null>;
  complete(file: string): Promise<boolean>;
}

export function backupPlan(
  env: Readonly<Record<string, string | undefined>>,
  now: Date,
): BackupPlan | { readonly error: string };
export function applyBackup(plan: BackupPlan, io: BackupIo): Promise<boolean>;
