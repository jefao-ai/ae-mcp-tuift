// Autostart logic (transport/autostart.ts) with every process, window and
// mailbox touch faked: nothing here starts, hides or talks to After Effects.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type AutostartDeps,
  DEFAULT_AUTOSTART_TIMEOUT_MS,
  HIDE_WINDOWS_SCRIPT,
  autostartAfterEffects,
  autostartSettingsFromEnv,
  findNewInstance,
  hideAeWindows,
  hiddenFromEnv,
  parseHiddenHandles,
  parseTasklistCsv,
} from "../src/transport/autostart.js";
import { FileIpcTransport } from "../src/transport/FileIpcTransport.js";
import type { InstanceInfo } from "../src/transport/instances.js";

const EXE = "C:/Program Files/Adobe/Adobe After Effects 2026/Support Files/AfterFX.exe";

function inst(id: string, alive: boolean, startedAt?: number): InstanceInfo {
  return {
    id,
    dir: `/x/${id}`,
    alive,
    ageMs: alive ? 100 : 60_000,
    heartbeat: { id, project: null, projectName: null, ts: Date.now(), startedAt },
  };
}

/** A fake clock + deps. `instancesAt(t)` says what the mailbox holds at fake time t. */
function fakeDeps(opts: {
  instancesAt: (t: number) => InstanceInfo[];
  pids?: number[];
  hideReplies?: string[];
  spawnError?: Error;
}) {
  let t = 1_000_000;
  const calls = { launch: 0, hide: [] as Record<string, string>[] };
  const hideReplies = [...(opts.hideReplies ?? ['["111"]'])];
  const deps: AutostartDeps = {
    launch: () => {
      calls.launch++;
      return { pid: 4242, error: () => opts.spawnError ?? null };
    },
    listProcesses: async () => [...(opts.pids ?? [4242])],
    runPowerShell: async (script, env) => {
      expect(script).toBe(HIDE_WINDOWS_SCRIPT);
      calls.hide.push(env);
      return hideReplies.length > 1 ? (hideReplies.shift() as string) : (hideReplies[0] ?? "[]");
    },
    listInstances: async () => opts.instancesAt(t),
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  };
  return { deps, calls, start: t };
}

describe("autostart settings", () => {
  it("defaults to on and hidden on Windows, off elsewhere", () => {
    expect(autostartSettingsFromEnv({}, "win32")).toEqual({
      enabled: true,
      hidden: true,
      timeoutMs: DEFAULT_AUTOSTART_TIMEOUT_MS,
    });
    expect(autostartSettingsFromEnv({}, "darwin").enabled).toBe(false);
    expect(hiddenFromEnv({}, "darwin")).toBe(false);
  });

  it("honours AE_MCP_AUTOSTART=0, AE_MCP_HIDDEN=0 and the timeout", () => {
    const s = autostartSettingsFromEnv(
      { AE_MCP_AUTOSTART: "0", AE_MCP_HIDDEN: "false", AE_MCP_AUTOSTART_TIMEOUT_MS: "5000" },
      "win32",
    );
    expect(s).toEqual({ enabled: false, hidden: false, timeoutMs: 5000 });
    expect(autostartSettingsFromEnv({ AE_MCP_AUTOSTART: "1" }, "win32").enabled).toBe(true);
    expect(autostartSettingsFromEnv({ AE_MCP_AUTOSTART_TIMEOUT_MS: "x" }, "win32").timeoutMs).toBe(
      DEFAULT_AUTOSTART_TIMEOUT_MS,
    );
  });
});

describe("pure helpers", () => {
  it("parses tasklist CSV, ignoring other images and the no-match notice", () => {
    const raw = [
      '"AfterFX.exe","1234","Console","1","1.234.567 K"',
      '"aerendercore.exe","99","Console","1","10 K"',
      '"afterfx.exe","5678","Console","1","1 K"',
    ].join("\r\n");
    expect(parseTasklistCsv(raw, "AfterFX.exe")).toEqual([1234, 5678]);
    expect(
      parseTasklistCsv(
        "INFO: No tasks are running which match the specified criteria.",
        "AfterFX.exe",
      ),
    ).toEqual([]);
  });

  it("reads hidden handles defensively", () => {
    expect(parseHiddenHandles('["1","2"]')).toEqual(["1", "2"]);
    expect(parseHiddenHandles("")).toEqual([]);
    expect(parseHiddenHandles("garbage")).toEqual([]);
  });

  it("picks only an instance started by this launch", () => {
    const launchedAt = 10_000;
    const old = inst("ae-old", true, 1_000);
    const dead = inst("ae-dead", false, 20_000);
    const fresh = inst("ae-new", true, 12_000);
    expect(findNewInstance([old, dead], launchedAt, new Set(["ae-old"]))).toBeNull();
    expect(findNewInstance([old, fresh], launchedAt, new Set(["ae-old"]))?.id).toBe("ae-new");
    // Agent without startedAt: new = not live before the launch.
    const legacy = inst("ae-legacy", true);
    expect(findNewInstance([legacy], launchedAt, new Set(["ae-legacy"]))).toBeNull();
    expect(findNewInstance([legacy], launchedAt, new Set())?.id).toBe("ae-legacy");
  });
});

describe("hideAeWindows", () => {
  it("passes pids through the environment and retries until a window is found", async () => {
    const { deps, calls } = fakeDeps({
      instancesAt: () => [],
      hideReplies: ["[]", "[]", '["77"]'],
    });
    expect(await hideAeWindows([4242, 4242, 0], deps)).toEqual(["77"]);
    expect(calls.hide).toHaveLength(3);
    expect(calls.hide[0]).toEqual({ AE_MCP_HIDE_PIDS: "4242" });
  });

  it("gives up after its attempts and never runs without a pid", async () => {
    const { deps, calls } = fakeDeps({ instancesAt: () => [], hideReplies: ["[]"] });
    expect(await hideAeWindows([4242], deps, 3)).toEqual([]);
    expect(calls.hide).toHaveLength(3);
    expect(await hideAeWindows([], deps)).toEqual([]);
    expect(calls.hide).toHaveLength(3);
  });
});

describe("autostartAfterEffects", () => {
  let dir: string;
  let lock: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ae-autostart-"));
    lock = path.join(dir, "autostart.lock");
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const settings = { enabled: true, hidden: true, timeoutMs: 120_000 };

  it("launches, waits for the NEW agent, then hides — and releases the lock", async () => {
    let start = 0;
    const { deps, calls } = fakeDeps({
      instancesAt: (t) =>
        t - start >= 14_000
          ? [inst("ae-stale", true, 0), inst("ae-j67", true, start + 3_000)]
          : [inst("ae-stale", true, 0)],
      pids: [4242, 4243],
    });
    start = deps.now();
    const out = await autostartAfterEffects(EXE, settings, lock, deps);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.instance.id).toBe("ae-j67");
    expect(out.hidden).toBe(true);
    expect(out.joined).toBe(false);
    expect(out.startupMs).toBeGreaterThanOrEqual(14_000);
    expect(calls.launch).toBe(1);
    // Hide happens once, after registration, for every AfterFX.exe pid.
    expect(calls.hide).toEqual([{ AE_MCP_HIDE_PIDS: "4242,4243" }]);
    await expect(fs.access(lock)).rejects.toThrow();
  });

  it("does not hide when hidden is off", async () => {
    let start = 0;
    const { deps, calls } = fakeDeps({ instancesAt: () => [inst("ae-1", true, start + 1)] });
    start = deps.now();
    const out = await autostartAfterEffects(EXE, { ...settings, hidden: false }, lock, deps);
    expect(out.ok && out.hidden).toBe(false);
    expect(calls.hide).toHaveLength(0);
  });

  it("times out with the window left visible and a dialog hint", async () => {
    const { deps, calls } = fakeDeps({ instancesAt: () => [] });
    const out = await autostartAfterEffects(EXE, { ...settings, timeoutMs: 5_000 }, lock, deps);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.message).toContain("did not register within 5000 ms");
    expect(out.hint).toContain("Safe Mode");
    expect(calls.hide).toHaveLength(0);
    await expect(fs.access(lock)).rejects.toThrow();
  });

  it("reports a spawn error at once", async () => {
    const { deps } = fakeDeps({ instancesAt: () => [], spawnError: new Error("ENOENT") });
    const out = await autostartAfterEffects(EXE, settings, lock, deps);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toContain("ENOENT");
  });

  it("joins (no second launch, no hide) while another process holds the lock", async () => {
    await fs.writeFile(lock, "{}", "utf8");
    const { deps, calls } = fakeDeps({ instancesAt: () => [inst("ae-other", true, 1)] });
    const out = await autostartAfterEffects(EXE, settings, lock, deps);
    expect(out.ok && out.joined).toBe(true);
    expect(calls.launch).toBe(0);
    expect(calls.hide).toHaveLength(0);
    // Not ours to remove.
    await expect(fs.access(lock)).resolves.toBeUndefined();
  });
});

describe("transport wiring", () => {
  it("never autostarts in forced-push mode or with an injected spawn", async () => {
    let launched = 0;
    const deps: AutostartDeps = {
      launch: () => {
        launched++;
        return { pid: 1, error: () => null };
      },
      listProcesses: async () => [],
      runPowerShell: async () => "[]",
      listInstances: async () => [],
      sleep: async () => {},
      now: () => Date.now(),
    };
    const forced = new FileIpcTransport({
      instance: null,
      autostart: { enabled: true, hidden: true, timeoutMs: 1 },
      autostartDeps: deps,
      scanDialogs: async () => [],
      spawn: () => ({ on: () => undefined, kill: () => undefined }),
    });
    const res = await forced.execute({ code: "return 1;", label: "no_autostart", timeoutMs: 300 });
    expect(res.ok).toBe(false);
    expect(launched).toBe(0);
  });
});
