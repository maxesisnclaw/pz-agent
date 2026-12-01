/**
 * The running 4 Hz engine: the loaded script, its fault fuse, and the counters the control surface shows.
 *
 * One `ReflexRuntime` lives in the daemon and is handed to the executor. `tickReflex` / `tickDmn` are the only calls the executor
 * makes: they never throw, and a fault returns a null action. Three faults in a row, or five inside ten seconds, blow the fuse:
 * the live version is rolled back to the last known good one (or the factory `v0`) on the spot. `reload()` is the hot swap — the
 * evolver commits a new version to the store and calls it, and the very next tick runs the new script with a clean `mem`.
 */

import { silentLog, type LogFn } from "../infra";
import { SandboxLoadError, ScriptSandbox, type SandboxFault } from "./sandbox";
import { ReflexStore, type DeathRecordResult, type RollbackResult } from "./store";
import { actionLabel, type ReflexAction, type ReflexSnapshot, type ScriptKind } from "./types";

export const FUSE_CONSECUTIVE = 3;
export const FUSE_WINDOW_COUNT = 5;
export const FUSE_WINDOW_MS = 10_000;

export interface ReflexDecision {
  action: ReflexAction | null;
  fault: SandboxFault | null;
  version: number;
  us: number;
}

export interface ReflexEngineStatus {
  version: number;
  activeSource: "builtin" | "evolved";
  summary: string;
  ticks: number;
  overrides: number;
  faults: number;
  fuses: number;
  lastFault: string | null;
  lastAction: string | null;
  revertedVersions: number[];
}

export interface ReflexRuntimeOptions {
  store?: ReflexStore;
  now?: () => number;
  log?: LogFn;
  /** Told whenever the live version changes (a hot swap or a rollback), for the feed and the broadcast. */
  onChange?: (event: { kind: "loaded" | "rolled_back"; version: number; from?: number; reason?: string }) => void;
}

export class ReflexRuntime {
  readonly store: ReflexStore;
  private readonly now: () => number;
  private readonly log: LogFn;
  private readonly onChange?: ReflexRuntimeOptions["onChange"];
  private sandbox: ScriptSandbox;
  private loadedVersion: number;
  private ticks = 0;
  private overrides = 0;
  private faultTotal = 0;
  private fuses = 0;
  private consecutive = 0;
  private recent: number[] = [];
  private lastFault: string | null = null;
  private lastAction: string | null = null;

  constructor(options: ReflexRuntimeOptions = {}) {
    this.store = options.store ?? ReflexStore.open(null);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? silentLog;
    this.onChange = options.onChange;
    const loaded = this.loadActive();
    this.sandbox = loaded.sandbox;
    this.loadedVersion = loaded.version;
  }

  /** Compile what the store says is live; a script that does not load is rolled back (down to v0) until one does. */
  private loadActive(): { sandbox: ScriptSandbox; version: number } {
    for (let attempt = 0; attempt < 8; attempt++) {
      const version = this.store.activeVersion;
      try {
        return { sandbox: ScriptSandbox.load(this.store.activeSource()), version };
      } catch (error) {
        const reason = error instanceof SandboxLoadError ? error.message : `load failed: ${(error as Error).message}`;
        this.log("reflex_load_failed", { version, reason });
        if (version === 0 || !this.store.rollback(`加载失败：${reason}`)) break;
        this.fuses += 1;
      }
    }
    // the factory text itself must always load; this is the last resort
    return { sandbox: ScriptSandbox.load(this.store.sourceOf(0) ?? this.store.activeSource()), version: 0 };
  }

  get version(): number {
    return this.loadedVersion;
  }

  /** Hot swap: load what the store holds as live now. The next tick runs it; `mem` starts empty. */
  reload(reason: string): void {
    const from = this.loadedVersion;
    const loaded = this.loadActive();
    this.sandbox = loaded.sandbox;
    this.loadedVersion = loaded.version;
    this.consecutive = 0;
    this.recent = [];
    this.log("reflex_reloaded", { from, to: loaded.version, reason });
    this.onChange?.({ kind: "loaded", version: loaded.version, from, reason });
  }

  /** A new life: the script's `mem` bag is wiped. */
  newLife(): void {
    this.sandbox.reset();
    this.consecutive = 0;
    this.recent = [];
  }

  /** Put the last known good version back and run it from the next tick. */
  rollback(reason: string): RollbackResult | null {
    const result = this.store.rollback(reason);
    if (!result) return null;
    this.log("reflex_rolled_back", { ...result });
    this.reload(`rollback: ${reason}`);
    this.onChange?.({ kind: "rolled_back", version: this.loadedVersion, from: result.from, reason });
    return result;
  }

  /** A life ended: the store counts it, and two early deaths in a row roll the live version back (the engine switches at once). */
  recordDeath(input: { aliveMs: number; at?: number }): DeathRecordResult {
    const result = this.store.recordDeath(input);
    if (result.rolledBack) {
      this.log("reflex_rolled_back", { ...result.rolledBack });
      this.reload(`rollback: ${result.rolledBack.reason}`);
      this.onChange?.({ kind: "rolled_back", version: this.loadedVersion, from: result.rolledBack.from, reason: result.rolledBack.reason });
    }
    return result;
  }

  tickReflex(snap: ReflexSnapshot): ReflexDecision {
    return this.tick("reflex", snap);
  }

  tickDmn(snap: ReflexSnapshot): ReflexDecision {
    return this.tick("dmn", snap);
  }

  private tick(kind: ScriptKind, snap: ReflexSnapshot): ReflexDecision {
    this.ticks += 1;
    const version = this.loadedVersion;
    const result = this.sandbox.call(kind, snap);
    if (result.memReset) this.log("reflex_mem_reset", { version, kind });
    if (result.fault) {
      this.noteFault(kind, result.fault);
      return { action: null, fault: result.fault, version, us: result.us };
    }
    this.consecutive = 0;
    if (result.action) {
      if (kind === "reflex") this.overrides += 1;
      this.lastAction = `${kind}:${actionLabel(result.action)}`;
    }
    return { action: result.action, fault: null, version, us: result.us };
  }

  private noteFault(kind: ScriptKind, fault: SandboxFault): void {
    const at = this.now();
    this.faultTotal += 1;
    this.consecutive += 1;
    this.lastFault = `${kind}(): ${fault.kind}: ${fault.message}`;
    this.recent = [...this.recent.filter((time) => at - time <= FUSE_WINDOW_MS), at];
    this.log("reflex_fault", { version: this.loadedVersion, kind, fault: fault.kind, message: fault.message, consecutive: this.consecutive });
    if (this.consecutive >= FUSE_CONSECUTIVE || this.recent.length >= FUSE_WINDOW_COUNT) this.blowFuse();
  }

  /** The sandbox fuse: back to the last known good version at once. On the factory version there is nothing to go back to; the counters just restart. */
  private blowFuse(): void {
    this.fuses += 1;
    const why = `沙盒熔断：${this.lastFault ?? "连续异常"}`;
    this.log("reflex_fuse", { version: this.loadedVersion, why });
    if (!this.rollback(why)) {
      this.consecutive = 0;
      this.recent = [];
    }
  }

  status(): ReflexEngineStatus {
    const record = this.store.record(this.loadedVersion) ?? this.store.active;
    return {
      version: this.loadedVersion,
      activeSource: record.source,
      summary: record.summary,
      ticks: this.ticks,
      overrides: this.overrides,
      faults: this.faultTotal,
      fuses: this.fuses,
      lastFault: this.lastFault,
      lastAction: this.lastAction,
      revertedVersions: this.store.revertedVersions(),
    };
  }
}
