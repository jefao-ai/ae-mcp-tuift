// Starting After Effects on demand, hidden (Windows).
//
// When a call finds no live agent AND no AfterFX.exe running at all, the push
// path can only boot a throwaway instance and kill it (the phantom guard in
// FileIpcTransport). Instead the transport can start a real After Effects,
// wait for its resident agent to register, hide its window, and send the call
// over the pull path — the agent never needs the window to be visible.
//
// The ORDER is what makes it work, verified on AE 26 / Windows 11
// (2026-11-26):
//   - starting AfterFX.exe minimized (`-WindowStyle Minimized`) boots and
//     registers, then crashes ~2.5 min later in RuntimeInstaller.DLL
//     (0xc0000005) — twice;
//   - hiding the window as soon as it appears, before the agent registers,
//     keeps AE alive but the agent NEVER registers;
//   - starting it normally, waiting for a FRESH heartbeat (~14 s), and only
//     then ShowWindow(hwnd, SW_HIDE) works: the agent keeps ticking and calls
//     are served.
// So: plain launch (no -m, no -r, no hidden/minimized STARTUPINFO), wait for
// the agent, then hide. The window is found by enumerating top-level windows
// of the process — Process.MainWindowHandle reads 0 once the window is hidden.

import { spawn as nodeSpawn, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";

import { type InstanceInfo, listInstances } from "./instances.js";

export const DEFAULT_AUTOSTART_TIMEOUT_MS = 120_000;
/** Slack between our launch timestamp and the agent's own startedAt (two clocks, one machine). */
const STARTED_AT_SLACK_MS = 2_000;
const POLL_MS = 500;
/** After the agent registers the main window normally exists already; give it a few tries. */
const HIDE_ATTEMPTS = 10;
const HIDE_RETRY_MS = 500;

export interface AutostartSettings {
  /** Start After Effects when nothing is running (AE_MCP_AUTOSTART, default on, Windows only). */
  enabled: boolean;
  /** Hide its window once the agent registers (AE_MCP_HIDDEN, default on). */
  hidden: boolean;
  /** How long to wait for the agent (AE_MCP_AUTOSTART_TIMEOUT_MS). */
  timeoutMs: number;
}

function isOff(value: string | undefined): boolean {
  return value !== undefined && /^(0|false|no|off)$/i.test(value.trim());
}

export function autostartSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AutostartSettings {
  const timeout = Number(env.AE_MCP_AUTOSTART_TIMEOUT_MS);
  return {
    enabled: platform === "win32" && !isOff(env.AE_MCP_AUTOSTART),
    hidden: hiddenFromEnv(env, platform),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_AUTOSTART_TIMEOUT_MS,
  };
}

/** AE_MCP_HIDDEN: hiding is Windows-only and on unless explicitly turned off. */
export function hiddenFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && !isOff(env.AE_MCP_HIDDEN);
}

/**
 * The instance that registered because of OUR launch: live, and started no
 * earlier than the launch. An agent predating `startedAt` falls back to "an
 * id that was not live before we launched".
 */
export function findNewInstance(
  instances: InstanceInfo[],
  launchedAt: number,
  liveBefore: ReadonlySet<string>,
): InstanceInfo | null {
  for (const i of instances) {
    if (!i.alive) continue;
    const startedAt = i.heartbeat?.startedAt;
    if (typeof startedAt === "number") {
      if (startedAt >= launchedAt - STARTED_AT_SLACK_MS) return i;
    } else if (!liveBefore.has(i.id)) {
      return i;
    }
  }
  return null;
}

/** PIDs of `imageName` in `tasklist /FO CSV /NH` output. */
export function parseTasklistCsv(raw: string, imageName: string): number[] {
  const wanted = imageName.toLowerCase();
  const pids: number[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (m && m[1].toLowerCase() === wanted) pids.push(Number(m[2]));
  }
  return pids;
}

/**
 * Hide every visible top-level window of the given processes whose title
 * names After Effects. PIDs arrive through AE_MCP_HIDE_PIDS, never spliced
 * into the script. Prints a JSON array of the hidden handles.
 */
export const HIDE_WINDOWS_SCRIPT = String.raw`
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class AeMcpHide {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static string Title(IntPtr h) { var s = new StringBuilder(1024); GetWindowText(h, s, 1024); return s.ToString(); }
  public static List<IntPtr> Tops() { var l = new List<IntPtr>(); EnumWindows((h, p) => { l.Add(h); return true; }, IntPtr.Zero); return l; }
}
"@
$pids = @{}
foreach ($p in ([string]$env:AE_MCP_HIDE_PIDS).Split(",")) { if ($p.Trim().Length -gt 0) { $pids[[int]$p] = $true } }
$hidden = @()
foreach ($h in [AeMcpHide]::Tops()) {
  $p = [uint32]0; [void][AeMcpHide]::GetWindowThreadProcessId($h, [ref]$p)
  if (-not $pids.ContainsKey([int]$p)) { continue }
  if (-not [AeMcpHide]::IsWindowVisible($h)) { continue }
  if (-not ([AeMcpHide]::Title($h) -like "*After Effects*")) { continue }
  [void][AeMcpHide]::ShowWindow($h, 0)
  $hidden += [string][int64]$h
}
ConvertTo-Json -Compress -InputObject @($hidden)
`;

export function parseHiddenHandles(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw.trim() || "[]") as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export interface AutostartDeps {
  /** Start the AE process; returns its pid (undefined if unknown) and reports a spawn error. */
  launch(exe: string): { pid: number | undefined; error: () => Error | null };
  /** PIDs of running processes with this image name. */
  listProcesses(imageName: string): Promise<number[]>;
  /** Run a PowerShell script with extra environment; resolves stdout. */
  runPowerShell(script: string, env: Record<string, string>): Promise<string>;
  listInstances(): Promise<InstanceInfo[]>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

function runPowerShellDefault(script: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { env: { ...process.env, ...env }, timeout: 15_000, windowsHide: true, encoding: "utf8" },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

function listProcessesDefault(imageName: string): Promise<number[]> {
  return new Promise((resolve) => {
    execFile(
      "tasklist.exe",
      ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"],
      { timeout: 10_000, windowsHide: true, encoding: "utf8" },
      (err, stdout) => resolve(err ? [] : parseTasklistCsv(stdout, imageName)),
    );
  });
}

export const defaultAutostartDeps: AutostartDeps = {
  launch(exe) {
    let error: Error | null = null;
    // windowsHide must stay FALSE: it starts the process with SW_HIDE, which
    // is the "hidden before the agent registers" case — the agent never comes up.
    const child = nodeSpawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", (err) => {
      error = err;
    });
    child.unref();
    return { pid: child.pid, error: () => error };
  },
  listProcesses: listProcessesDefault,
  runPowerShell: runPowerShellDefault,
  listInstances: () => listInstances(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** Is any process with this executable's image name running? Unknown (tasklist failed) reads as no. */
export async function isAeRunning(
  exe: string,
  deps: Pick<AutostartDeps, "listProcesses"> = defaultAutostartDeps,
): Promise<boolean> {
  return (await deps.listProcesses(path.basename(exe))).length > 0;
}

/**
 * Hide the After Effects windows of these processes, retrying while none is
 * found yet. Returns the hidden window handles (empty if nothing was found).
 */
export async function hideAeWindows(
  pids: number[],
  deps: Pick<AutostartDeps, "runPowerShell" | "sleep"> = defaultAutostartDeps,
  attempts: number = HIDE_ATTEMPTS,
): Promise<string[]> {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (list.length === 0) return [];
  for (let i = 0; i < attempts; i++) {
    let handles: string[] = [];
    try {
      handles = parseHiddenHandles(
        await deps.runPowerShell(HIDE_WINDOWS_SCRIPT, { AE_MCP_HIDE_PIDS: list.join(",") }),
      );
    } catch {
      /* PowerShell failed this round — try again */
    }
    if (handles.length > 0) return handles;
    if (i < attempts - 1) await deps.sleep(HIDE_RETRY_MS);
  }
  return [];
}

export type AutostartOutcome =
  | {
      ok: true;
      instance: InstanceInfo;
      pid: number | null;
      /** Window handles hidden; empty when hiding was off or found nothing. */
      hiddenWindows: string[];
      hidden: boolean;
      startupMs: number;
      /** True when another server process was already starting AE and we only waited. */
      joined: boolean;
    }
  | { ok: false; message: string; hint: string; pid: number | null };

/**
 * Cross-process guard: two MCP servers hitting "nothing running" at once must
 * start ONE After Effects. `wx` makes exactly one the launcher; the others
 * wait for whatever registers. A lock older than the start timeout is stale.
 */
async function acquireLock(lockPath: string, staleMs: number, now: number): Promise<boolean> {
  try {
    const handle = await fs.open(lockPath, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: now }), "utf8");
    await handle.close();
    return true;
  } catch {
    try {
      const stat = await fs.stat(lockPath);
      if (now - stat.mtimeMs > staleMs) {
        await fs.unlink(lockPath).catch(() => {});
        return acquireLock(lockPath, Number.POSITIVE_INFINITY, now);
      }
    } catch {
      /* vanished between open and stat — treat as held this round */
    }
    return false;
  }
}

const noSpawnError = (): Error | null => null;

/**
 * Start After Effects, wait for its agent, hide it. Caller has already
 * checked that no AE is running and the agent is installed.
 */
export async function autostartAfterEffects(
  exe: string,
  settings: AutostartSettings,
  lockPath: string,
  deps: AutostartDeps = defaultAutostartDeps,
): Promise<AutostartOutcome> {
  const launchedAt = deps.now();
  const liveBefore = new Set((await deps.listInstances()).filter((i) => i.alive).map((i) => i.id));
  const owner = await acquireLock(lockPath, settings.timeoutMs + 30_000, launchedAt);
  let pid: number | null = null;
  let spawnError: () => Error | null = noSpawnError;
  try {
    if (owner) {
      const launched = deps.launch(exe);
      pid = launched.pid ?? null;
      spawnError = launched.error;
    }
    const deadline = launchedAt + settings.timeoutMs;
    let registered: InstanceInfo | null = null;
    while (deps.now() < deadline) {
      const err = spawnError();
      if (err) {
        return {
          ok: false,
          message: `could not start After Effects (${exe}): ${err.message}`,
          hint: "Check that AE_MCP_EXE points at a real AfterFX.exe.",
          pid,
        };
      }
      const instances = await deps.listInstances();
      // A joiner did not launch, so any live instance is the one being started.
      registered = owner
        ? findNewInstance(instances, launchedAt, liveBefore)
        : (instances.find((i) => i.alive) ?? null);
      if (registered) break;
      await deps.sleep(POLL_MS);
    }
    if (!registered) {
      return {
        ok: false,
        message:
          `started After Effects automatically but its agent did not register within ${settings.timeoutMs} ms` +
          (pid !== null ? ` (pid ${pid})` : ""),
        hint:
          "The window was left visible. Did After Effects stop at a dialog while starting (the 'We detected a crash' " +
          "Safe Mode prompt after a crash, a sign-in or update screen)? Answer it there, then retry. Is the agent " +
          "installed for THIS version (`ae-mcp-tuift agent-status`)? Raise AE_MCP_AUTOSTART_TIMEOUT_MS on a slow " +
          "machine, or set AE_MCP_AUTOSTART=0 to turn automatic start off.",
        pid,
      };
    }

    let hiddenWindows: string[] = [];
    if (settings.hidden && owner) {
      // Every AfterFX.exe now running is ours (none was before the launch).
      const pids = await deps.listProcesses(path.basename(exe));
      if (pid !== null) pids.push(pid);
      hiddenWindows = await hideAeWindows(pids, deps);
    }
    return {
      ok: true,
      instance: registered,
      pid,
      hiddenWindows,
      hidden: hiddenWindows.length > 0,
      startupMs: deps.now() - launchedAt,
      joined: !owner,
    };
  } finally {
    if (owner) await fs.unlink(lockPath).catch(() => {});
  }
}
