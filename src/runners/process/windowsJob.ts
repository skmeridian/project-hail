import path from "node:path";

import { quoteArgument } from "./command.js";
import { RUN_MARKER_ENV, isRunMarker } from "./marker.js";

/**
 * How the launcher's stderr notice starts when it could not put itself in a
 * job object. The full line ends with the run's nonce (see
 * {@link jobUnavailableLine}); the prefix alone means nothing.
 */
export const JOB_UNAVAILABLE_PREFIX = "hail-job: unavailable";

/** The launcher's exit code when it refused to start the command without a job object. */
export const JOB_REFUSED_EXIT_CODE = 125;

/**
 * The exact stderr line by which one launcher reports that it has no job
 * object. The nonce is random per run and is removed from the environment
 * before the command starts, so the command cannot print this line itself:
 * what a child writes can never be mistaken for the launcher's notice.
 */
export function jobUnavailableLine(nonce: string): string {
  return `${JOB_UNAVAILABLE_PREFIX} ${nonce}`;
}

/** What to do when the job object cannot be created. */
export type JobMode = "required" | "best-effort";

const FILE_ENV = "HAIL_JOB_FILE";
const ARGS_ENV = "HAIL_JOB_ARGS";
const DROP_ENV = "HAIL_JOB_DROP";
const NONCE_ENV = "HAIL_JOB_NONCE";
const MODE_ENV = "HAIL_JOB_MODE";

/**
 * The launcher script. It declares four kernel32 functions through
 * reflection (no compiler runs, no temporary file is written, and no cmdlet
 * is used, so PowerShell loads no module and starts in a fraction of a
 * second), creates a job object that kills every member when its last handle
 * closes, and puts itself in it. Then it removes its own helper variables
 * from the environment, starts the real command with the inherited standard
 * handles (so input and output pass through untouched) and exits with the
 * command's exit code. When the launcher ends, for whatever reason, the job's
 * last handle closes and Windows kills everything still in the job.
 *
 * 9 is JobObjectExtendedLimitInformation; 0x2000 is KILL_ON_JOB_CLOSE, at
 * offset 16 of the structure, whose size differs between 32 and 64 bit.
 */
export const JOB_LAUNCHER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$file = $env:${FILE_ENV}
$line = $env:${ARGS_ENV}
$nonce = $env:${NONCE_ENV}
$required = $env:${MODE_ENV} -ne 'best-effort'
$entered = $false
try {
  $name = [System.Reflection.AssemblyName]::new('HailJob')
  $access = [System.Reflection.Emit.AssemblyBuilderAccess]::Run
  $assembly = [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($name, $access)
  $builder = $assembly.DefineDynamicModule('HailJob').DefineType('HailJob', 'Public,Class')
  $ptr = [IntPtr]
  $signatures = @{
    CreateJobObjectW = @($ptr, @($ptr, $ptr))
    SetInformationJobObject = @([bool], @($ptr, [int], $ptr, [uint32]))
    AssignProcessToJobObject = @([bool], @($ptr, $ptr))
    GetCurrentProcess = @($ptr, @())
  }
  foreach ($entry in $signatures.GetEnumerator()) {
    $method = $builder.DefinePInvokeMethod(
      $entry.Key, 'kernel32.dll',
      [System.Reflection.MethodAttributes]'Public,Static,PinvokeImpl',
      [System.Reflection.CallingConventions]::Standard,
      $entry.Value[0], [Type[]]$entry.Value[1],
      [System.Runtime.InteropServices.CallingConvention]::Winapi,
      [System.Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
  }
  $kernel = $builder.CreateType()
  $job = $kernel::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
  if ($job -ne [IntPtr]::Zero) {
    $size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
    $info = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
    for ($i = 0; $i -lt $size; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($info, $i, 0) }
    [System.Runtime.InteropServices.Marshal]::WriteInt32($info, 16, 0x2000)
    $entered = $kernel::SetInformationJobObject($job, 9, $info, [uint32]$size) -and
      $kernel::AssignProcessToJobObject($job, $kernel::GetCurrentProcess())
  }
} catch { }
if (-not $entered) {
  [Console]::Error.WriteLine('${JOB_UNAVAILABLE_PREFIX} ' + $nonce)
  if ($required) { exit ${JOB_REFUSED_EXIT_CODE} }
}
foreach ($name in ($env:${DROP_ENV} -split ';')) {
  if ($name) { [Environment]::SetEnvironmentVariable($name, $null) }
}
$start = [System.Diagnostics.ProcessStartInfo]::new($file, $line)
$start.UseShellExecute = $false
try {
  $child = [System.Diagnostics.Process]::Start($start)
} catch {
  [Console]::Error.WriteLine('hail-job: cannot start the command: ' + $_.Exception.Message)
  exit 127
}
$child.WaitForExit()
exit $child.ExitCode
`;

/** The comment line that tags a launcher with its run marker, padded so its encoding stands alone. */
function markerLine(marker: string): string {
  const text = `#hail-run:${marker}`;
  // Base64 works on groups of three bytes; a line of 3n characters (6n bytes) encodes without
  // borrowing from what follows, so the same marker always yields the same text on a command line.
  return `${text.padEnd(Math.ceil((text.length + 1) / 3) * 3 - 1)}\n`;
}

/**
 * The text a launcher's command line contains when it was started for this
 * run marker. Another process's environment cannot be read on Windows without
 * native code; its command line can, so the marker is put there.
 */
export function launcherMarkerToken(marker: string): string {
  return Buffer.from(markerLine(marker), "utf16le").toString("base64");
}

/** A command as it is about to be started. */
export interface StartPlan {
  readonly file: string;
  readonly args: readonly string[];
  /** True when `args` are already quoted and must reach the operating system untouched. */
  readonly verbatim: boolean;
  readonly env: Readonly<Record<string, string>>;
}

const ADDED_BY_THE_RUNTIME = [
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "PATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
];

function hasName(env: Readonly<Record<string, string>>, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(env).some((key) => key.toLowerCase() === wanted);
}

/**
 * Wraps a command so that it runs inside a Windows job object with
 * kill-on-close, using only what ships with Windows (PowerShell and the .NET
 * runtime it runs on); there is no native dependency.
 *
 * What this guarantees: every process the command starts, however deep and
 * however detached, is a member of the job from its first instruction, and
 * Windows kills all of them when the launcher ends, whether the command
 * exited by itself or the tree was killed.
 *
 * When the launcher cannot create the job (a locked-down host that restricts
 * what PowerShell may call), it says so on stderr with
 * {@link jobUnavailableLine} and, in `required` mode, exits with
 * {@link JOB_REFUSED_EXIT_CODE} WITHOUT starting the command: nothing runs
 * that could not be cleaned up. Only `best-effort` mode runs the command
 * anyway.
 *
 * The launcher needs a few variables to start at all (`SystemRoot`, a
 * temporary directory). When the child's environment lacks them they are
 * lent from the host and removed again before the command starts, together
 * with the launcher's own variables, so the command still sees exactly the
 * environment it was given.
 */
export function wrapInWindowsJob(
  plan: StartPlan,
  hostEnv: Readonly<Record<string, string | undefined>>,
  job: { readonly nonce: string; readonly mode: JobMode; readonly script?: string },
): StartPlan {
  const line = plan.verbatim ? plan.args.join(" ") : plan.args.map(quoteArgument).join(" ");
  const env: Record<string, string> = { ...plan.env };
  const drop = [FILE_ENV, ARGS_ENV, DROP_ENV, NONCE_ENV, MODE_ENV];
  for (const name of ["SystemRoot", "TEMP", "TMP"]) {
    const lent = hostEnv[name] ?? hostEnv[name.toUpperCase()];
    if (hasName(env, name) || lent === undefined) continue;
    env[name] = lent;
    drop.push(name);
  }
  // Node's process layer adds these from the host on Windows when a child's environment lacks
  // them. The command asked for exactly its own environment, so they are removed again.
  for (const name of ADDED_BY_THE_RUNTIME) {
    if (!hasName(env, name) && !drop.includes(name)) drop.push(name);
  }
  // PowerShell rewrites this variable for itself; the command must not inherit that.
  if (!hasName(env, "PSModulePath")) drop.push("PSModulePath");
  env[FILE_ENV] = plan.file;
  env[ARGS_ENV] = line;
  env[DROP_ENV] = drop.join(";");
  env[NONCE_ENV] = job.nonce;
  env[MODE_ENV] = job.mode;

  const marker = plan.env[RUN_MARKER_ENV];
  const tag = marker !== undefined && isRunMarker(marker) ? markerLine(marker) : "";
  // A full path always: the bare name would first be looked for in the child's working directory.
  const systemRoot = hostEnv["SystemRoot"] ?? hostEnv["SYSTEMROOT"] ?? "C:\\Windows";
  const shell = path.win32.join(
    ...[systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
  );
  return {
    file: shell,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      Buffer.from(tag + (job.script ?? JOB_LAUNCHER_SCRIPT), "utf16le").toString("base64"),
    ],
    verbatim: false,
    env,
  };
}
