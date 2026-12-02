import type { EvolutionMonitorState, GenerationRunRecord } from "./generations";
import type { EvolutionRecord, VersionRecord } from "./reflex-script/store";

/**
 * Cross-generation health: a life that keeps getting shorter, or a run of evolutions that changes nothing, is a fact the
 * next death alone cannot show. This module only reads numbers and script history — it never stops the 4 Hz evolution.
 *
 * Two tracks, either one rings the maintainer doorbell:
 *   regression — the last generations die earlier than the earlier ones (median drop), dwell in early-death range, or the
 *                versions adopted in this cycle keep being rolled back;
 *   stagnation — the last generations are not short but nothing develops any more (survival, kills, days, stored items all
 *                stay inside the earlier window's margin), even though the script has already been rewritten several times.
 *
 * Every filter is anchored to the current `runs` window. `reflex/meta.json` keeps the archives of versions that were
 * reverted before a manual reset; counting those would ring on the first healthy life after every reset, so a version
 * counts only when it was created inside the window (or has a version number above the newest one created before it) and
 * was not reverted by a manual reset.
 */

export const REGRESSION_WINDOW = 6;
export const EARLY_DEATH_MS = 10 * 60_000;
/** Share of the last six lives that may be early deaths before the stretch counts as a regression. */
export const EARLY_DEATH_RATE_LIMIT = 0.5;
export const RECENT_ADOPTED_WINDOW = 3;
export const RECENT_ROLLBACKS_LIMIT = 2;
export const MEDIAN_DROP_RATIO = 0.5;
export const HEALTHY_MEDIAN_MS = 45 * 60_000;
/** A median under a third of the healthy line (15 minutes) is short by itself, whatever the earlier window did. */
export const MEDIAN_DROP_FLOOR_MS = 15 * 60_000;
export const STAGNATION_MIN_RUNS = 9;
export const STAGNATION_MIN_EVOLUTIONS = 3;
export const ALERT_COOLDOWN_GENS = 6;

export type MonitorKind = "regression" | "stagnation";

export interface RunWindowStats {
  count: number;
  fromGeneration: number;
  toGeneration: number;
  medianAliveMs: number;
  maxAliveMs: number;
  maxDays: number;
  avgKills: number;
  avgStored: number;
  avgCleared: number;
}

export interface EvolutionMonitorMetrics {
  runs: number;
  latestGeneration: number;
  current: RunWindowStats;
  prior: RunWindowStats | null;
  earlyDeaths: number;
  earlyDeathRate: number;
  evolutions: number;
  adopted: number;
  recentRollbacks: number;
}

export interface EvolutionAlert {
  kind: MonitorKind;
  reasons: string[];
  summary: string;
  pingText: string;
  metrics: EvolutionMonitorMetrics;
}

export interface EvolutionMonitorInput {
  runs: GenerationRunRecord[];
  versions: VersionRecord[];
  evolutions: EvolutionRecord[];
  monitor?: EvolutionMonitorState;
}

/** What `/control/status` reads: no runs, no history, just the monitor's own memory and how much it has seen. */
export interface EvolutionMonitorStatus {
  runsTracked: number;
  lastAlertGen: number | null;
  lastAlertAt: string | null;
  lastAlertKind: "regression" | "stagnation" | null;
  lastAlertSummary: string | null;
}

const timeOf = (iso: string | null | undefined): number => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : 0;
};

const avg = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function windowStats(runs: GenerationRunRecord[]): RunWindowStats {
  return {
    count: runs.length,
    fromGeneration: runs[0]?.generation ?? 0,
    toGeneration: runs.at(-1)?.generation ?? 0,
    medianAliveMs: median(runs.map((run) => run.aliveMs)),
    maxAliveMs: Math.max(0, ...runs.map((run) => run.aliveMs)),
    maxDays: Math.max(0, ...runs.map((run) => run.gameDays)),
    avgKills: avg(runs.map((run) => run.zombieKills)),
    avgStored: avg(runs.map((run) => run.storedItems)),
    avgCleared: avg(runs.map((run) => run.clearedHouses)),
  };
}

function durationText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 60) return `${(minutes / 60).toFixed(1)} 小时`;
  if (minutes >= 1) return `${minutes} 分`;
  return `${Math.max(0, Math.round(ms / 1000))} 秒`;
}

const isManualReset = (record: VersionRecord): boolean => /重置|reset|基线/i.test(record.revertReason ?? "");

/** Evolved versions that belong to the current runs window; older archive entries (a pre-reset v27/v30) are left out. */
function versionsInWindow(versions: VersionRecord[], windowStartMs: number): VersionRecord[] {
  const evolved = versions.filter((record) => record.source === "evolved");
  const baseline = evolved.filter((record) => timeOf(record.createdAt) < windowStartMs).reduce((max, record) => Math.max(max, record.version), 0);
  return evolved.filter((record) => (timeOf(record.createdAt) >= windowStartMs || record.version > baseline) && !isManualReset(record));
}

/**
 * Reads the last lives and the script history and says whether the install is going backwards or standing still.
 * Pure: the same input always gives the same answer, and null means "nothing to ring about" (also while the cooldown runs).
 */
export function evaluateEvolutionHealth(input: EvolutionMonitorInput): EvolutionAlert | null {
  const runs = [...input.runs].sort((a, b) => a.generation - b.generation);
  if (runs.length === 0) return null;
  const latestGeneration = runs.at(-1)!.generation;
  const monitor = input.monitor ?? { lastAlertGen: null, lastAlertAt: null, lastAlertKind: null, lastAlertSummary: null };
  if (monitor.lastAlertGen !== null && latestGeneration - monitor.lastAlertGen < ALERT_COOLDOWN_GENS) return null;

  const windowStartMs = Math.min(...runs.map((run) => timeOf(run.endedAt)));
  const recentRuns = runs.slice(-REGRESSION_WINDOW);
  const current = windowStats(recentRuns);
  const prior = runs.length >= REGRESSION_WINDOW * 2 ? windowStats(runs.slice(-REGRESSION_WINDOW * 2, -REGRESSION_WINDOW)) : null;

  const earlyDeaths = recentRuns.filter((run) => run.aliveMs < EARLY_DEATH_MS).length;
  const earlyDeathRate = recentRuns.length === 0 ? 0 : earlyDeaths / recentRuns.length;

  const inWindowVersions = versionsInWindow(input.versions, windowStartMs);
  const recentAdopted = [...inWindowVersions].sort((a, b) => b.version - a.version).slice(0, RECENT_ADOPTED_WINDOW);
  const recentRollbacks = recentAdopted.filter((record) => record.status === "reverted").length;
  const recentRun = runs.at(-RECENT_ADOPTED_WINDOW) ?? runs[0]!;
  const recentStartMs = timeOf(recentRun.endedAt) - recentRun.aliveMs;
  const rolledBackRecently = recentAdopted.some((record) => record.status === "reverted" && timeOf(record.revertedAt) >= recentStartMs);

  const evolvedEvents = input.evolutions.filter(
    (record) => (record.outcome === "adopted" || record.outcome === "discarded" || record.outcome === "noop") && timeOf(record.at) >= windowStartMs,
  );
  const adoptedVersions = new Set(evolvedEvents.map((record) => record.version).filter((version): version is number => version !== null));
  const revertedNotYetAdopted = inWindowVersions.filter((record) => record.status === "reverted" && !adoptedVersions.has(record.version)).length;
  const evolutions = evolvedEvents.length + revertedNotYetAdopted;

  const metrics: EvolutionMonitorMetrics = {
    runs: runs.length,
    latestGeneration,
    current,
    prior,
    earlyDeaths,
    earlyDeathRate,
    evolutions,
    adopted: inWindowVersions.length,
    recentRollbacks,
  };

  const regression: string[] = [];
  if (prior && current.medianAliveMs < prior.medianAliveMs * MEDIAN_DROP_RATIO && current.medianAliveMs < MEDIAN_DROP_FLOOR_MS) {
    regression.push(`中位存活从 ${durationText(prior.medianAliveMs)} 掉到 ${durationText(current.medianAliveMs)}，不到前一窗口的一半`);
  }
  if (earlyDeathRate >= EARLY_DEATH_RATE_LIMIT) {
    regression.push(`最近 ${recentRuns.length} 代 ${earlyDeaths} 代早死（不到 10 分钟），占 ${Math.round(earlyDeathRate * 100)}%`);
  }
  if (recentRollbacks >= RECENT_ROLLBACKS_LIMIT && rolledBackRecently) {
    regression.push(`最近 ${recentAdopted.length} 次采样的版本里 ${recentRollbacks} 个被回滚，最近一轮仍有回滚`);
  }
  if (regression.length > 0) return alert("regression", regression, metrics);

  if (runs.length >= STAGNATION_MIN_RUNS && evolutions >= STAGNATION_MIN_EVOLUTIONS) {
    const cur = windowStats(runs.slice(-REGRESSION_WINDOW));
    const prev = windowStats(runs.slice(Math.max(0, runs.length - REGRESSION_WINDOW * 2), -REGRESSION_WINDOW));
    const fades = (curMedian: number, prevMedian: number, curPeak: number, prevPeak: number): boolean => curMedian <= prevMedian * 1.15 && curPeak <= prevPeak * 1.1;
    const still: string[] = [];
    if (cur.medianAliveMs < HEALTHY_MEDIAN_MS && fades(cur.medianAliveMs, prev.medianAliveMs, cur.maxAliveMs, prev.maxAliveMs)) {
      still.push(`存活没有推进：最近 6 代中位 ${durationText(cur.medianAliveMs)}、最长 ${durationText(cur.maxAliveMs)}，前一窗口 ${durationText(prev.medianAliveMs)} / ${durationText(prev.maxAliveMs)}`);
    }
    if (cur.maxDays <= prev.maxDays) still.push(`最高天数停在 ${cur.maxDays} 个游戏日`);
    if (cur.avgKills <= Math.max(prev.avgKills * 1.15, prev.avgKills + 0.5)) still.push(`场均击杀 ${cur.avgKills.toFixed(1)}（前一窗口 ${prev.avgKills.toFixed(1)}）`);
    if (cur.avgStored <= Math.max(prev.avgStored * 1.15, prev.avgStored + 1)) still.push(`场均入库 ${cur.avgStored.toFixed(1)} 件（前一窗口 ${prev.avgStored.toFixed(1)}）`);
    if (cur.avgCleared <= Math.max(prev.avgCleared * 1.15, prev.avgCleared + 0.3)) still.push(`场均搜空 ${cur.avgCleared.toFixed(1)} 栋（前一窗口 ${prev.avgCleared.toFixed(1)}）`);
    if (still.length === 5) return alert("stagnation", still, metrics);
  }
  return null;
}

function alert(kind: MonitorKind, reasons: string[], metrics: EvolutionMonitorMetrics): EvolutionAlert {
  const { current, prior } = metrics;
  const range = `第 ${current.fromGeneration}–${current.toGeneration} 代`;
  const kindText = kind === "regression" ? "存活退化" : "发展停滞";
  const numbers = `中位存活 ${durationText(current.medianAliveMs)}${prior ? `（前一窗口 ${durationText(prior.medianAliveMs)}）` : ""}，早死 ${metrics.earlyDeaths}/${current.count}，场均击杀 ${current.avgKills.toFixed(1)}，入库 ${current.avgStored.toFixed(1)} 件，最高 ${current.maxDays} 个游戏日；窗口内进化 ${metrics.evolutions} 次，近期采样版本 ${metrics.adopted} 个、回滚 ${metrics.recentRollbacks} 个`;
  const action = kind === "regression" ? "请看最近几代的死因和脚本改动，确认是否该退回或调整。" : "存活、击杀、天数、入库都没推进，请看卡在哪一步。";
  const pingText = [`【${kindText}】${range}`, numbers, `触发：${reasons.join("；")}`, action].join("\n").slice(0, 400);
  const summary = `${kindText}：${range}中位存活 ${durationText(current.medianAliveMs)}，早死 ${metrics.earlyDeaths}/${current.count}，进化 ${metrics.evolutions} 次、回滚 ${metrics.recentRollbacks} 个版本`;
  return { kind, reasons, summary, pingText, metrics };
}

/** The read-only view `/control/status` shows, without the run history itself. */
export function evolutionMonitorStatus(runs: GenerationRunRecord[], monitor: EvolutionMonitorState): EvolutionMonitorStatus {
  return {
    runsTracked: runs.length,
    lastAlertGen: monitor.lastAlertGen,
    lastAlertAt: monitor.lastAlertAt,
    lastAlertKind: monitor.lastAlertKind,
    lastAlertSummary: monitor.lastAlertSummary,
  };
}
