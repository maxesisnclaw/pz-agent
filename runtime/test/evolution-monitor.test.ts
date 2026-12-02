import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_COOLDOWN_GENS,
  EARLY_DEATH_MS,
  evaluateEvolutionHealth,
  evolutionMonitorStatus,
  HEALTHY_MEDIAN_MS,
  REGRESSION_WINDOW,
} from "../src/evolution-monitor";
import { EvolutionLedger, MAX_RUN_HISTORY, type EvolutionMonitorState, type GenerationRunRecord } from "../src/generations";
import { MaintainerPing, type PingConfig } from "../src/maintainer-ping";
import type { EvolutionRecord, VersionRecord } from "../src/reflex-script/store";

const MIN = 60_000;
const START = Date.parse("2026-12-01T18:00:00.000Z");

interface RunStats {
  days?: number;
  kills?: number;
  stored?: number;
  cleared?: number;
  version?: number;
}

/** A run factory on one clock: each life starts where the previous one ended, so the timestamps are a real timeline. */
function timeline(start = START) {
  let cursor = start;
  return (generation: number, aliveMs: number, stats: RunStats = {}): GenerationRunRecord => {
    cursor += aliveMs;
    return {
      generation,
      endedAt: new Date(cursor).toISOString(),
      aliveMs,
      gameDays: stats.days ?? Math.max(1, Math.round(aliveMs / (20 * MIN))),
      zombieKills: stats.kills ?? Math.max(0, Math.round(aliveMs / MIN)),
      clearedHouses: stats.cleared ?? 0,
      storedItems: stats.stored ?? 0,
      reflexVersion: stats.version ?? 0,
      earlyDeath: aliveMs < EARLY_DEATH_MS,
    };
  };
}

const monitorEmpty: EvolutionMonitorState = { lastAlertGen: null, lastAlertAt: null, lastAlertKind: null, lastAlertSummary: null };

function inspect(runs: GenerationRunRecord[], extra: Partial<{ versions: VersionRecord[]; evolutions: EvolutionRecord[]; monitor: EvolutionMonitorState }> = {}) {
  return evaluateEvolutionHealth({ runs, versions: extra.versions ?? [], evolutions: extra.evolutions ?? [], monitor: extra.monitor ?? monitorEmpty });
}

const version = (over: Partial<VersionRecord> & { version: number }): VersionRecord => ({
  createdAt: "2026-12-02T06:25:00.000Z",
  source: "evolved",
  summary: "改了一条反应",
  parent: 0,
  generation: 10,
  status: "reverted",
  activatedAt: null,
  earlyDeaths: 0,
  gate: null,
  revertedAt: "2026-12-02T06:40:00.000Z",
  revertReason: "连续 2 代在上线后 10 分钟内阵亡",
  ...over,
});

const evolution = (at: string, over: Partial<EvolutionRecord> = {}): EvolutionRecord => ({
  at,
  generation: 10,
  outcome: "noop",
  version: null,
  summary: "无需修改",
  attempts: 1,
  reason: null,
  gate: null,
  ms: 1_000,
  ...over,
});

describe("evolution monitor: healthy data stays quiet", () => {
  test("twelve generations of steady improvement never ring", () => {
    const run = timeline();
    const alive = [5, 8, 12, 18, 25, 35, 45, 50, 55, 60, 65, 70];
    const runs = alive.map((minutes, index) => run(index + 1, minutes * MIN, { days: 1 + Math.floor(index / 3), kills: index * 2, stored: index * 4, cleared: index }));
    expect(inspect(runs)).toBeNull();
  });

  test("twelve long-lived generations above the healthy line do not look stagnant, even with evolutions", () => {
    const run = timeline();
    const runs = [...Array(12)].map((_, index) => run(index + 1, (50 + (index % 4) * 5) * MIN, { days: 4, kills: 8, stored: 20, cleared: 2 }));
    const evolutions = [5, 8, 11].map((generation) => evolution(runs[generation]!.endedAt, { outcome: "discarded" }));
    expect(inspect(runs, { evolutions })).toBeNull();
    expect(HEALTHY_MEDIAN_MS).toBe(45 * MIN);
  });

  test("the pre-reset archive in meta.json (five reverted versions) never rings on six healthy new lives", () => {
    const run = timeline(Date.parse("2026-12-02T07:00:00.000Z"));
    const runs = [...Array(6)].map((_, index) => run(index + 1, (50 + index) * MIN, { days: 3, kills: 6, stored: 14, cleared: 1 }));
    const archive = [11, 18, 27, 28, 30, 31].map((number) => version({ version: number, createdAt: "2026-12-02T06:25:00.000Z", revertedAt: "2026-12-02T06:26:00.000Z", revertReason: "手动重置回出厂基线" }));
    const oldEvolutions = [11, 18, 27, 28, 30].map((number) => evolution("2026-12-02T06:20:00.000Z", { outcome: "adopted", version: number }));
    expect(inspect(runs, { versions: archive, evolutions: oldEvolutions })).toBeNull();
  });

  test("six lives of regression need a full window: two short deaths alone are chance", () => {
    const run = timeline();
    const runs = [...Array(6)].map((_, index) => run(index + 1, (index < 4 ? 30 : 5) * MIN));
    expect(inspect(runs)).toBeNull();
  });
});

describe("evolution monitor: regression", () => {
  test("a life that keeps getting shorter rings with the numbers of both windows", () => {
    const run = timeline();
    const runs = [
      ...[0, 1, 2, 3, 4, 5].map((index) => run(12 + index, 20 * MIN, { days: 2, kills: 6, stored: 12, cleared: 1 })),
      ...[0, 1, 2, 3, 4, 5].map((index) => run(18 + index, 4 * MIN, { days: 1, kills: 1, stored: 2, cleared: 0 })),
    ];
    const alert = inspect(runs)!;
    expect(alert.kind).toBe("regression");
    expect(alert.reasons.some((reason) => reason.includes("中位存活"))).toBe(true);
    expect(alert.reasons.some((reason) => reason.includes("早死"))).toBe(true);
    expect(alert.metrics.current.medianAliveMs).toBe(4 * MIN);
    expect(alert.metrics.prior!.medianAliveMs).toBe(20 * MIN);
    expect(alert.metrics.earlyDeathRate).toBe(1);
    expect(alert.pingText).toContain("存活退化");
    expect(alert.pingText).toContain("第 18–23 代");
    expect(alert.pingText.length).toBeLessThanOrEqual(400);
  });

  test("the real 12/01–12/02 curve (gen 12–36, long first half, early deaths after) is caught with a full summary", () => {
    const run = timeline();
    const longHalf = [18, 20, 25, 22, 19, 24, 21, 23, 20, 18, 25, 22, 19].map((minutes, index) =>
      run(12 + index, minutes * MIN, { days: 3, kills: 7, stored: 16, cleared: 2 }),
    );
    const crash = Array.from({ length: 12 }, (_, index) => run(25 + index, (4 + (index % 4)) * MIN, { days: 1, kills: 1, stored: 1, cleared: 0 }));
    const runs = [...longHalf, ...crash];
    const alert = inspect(runs)!;
    expect(alert.kind).toBe("regression");
    expect(alert.metrics.current.fromGeneration).toBe(31);
    expect(alert.metrics.current.toGeneration).toBe(36);
    expect(alert.metrics.earlyDeaths).toBeGreaterThanOrEqual(REGRESSION_WINDOW / 2);
    expect(alert.pingText).toContain("早死");
    expect(alert.pingText).toContain("第 31–36 代");
    expect(alert.pingText).toContain("中位存活");
    expect(alert.pingText.length).toBeLessThanOrEqual(400);
    expect(alert.summary).toContain("存活退化");
  });

  test("two of the last three adopted versions rolled back in this window rings even without short deaths", () => {
    const run = timeline();
    const runs = [...Array(12)].map((_, index) => run(index + 1, 30 * MIN, { days: 3, kills: 8, stored: 20, cleared: 2 }));
    const versions = [
      version({ version: 1, createdAt: runs[2]!.endedAt, status: "reverted", revertedAt: runs[6]!.endedAt }),
      version({ version: 2, createdAt: runs[4]!.endedAt, status: "reverted", revertedAt: runs[9]!.endedAt }),
      version({ version: 3, createdAt: runs[8]!.endedAt, status: "active", revertedAt: undefined, revertReason: undefined }),
    ];
    const evolutions = [
      evolution(runs[2]!.endedAt, { outcome: "adopted", version: 1 }),
      evolution(runs[4]!.endedAt, { outcome: "adopted", version: 2 }),
      evolution(runs[8]!.endedAt, { outcome: "adopted", version: 3 }),
    ];
    const alert = inspect(runs, { versions, evolutions })!;
    expect(alert.kind).toBe("regression");
    expect(alert.reasons.some((reason) => reason.includes("回滚"))).toBe(true);
    expect(alert.metrics.recentRollbacks).toBe(2);
  });
});

describe("evolution monitor: stagnation", () => {
  test("nine generations, three evolutions, nothing develops: stagnation", () => {
    const run = timeline();
    const alive = [28, 30, 29, 31, 30, 28, 30, 29, 31];
    const runs = alive.map((minutes, index) => run(index + 1, minutes * MIN, { days: 2, kills: 5, stored: 10, cleared: 1 }));
    const evolutions = [2, 4, 6].map((index) => evolution(runs[index]!.endedAt, { outcome: "discarded" }));
    const alert = inspect(runs, { evolutions })!;
    expect(alert.kind).toBe("stagnation");
    expect(alert.reasons.length).toBe(5);
    expect(alert.pingText).toContain("发展停滞");
    expect(alert.pingText).toContain("第 4–9 代");
    expect(alert.pingText.length).toBeLessThanOrEqual(400);
    expect(alert.metrics.evolutions).toBeGreaterThanOrEqual(3);
  });

  test("the same flat nine lives stay quiet while the script has not been rewritten", () => {
    const run = timeline();
    const runs = [...Array(9)].map((_, index) => run(index + 1, 30 * MIN, { days: 2, kills: 5, stored: 10, cleared: 1 }));
    expect(inspect(runs)).toBeNull();
  });

  test("progress on kills alone keeps it out of stagnation", () => {
    const run = timeline();
    const runs = [...Array(9)].map((_, index) => run(index + 1, 30 * MIN, { days: 2, kills: index < 3 ? 2 : 9, stored: 10, cleared: 1 }));
    const evolutions = [2, 4, 6].map((index) => evolution(runs[index]!.endedAt, { outcome: "noop" }));
    expect(inspect(runs, { evolutions })).toBeNull();
  });
});

describe("evolution monitor: cooldown", () => {
  test("right after an alert nothing rings for five more generations; the sixth may", () => {
    const run = timeline();
    const make = (to: number): GenerationRunRecord[] => {
      const runs: GenerationRunRecord[] = [];
      for (let generation = 1; generation <= to; generation++) runs.push(run(generation, (generation <= to - 6 ? 20 : 4) * MIN));
      return runs;
    };
    const first = inspect(make(18))!;
    expect(first.kind).toBe("regression");
    const after: EvolutionMonitorState = { lastAlertGen: 18, lastAlertAt: new Date().toISOString(), lastAlertKind: "regression", lastAlertSummary: first.summary };
    expect(inspect(make(21), { monitor: after })).toBeNull();
    expect(inspect(make(23), { monitor: { ...after, lastAlertGen: 18 } })).toBeNull();
    expect(ALERT_COOLDOWN_GENS).toBe(6);
    const again = inspect(make(24), { monitor: after })!;
    expect(again.kind).toBe("regression");
  });
});

describe("evolution monitor: status view", () => {
  test("reads the monitor memory without exposing the history", () => {
    const run = timeline();
    const runs = [run(1, 5 * MIN), run(2, 6 * MIN)];
    expect(evolutionMonitorStatus(runs, { ...monitorEmpty, lastAlertGen: 2, lastAlertKind: "stagnation", lastAlertSummary: "停滞" })).toEqual({
      runsTracked: 2,
      lastAlertGen: 2,
      lastAlertAt: null,
      lastAlertKind: "stagnation",
      lastAlertSummary: "停滞",
    });
  });
});

describe("MaintainerPing: the brain's press and the monitor's report", () => {
  const config: PingConfig = { url: "http://intake.invalid/p", tag: "pz-agent:ping", token: null, cooldownMs: 600_000 };

  function rig() {
    const seen: Array<Record<string, unknown>> = [];
    let clock = 1_796_041_000_000;
    const ping = new MaintainerPing({
      config,
      roomId: () => 42,
      now: () => clock,
      fetchImpl: async (_url, init) => {
        seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    return { ping, seen, advance: (ms: number) => (clock += ms) };
  }

  test("a bare trigger keeps the fixed word and the L2 sender, and still honours the cooldown", async () => {
    const { ping, seen, advance } = rig();
    expect(ping.trigger()).toBe("sent");
    expect(ping.trigger()).toBe("cooldown");
    advance(600_000);
    expect(ping.trigger()).toBe("sent");
    await Bun.sleep(1);
    expect(seen).toHaveLength(2);
    for (const body of seen) expect(body).toMatchObject({ sender: { id: "pz-l2", name: "PZ L2" }, text: "ping" });
  });

  test("the monitor's report travels as pz-monitor and bypasses the L2 cooldown", async () => {
    const { ping, seen } = rig();
    ping.trigger();
    expect(ping.trigger({ senderId: "pz-monitor", senderName: "PZ 进化监控", text: "【存活退化】第 18–23 代", bypassCooldown: true })).toBe("sent");
    await Bun.sleep(1);
    expect(seen[1]).toMatchObject({ sender: { id: "pz-monitor", name: "PZ 进化监控" }, text: "【存活退化】第 18–23 代" });
    expect(ping.status().count).toBe(2);
  });

  test("an empty override text falls back to the fixed word, and long text is capped", async () => {
    const { ping, seen } = rig();
    ping.trigger({ text: "   " });
    ping.trigger({ text: "长".repeat(500), bypassCooldown: true });
    await Bun.sleep(1);
    expect(seen[0]!.text).toBe("ping");
    expect(String(seen[1]!.text)).toHaveLength(400);
  });
});

describe("EvolutionLedger: runs and the monitor state persist", () => {
  function tempLedger() {
    const dir = mkdtempSync(join(tmpdir(), "pz-gen-"));
    const file = join(dir, "generations.json");
    return { dir, file, ledger: new EvolutionLedger(file), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  test("thirty runs are kept, a repeated generation updates its row, and a reopen reads the same list", () => {
    const { file, ledger, cleanup } = tempLedger();
    try {
      const run = timeline();
      for (let generation = 1; generation <= 35; generation++) ledger.recordRun(run(generation, generation * MIN));
      expect(ledger.runs()).toHaveLength(MAX_RUN_HISTORY);
      expect(ledger.runs()[0]!.generation).toBe(6);
      ledger.recordRun({ ...run(35, 7 * MIN) });
      expect(ledger.runs()).toHaveLength(MAX_RUN_HISTORY);
      expect(ledger.runs().at(-1)).toMatchObject({ generation: 35, aliveMs: 7 * MIN });
      const reopened = new EvolutionLedger(file);
      expect(reopened.runs()).toEqual(ledger.runs());
      expect(reopened.monitorState()).toEqual(monitorEmpty);
    } finally {
      cleanup();
    }
  });

  test("an alert is written once and survives a reopen", () => {
    const { file, ledger, cleanup } = tempLedger();
    try {
      ledger.recordMonitorAlert({ generation: 12, at: "2026-12-02T10:00:00.000Z", kind: "stagnation", summary: "发展停滞：第 7–12 代" });
      expect(ledger.monitorState()).toEqual({ lastAlertGen: 12, lastAlertAt: "2026-12-02T10:00:00.000Z", lastAlertKind: "stagnation", lastAlertSummary: "发展停滞：第 7–12 代" });
      expect(new EvolutionLedger(file).monitorState()).toMatchObject({ lastAlertGen: 12, lastAlertKind: "stagnation" });
    } finally {
      cleanup();
    }
  });

  test("a generations.json written before this release loads with empty runs and a neutral monitor", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-gen-old-"));
    const file = join(dir, "generations.json");
    try {
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          generation: 5,
          champions: [],
          pitfalls: [],
          bottlenecks: [],
          currentExperiment: null,
          nextExperiment: null,
          tried: [],
          updatedAt: "2026-12-01T00:00:00.000Z",
        }),
      );
      const ledger = new EvolutionLedger(file);
      expect(ledger.runs()).toEqual([]);
      expect(ledger.monitorState()).toEqual(monitorEmpty);
      expect(ledger.generation).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
