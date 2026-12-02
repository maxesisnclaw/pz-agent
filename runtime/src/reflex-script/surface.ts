/**
 * What the control surface (and the stream) may see and do about the script layer: its status, the version history with the gate
 * results, and the one-click rollback. A thin read model over the runtime, the store and the evolver.
 */

import { gateSummary, runGate, type GateReport } from "./gate";
import type { ReflexEvolver } from "./evolver";
import type { ReflexRuntime } from "./runtime";
import type { EvolutionRecord, RollbackResult, VersionRecord } from "./store";

export interface ReflexStatusView {
  version: number;
  activeSource: "builtin" | "evolved";
  summary: string;
  ticks: number;
  overrides: number;
  faults: number;
  fuses: number;
  lastFault: string | null;
  lastAction: string | null;
  evolving: boolean;
  evolveEnabled: boolean;
  /** Deaths of the live version waiting for the next evolution run. */
  pendingDeaths: number;
  revertedVersions: number[];
  lastEvolution: EvolutionRecord | null;
}

export interface GateView {
  ok: boolean;
  summary: string;
  static: GateReport["static"];
  publicPassed: number;
  publicTotal: number;
  holdoutPassed: number;
  holdoutTotal: number;
  faults: number;
  maxTickUs: number;
  scenarios: Array<{ id: string; set: "public" | "holdout"; pass: boolean; reason: string }>;
}

export interface ReflexDetailView extends ReflexStatusView {
  lastGoodVersion: number;
  source: { version: number; chars: number; lines: number; preview: string; full?: string };
  versions: VersionRecord[];
  evolutions: EvolutionRecord[];
  /** The live script run through both gate layers right now (null when not asked for). */
  gate: GateView | null;
}

export function gateView(report: GateReport): GateView {
  return {
    ok: report.ok,
    summary: gateSummary(report),
    static: report.static,
    publicPassed: report.publicPassed,
    publicTotal: report.publicTotal,
    holdoutPassed: report.holdoutPassed,
    holdoutTotal: report.holdoutTotal,
    faults: report.faults,
    maxTickUs: report.maxTickUs,
    scenarios: [...report.public.map((r) => ({ id: r.id, set: "public" as const, pass: r.pass, reason: r.reason })), ...report.holdout.map((r) => ({ id: r.id, set: "holdout" as const, pass: r.pass, reason: r.reason }))],
  };
}

export class ReflexSurface {
  constructor(
    private readonly runtime: ReflexRuntime,
    private readonly evolver: ReflexEvolver | null = null,
  ) {}

  status(): ReflexStatusView {
    const engine = this.runtime.status();
    const evolver = this.evolver?.status() ?? { enabled: false, evolving: false, lastEvolution: this.runtime.store.lastEvolution };
    return { ...engine, evolving: evolver.evolving, evolveEnabled: evolver.enabled, pendingDeaths: this.runtime.store.pendingDeaths().length, lastEvolution: evolver.lastEvolution };
  }

  detail(options: { full?: boolean; gate?: boolean } = {}): ReflexDetailView {
    const store = this.runtime.store;
    const version = this.runtime.version;
    const text = store.sourceOf(version) ?? store.activeSource();
    return {
      ...this.status(),
      lastGoodVersion: store.lastGoodVersion,
      source: { version, chars: text.length, lines: text.split("\n").length, preview: text.slice(0, 1_200), ...(options.full ? { full: text } : {}) },
      versions: store.versions(),
      evolutions: store.evolutions(),
      gate: options.gate === false ? null : gateView(runGate(text)),
    };
  }

  /** Put the last known good version back. Null when the factory version is already live (nothing older to go back to). */
  rollback(reason: string): RollbackResult | null {
    return this.runtime.rollback(reason);
  }
}
