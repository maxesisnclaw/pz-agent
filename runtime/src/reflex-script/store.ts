/**
 * Versioned persistence of the hot-swappable script: `${dataDir}/reflex/`
 *
 *   active.js          the script the runtime loads (always a copy of one history file)
 *   history/v0.js ...  every version ever adopted, never rewritten
 *   meta.json          which version is active / last known good, per-version records, the evolution log
 *
 * The first start writes the factory `v0`. A new version replaces `active.js` atomically (temp file + rename). A version is
 * rolled back — marked `reverted`, the last known good one put back — when two lives in a row end within ten minutes of it going
 * live, or when the sandbox fuse blows at run time. Passing `null` as the directory keeps everything in memory (tests, offline).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SCRIPT_V0 } from "./default-script";

/** A life that ends within this long of the new version going live (or of the life starting on it) is an early death. */
export const EARLY_DEATH_MS = 10 * 60_000;
/** This many early deaths in a row roll the version back. */
export const EARLY_DEATHS_TO_ROLLBACK = 2;
const MAX_EVOLUTION_LOG = 24;
const MAX_PENDING_DEATHS = 10;

export interface GateSummary {
  publicPassed: number;
  publicTotal: number;
  holdoutPassed: number;
  holdoutTotal: number;
  maxTickUs: number;
}

export type VersionStatus = "active" | "good" | "reverted";

export interface VersionRecord {
  version: number;
  createdAt: string;
  source: "builtin" | "evolved";
  /** One plain-words sentence: what this version changed. */
  summary: string;
  parent: number | null;
  /** The generation whose death produced it. */
  generation: number | null;
  status: VersionStatus;
  /** Epoch ms of the hot swap that made it live (null until it has been). */
  activatedAt: number | null;
  earlyDeaths: number;
  gate: GateSummary | null;
  revertedAt?: string;
  revertReason?: string;
}

export interface EvolutionRecord {
  at: string;
  generation: number;
  outcome: "adopted" | "discarded" | "error" | "skipped" | "queued" | "noop";
  version: number | null;
  summary: string;
  attempts: number;
  reason: string | null;
  gate: string | null;
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** A death kept for the next evolution: one alone may be chance, several generations sharing a cause are a gap in the script. */
export interface PendingDeath {
  generation: number;
  at: string;
  aliveMs: number;
  version: number;
  cause: string;
  deathText: string;
}

export interface ReflexMeta {
  version: 1;
  activeVersion: number;
  lastGoodVersion: number;
  versions: VersionRecord[];
  evolutions: EvolutionRecord[];
  pendingDeaths: PendingDeath[];
  updatedAt: string;
}

export interface RollbackResult {
  from: number;
  to: number;
  reason: string;
}

export interface ResetResult {
  from: number;
  to: number;
  reverted: boolean;
}

export interface DeathRecordResult {
  early: boolean;
  earlyDeaths: number;
  version: number;
  rolledBack: RollbackResult | null;
}

const nowIso = (): string => new Date().toISOString();

function writeAtomic(file: string, text: string): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, file);
}

const builtinRecord = (): VersionRecord => ({ version: 0, createdAt: nowIso(), source: "builtin", summary: "出厂基线：流血先拉开再包扎、导航遇怪群转向、换备用武器、思考空档护航、空闲巡视", parent: null, generation: null, status: "active", activatedAt: null, earlyDeaths: 0, gate: null });

export class ReflexStore {
  private data: ReflexMeta;
  /** Source text per version for the in-memory store (and a cache for the on-disk one). */
  private readonly sources = new Map<number, string>();
  private activeText: string;

  private constructor(
    private readonly dir: string | null,
    private readonly now: () => number,
  ) {
    this.data = { version: 1, activeVersion: 0, lastGoodVersion: 0, versions: [builtinRecord()], evolutions: [], pendingDeaths: [], updatedAt: nowIso() };
    this.activeText = DEFAULT_SCRIPT_V0;
    this.sources.set(0, DEFAULT_SCRIPT_V0);
  }

  /** Open (and on the first start create) the store. */
  static open(dir: string | null, now: () => number = () => Date.now()): ReflexStore {
    const store = new ReflexStore(dir, now);
    if (dir) store.load(dir);
    return store;
  }

  private load(dir: string): void {
    mkdirSync(join(dir, "history"), { recursive: true });
    const v0 = join(dir, "history", "v0.js");
    if (!existsSync(v0)) writeAtomic(v0, DEFAULT_SCRIPT_V0);
    const metaFile = join(dir, "meta.json");
    if (existsSync(metaFile)) {
      try {
        const parsed = JSON.parse(readFileSync(metaFile, "utf8")) as ReflexMeta;
        if (parsed.version === 1 && Array.isArray(parsed.versions) && parsed.versions.some((record) => record.version === parsed.activeVersion)) {
          this.data = { ...this.data, ...parsed, evolutions: parsed.evolutions ?? [], pendingDeaths: Array.isArray(parsed.pendingDeaths) ? parsed.pendingDeaths : [] };
        }
      } catch {
        // a damaged meta file starts over from the factory version (the history files are still there)
      }
    }
    // The builtin `v0` follows the code: an upgrade that fixed the factory script must not leave the old text on disk as `v0.js`
    // (the copy a rollback falls back to) or as `active.js` while `v0` is the live version. An evolved `v1+` is never touched.
    const builtinZero = this.record(0)?.source === "builtin";
    if (builtinZero && readFileSync(v0, "utf8") !== DEFAULT_SCRIPT_V0) writeAtomic(v0, DEFAULT_SCRIPT_V0);
    const activeFile = join(dir, "active.js");
    if (builtinZero && this.data.activeVersion === 0) {
      this.activeText = DEFAULT_SCRIPT_V0;
      if (!existsSync(activeFile) || readFileSync(activeFile, "utf8") !== DEFAULT_SCRIPT_V0) writeAtomic(activeFile, DEFAULT_SCRIPT_V0);
    } else if (existsSync(activeFile)) this.activeText = readFileSync(activeFile, "utf8");
    else {
      this.activeText = this.sourceOf(this.data.activeVersion) ?? DEFAULT_SCRIPT_V0;
      writeAtomic(activeFile, this.activeText);
    }
    this.persist();
  }

  private persist(): void {
    this.data.updatedAt = nowIso();
    if (!this.dir) return;
    writeAtomic(join(this.dir, "meta.json"), `${JSON.stringify(this.data, null, 2)}\n`);
  }

  // ---- reading ----------------------------------------------------------------------------------------------------------

  get activeVersion(): number {
    return this.data.activeVersion;
  }

  get lastGoodVersion(): number {
    return this.data.lastGoodVersion;
  }

  /** The text of `active.js`: what the runtime loads. */
  activeSource(): string {
    return this.activeText;
  }

  /** The archived text of a version, null when it never existed. */
  sourceOf(version: number): string | null {
    const cached = this.sources.get(version);
    if (cached !== undefined) return cached;
    if (!this.dir) return null;
    const file = join(this.dir, "history", `v${version}.js`);
    if (!existsSync(file)) return null;
    const text = readFileSync(file, "utf8");
    this.sources.set(version, text);
    return text;
  }

  record(version: number): VersionRecord | null {
    return this.data.versions.find((entry) => entry.version === version) ?? null;
  }

  get active(): VersionRecord {
    return this.record(this.data.activeVersion)!;
  }

  versions(): VersionRecord[] {
    return this.data.versions.map((record) => ({ ...record }));
  }

  evolutions(): EvolutionRecord[] {
    return this.data.evolutions.map((record) => ({ ...record }));
  }

  get lastEvolution(): EvolutionRecord | null {
    return this.data.evolutions.at(-1) ?? null;
  }

  revertedVersions(): number[] {
    return this.data.versions.filter((record) => record.status === "reverted").map((record) => record.version);
  }

  /** `builtin` while v0 is live, `evolved` for a version the model wrote. */
  get activeKind(): "builtin" | "evolved" {
    return this.active.source;
  }

  /** The highest version below `version` that was never reverted (0 at worst). */
  private goodBelow(version: number): number {
    let best = 0;
    for (const record of this.data.versions) if (record.version < version && record.status !== "reverted" && record.version > best) best = record.version;
    return best;
  }

  // ---- changing ---------------------------------------------------------------------------------------------------------

  /** Make `code` the next version: archived, written to `active.js` atomically, recorded as live from now. */
  commitEvolved(code: string, info: { summary: string; generation: number | null; gate: GateSummary | null }): VersionRecord {
    const previous = this.active;
    const version = Math.max(...this.data.versions.map((record) => record.version)) + 1;
    if (this.dir) {
      writeAtomic(join(this.dir, "history", `v${version}.js`), code);
      writeAtomic(join(this.dir, "active.js"), code);
    }
    this.sources.set(version, code);
    this.activeText = code;
    // the version that was live and never got reverted is the one to go back to
    if (previous.status !== "reverted") previous.status = "good";
    this.data.lastGoodVersion = previous.status === "reverted" ? this.goodBelow(version) : previous.version;
    const record: VersionRecord = { version, createdAt: nowIso(), source: "evolved", summary: info.summary, parent: previous.version, generation: info.generation, status: "active", activatedAt: this.now(), earlyDeaths: 0, gate: info.gate };
    this.data.versions.push(record);
    this.data.activeVersion = version;
    // the deaths that motivated this version are answered by it; they do not carry over to the next one
    this.data.pendingDeaths = [];
    this.persist();
    return record;
  }

  /** Put the last known good version back; the live one is marked reverted. Null when the factory version is already live. */
  rollback(reason: string): RollbackResult | null {
    const from = this.active;
    if (from.version === 0) return null;
    let to = this.data.lastGoodVersion;
    const target = this.record(to);
    if (to >= from.version || !target || target.status === "reverted" || this.sourceOf(to) === null) to = this.goodBelow(from.version);
    const text = this.sourceOf(to) ?? DEFAULT_SCRIPT_V0;
    from.status = "reverted";
    from.revertedAt = nowIso();
    from.revertReason = reason;
    const back = this.record(to) ?? this.record(0)!;
    back.status = "active";
    back.earlyDeaths = 0;
    back.activatedAt = this.now();
    this.data.activeVersion = back.version;
    this.data.lastGoodVersion = back.version === 0 ? 0 : this.goodBelow(back.version);
    // a reverted version's deaths must not be handed to the next evolution of a different version
    this.data.pendingDeaths = [];
    this.activeText = text;
    if (this.dir) writeAtomic(join(this.dir, "active.js"), text);
    this.persist();
    return { from: from.version, to: back.version, reason };
  }

  /**
   * A life ended. If it ended within ten minutes of the live version going live (or of the life starting on it) it is an early
   * death; two in a row roll the version back. A life that lasted longer clears the count.
   */
  recordDeath(input: { aliveMs: number; at?: number }): DeathRecordResult {
    const active = this.active;
    const at = input.at ?? this.now();
    const sinceLive = active.activatedAt === null ? Number.POSITIVE_INFINITY : Math.max(0, at - active.activatedAt);
    const early = active.version !== 0 && Math.min(input.aliveMs, sinceLive) < EARLY_DEATH_MS;
    if (active.version === 0) return { early: false, earlyDeaths: 0, version: 0, rolledBack: null };
    active.earlyDeaths = early ? active.earlyDeaths + 1 : 0;
    let rolledBack: RollbackResult | null = null;
    if (active.earlyDeaths >= EARLY_DEATHS_TO_ROLLBACK) rolledBack = this.rollback(`连续 ${active.earlyDeaths} 代在上线后 10 分钟内阵亡`);
    else this.persist();
    return { early, earlyDeaths: active.earlyDeaths, version: active.version, rolledBack };
  }

  recordEvolution(record: EvolutionRecord): void {
    this.data.evolutions.push(record);
    if (this.data.evolutions.length > MAX_EVOLUTION_LOG) this.data.evolutions.splice(0, this.data.evolutions.length - MAX_EVOLUTION_LOG);
    this.persist();
  }

  // ---- the deaths waiting for the next evolution ---------------------------------------------------------------------------

  /** The deaths recorded against the live version, oldest first. */
  pendingDeaths(): PendingDeath[] {
    return this.data.pendingDeaths.map((entry) => ({ ...entry }));
  }

  /** Append one death for the next evolution: only the live version's, at most the last ten. */
  recordPendingDeath(entry: PendingDeath): void {
    const kept = this.data.pendingDeaths.filter((candidate) => candidate.version === this.data.activeVersion);
    if (entry.version === this.data.activeVersion) kept.push({ ...entry });
    this.data.pendingDeaths = kept.slice(-MAX_PENDING_DEATHS);
    this.persist();
  }

  /** Drop everything queued (a version went live, was reverted, or the model said no change is needed). */
  clearPendingDeaths(): void {
    if (this.data.pendingDeaths.length === 0) return;
    this.data.pendingDeaths = [];
    this.persist();
  }

  /** Put the factory script back as the live version, whatever is live now; every archived version stays on disk. */
  resetToBuiltin(reason: string): ResetResult {
    const from = this.active;
    if (from.version > 0) {
      from.status = "reverted";
      from.revertedAt = nowIso();
      from.revertReason = reason;
    }
    const zero = this.record(0) ?? builtinRecord();
    zero.status = "active";
    zero.earlyDeaths = 0;
    zero.activatedAt = this.now();
    this.data.activeVersion = 0;
    this.data.lastGoodVersion = 0;
    this.data.pendingDeaths = [];
    this.activeText = DEFAULT_SCRIPT_V0;
    if (this.dir) {
      writeAtomic(join(this.dir, "history", "v0.js"), DEFAULT_SCRIPT_V0);
      writeAtomic(join(this.dir, "active.js"), DEFAULT_SCRIPT_V0);
    }
    this.persist();
    return { from: from.version, to: 0, reverted: from.version > 0 };
  }
}
