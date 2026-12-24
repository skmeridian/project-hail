import path from "node:path";

import { quoteArgument } from "./command.js";

/** The line the launcher prints on stderr when it could not put itself in a job object. */
export const JOB_UNAVAILABLE_LINE = "hail-job: unavailable";

const FILE_ENV = "HAIL_JOB_FILE";
const ARGS_ENV = "HAIL_JOB_ARGS";
const DROP_ENV = "HAIL_JOB_DROP";

/**
 * C# compiled by the launcher. It creates a job object that kills every
 * member when its last handle closes, and puts the launcher itself in it.
 * 9 is JobObjectExtendedLimitInformation; 0x2000 is KILL_ON_JOB_CLOSE, at
 * offset 16 of the structure, whose size differs between 32 and 64 bit.
 */
const JOB_SOURCE = `
using System;
using System.Runtime.InteropServices;
public static class HailJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll")]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  public static bool Enter() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return false;
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr info = Marshal.AllocHGlobal(size);
    for (int i = 0; i < size; i++) Marshal.WriteByte(info, i, 0);
    Marshal.WriteInt32(info, 16, 0x2000);
    return SetInformationJobObject(job, 9, info, (uint)size)
      && AssignProcessToJobObject(job, GetCurrentProcess());
  }
}
`;

/**
 * The launcher script. It enters the job, removes its own helper variables
 * from the environment, starts the real command with the inherited standard
 * handles (so input and output pass through untouched) and exits with the
 * command's exit code. When the launcher ends, for whatever reason, the job's
 * last handle closes and Windows kills everything still in the job.
 */
export const JOB_LAUNCHER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$file = $env:${FILE_ENV}
$line = $env:${ARGS_ENV}
$entered = $false
try {
  Add-Type -TypeDefinition @'
${JOB_SOURCE}
'@
  $entered = [HailJob]::Enter()
} catch { }
if (-not $entered) { [Console]::Error.WriteLine('${JOB_UNAVAILABLE_LINE}') }
foreach ($name in ($env:${DROP_ENV} -split ';')) {
  if ($name) { [Environment]::SetEnvironmentVariable($name, $null) }
}
$start = New-Object System.Diagnostics.ProcessStartInfo($file, $line)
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

/** A command as it is about to be started. */
export interface StartPlan {
  readonly file: string;
  readonly args: readonly string[];
  /** True when `args` are already quoted and must reach the operating system untouched. */
  readonly verbatim: boolean;
  readonly env: Readonly<Record<string, string>>;
}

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
 * exited by itself or the tree was killed. What it
 * does not: when the launcher cannot create the job (a locked-down host
 * that forbids compiling the helper), it says so on stderr with
 * {@link JOB_UNAVAILABLE_LINE} and runs the command without one.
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
): StartPlan {
  const line = plan.verbatim ? plan.args.join(" ") : plan.args.map(quoteArgument).join(" ");
  const env: Record<string, string> = { ...plan.env };
  const drop = [FILE_ENV, ARGS_ENV, DROP_ENV];
  for (const name of ["SystemRoot", "TEMP", "TMP"]) {
    const lent = hostEnv[name] ?? hostEnv[name.toUpperCase()];
    if (hasName(env, name) || lent === undefined) continue;
    env[name] = lent;
    drop.push(name);
  }
  // PowerShell rewrites this variable for itself; the command must not inherit that.
  if (!hasName(env, "PSModulePath")) drop.push("PSModulePath");
  env[FILE_ENV] = plan.file;
  env[ARGS_ENV] = line;
  env[DROP_ENV] = drop.join(";");

  const systemRoot = hostEnv["SystemRoot"] ?? hostEnv["SYSTEMROOT"];
  const shell =
    systemRoot === undefined
      ? "powershell.exe"
      : path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return {
    file: shell,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(JOB_LAUNCHER_SCRIPT, "utf16le").toString("base64"),
    ],
    verbatim: false,
    env,
  };
}
