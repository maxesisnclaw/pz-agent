/**
 * The map ledger: what this life has learned about the neighbourhood, kept across restarts and thrown away with the life.
 *
 * Which buildings were entered and how often they were searched, how much is still worth taking there, whether one is a dead
 * end (every way in locked), the high-value things seen on the way past (a car, a garage or tool shed, water, a medical or
 * weapon building that is not emptied yet) and a short note of what the safehouse holds. The picture handed to the thinking layer
 * reads it, so a house marked 已搜空 or 全锁 is not walked into twice.
 *
 * The file (`dataDir/map-ledger.json`) carries the generation it belongs to; a different generation (a new life) starts empty.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface LedgerBuilding {
  /** `BuildingDef` id (decimal string, map-stable). */
  id: string;
  x?: number;
  y?: number;
  /** How many separate times the character went in. */
  visits: number;
  /** How many loot steps ran inside it. */
  lootRuns: number;
  /** Items still worth taking in the containers seen there (null = never looked inside). */
  remaining: number | null;
  /** Item count of every container seen inside, by key: `remaining` is their sum. */
  containers: Record<string, number>;
  searchedOut: boolean;
  /** Every way in was locked, blocked or too high (an enter_building that found `no_entrance`). */
  allLocked: boolean;
  firstSeenAt: string;
  updatedAt: string;
  lastVisitAt?: string;
  note?: string;
}

export type ClueKind = "vehicle" | "tools" | "water" | "medical" | "weapons";

export interface LedgerClue {
  kind: ClueKind;
  x: number;
  y: number;
  z?: number;
  buildingDefId?: string;
  note: string;
  seenAt: string;
}

export interface SafehouseSupplies {
  food: number;
  drink: number;
  medical: number;
  weapons: number;
  clothing: number;
  other: number;
  containers: number;
  updatedAt: string;
}

interface LedgerFile {
  generation: number;
  buildings: LedgerBuilding[];
  clues: LedgerClue[];
  safehouse: SafehouseSupplies | null;
}

/** A second visit counts only after this long away: walking through the same door twice in a minute is one visit. */
export const VISIT_GAP_MS = 5 * 60_000;
export const MAX_CLUES = 40;
export const MAX_BUILDINGS = 400;

const CLUE_LABELS: Record<ClueKind, string> = { vehicle: "车", tools: "工具房/车库", water: "水源", medical: "医疗屋", weapons: "武器屋" };
export const clueLabel = (kind: ClueKind): string => CLUE_LABELS[kind];

const snap = (record: LedgerBuilding): string => JSON.stringify({ ...record, updatedAt: "" });

export class MapLedger {
  private buildings = new Map<string, LedgerBuilding>();
  private clueList: LedgerClue[] = [];
  private supplies: SafehouseSupplies | null = null;
  private stored = 0;
  private readonly file: string | null;
  private readonly generation: () => number;
  private readonly now: () => Date;

  constructor(options: { file: string | null; generation: () => number; now?: () => Date }) {
    this.file = options.file;
    this.generation = options.generation;
    this.now = options.now ?? (() => new Date());
    this.stored = this.generation();
    if (this.file && existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<LedgerFile>;
        if (parsed.generation === this.stored) {
          for (const record of parsed.buildings ?? []) if (typeof record?.id === "string") this.buildings.set(record.id, { ...record, containers: record.containers ?? {}, visits: record.visits ?? 0, lootRuns: record.lootRuns ?? 0, remaining: record.remaining ?? null, searchedOut: record.searchedOut === true, allLocked: record.allLocked === true });
          this.clueList = Array.isArray(parsed.clues) ? parsed.clues : [];
          this.supplies = parsed.safehouse ?? null;
        }
      } catch {
        // a damaged ledger is not worth stopping the daemon for: it starts empty and is rewritten on the next change
      }
    }
  }

  /** A new generation (a new life) wipes the ledger on first touch. */
  private fresh(): void {
    const current = this.generation();
    if (current === this.stored) return;
    this.stored = current;
    this.buildings.clear();
    this.clueList = [];
    this.supplies = null;
    this.persist();
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private touch(id: string, meta: { x?: number; y?: number } = {}): LedgerBuilding {
    this.fresh();
    let record = this.buildings.get(id);
    if (!record) {
      if (this.buildings.size >= MAX_BUILDINGS) {
        // the oldest untouched record makes room; a ledger of a life this long is not worth a bigger file
        const oldest = [...this.buildings.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
        if (oldest) this.buildings.delete(oldest.id);
      }
      record = { id, visits: 0, lootRuns: 0, remaining: null, containers: {}, searchedOut: false, allLocked: false, firstSeenAt: this.iso(), updatedAt: this.iso() };
      this.buildings.set(id, record);
    }
    if (meta.x !== undefined) record.x = Math.round(meta.x);
    if (meta.y !== undefined) record.y = Math.round(meta.y);
    return record;
  }

  // ---- what the character did and saw -------------------------------------------------------------------------------

  /** The character is inside this building now: one visit per spell (a second one only after {@link VISIT_GAP_MS} away). */
  visit(id: string, meta: { x?: number; y?: number } = {}): LedgerBuilding {
    const record = this.touch(id, meta);
    const before = snap(record);
    const last = record.lastVisitAt ? Date.parse(record.lastVisitAt) : Number.NEGATIVE_INFINITY;
    if (this.now().getTime() - last >= VISIT_GAP_MS) {
      record.visits += 1;
      record.lastVisitAt = this.iso();
    }
    // a way in was found after all
    record.allLocked = false;
    this.commit(record, before);
    return record;
  }

  /** A building the character has only seen from outside (it may be known with its position, and nothing else). */
  see(id: string, meta: { x?: number; y?: number } = {}): void {
    const known = this.buildings.has(id);
    const record = this.touch(id, meta);
    if (!known) this.persist();
  }

  /** Every container the character could look into in this building, with how many things worth taking each holds. */
  observeContainers(id: string, containers: ReadonlyArray<{ key: string; count: number }>): void {
    if (containers.length === 0) return;
    const record = this.touch(id);
    const before = snap(record);
    for (const container of containers) record.containers[container.key] = Math.max(0, Math.round(container.count));
    this.settle(record);
    this.commit(record, before);
  }

  /** A loot step ran in this building: what it took, and what that box still holds. */
  recordLoot(id: string, loot: { containerKey?: string; taken: number; left?: number }): void {
    const record = this.touch(id);
    record.lootRuns += 1;
    if (loot.containerKey !== undefined && loot.left !== undefined) record.containers[loot.containerKey] = Math.max(0, Math.round(loot.left));
    this.settle(record);
    record.updatedAt = this.iso();
    this.persist();
  }

  /** Persists a record only when something in it really changed (a look at the same room twice writes nothing). */
  private commit(record: LedgerBuilding, before: string): void {
    if (snap(record) === before) return;
    record.updatedAt = this.iso();
    this.persist();
  }

  /** Remaining things and the 已搜空 mark follow from the boxes seen: searched at least once (or three boxes seen, all empty) and nothing left. */
  private settle(record: LedgerBuilding): void {
    const counts = Object.values(record.containers);
    record.remaining = counts.length === 0 ? record.remaining : counts.reduce((sum, count) => sum + count, 0);
    if (record.remaining === 0 && (record.lootRuns >= 1 || counts.length >= 3)) record.searchedOut = true;
    else if ((record.remaining ?? 0) > 0) record.searchedOut = false;
  }

  /** The owner or the thinking layer says it is empty (or not). */
  markSearched(id: string, searched = true, note?: string): void {
    const record = this.touch(id);
    record.searchedOut = searched;
    if (searched) record.remaining = 0;
    if (note) record.note = note;
    record.updatedAt = this.iso();
    this.persist();
  }

  /** `enter_building` found no way in: every door locked or blocked, no window to climb. */
  markLocked(id: string, locked = true): void {
    const record = this.touch(id);
    record.allLocked = locked;
    record.updatedAt = this.iso();
    this.persist();
  }

  /** A high-value thing seen in passing. The same kind within a few tiles is one entry (a car that moved a metre is the same car). */
  noteClue(clue: Omit<LedgerClue, "seenAt">): boolean {
    this.fresh();
    const near = this.clueList.find((entry) => entry.kind === clue.kind && Math.abs(entry.x - clue.x) <= 4 && Math.abs(entry.y - clue.y) <= 4);
    if (near) {
      near.seenAt = this.iso();
      Object.assign(near, { note: clue.note });
      return false;
    }
    this.clueList.unshift({ ...clue, x: Math.round(clue.x), y: Math.round(clue.y), seenAt: this.iso() });
    if (this.clueList.length > MAX_CLUES) this.clueList.length = MAX_CLUES;
    this.persist();
    return true;
  }

  /** What the safehouse's boxes hold, as counted the last time the character stood in it. */
  noteSafehouse(supplies: Omit<SafehouseSupplies, "updatedAt">): void {
    this.fresh();
    this.supplies = { ...supplies, updatedAt: this.iso() };
    this.persist();
  }

  // ---- what the picture reads ---------------------------------------------------------------------------------------

  get(id: string): LedgerBuilding | undefined {
    this.fresh();
    return this.buildings.get(id);
  }

  /** `已搜空` / `全锁` / null: the mark the picture puts next to a building. */
  tag(id: string): "已搜空" | "全锁" | null {
    const record = this.get(id);
    if (!record) return null;
    if (record.searchedOut) return "已搜空";
    if (record.allLocked) return "全锁";
    return null;
  }

  list(): LedgerBuilding[] {
    this.fresh();
    return [...this.buildings.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  clues(): LedgerClue[] {
    this.fresh();
    return [...this.clueList];
  }

  safehouseSupplies(): SafehouseSupplies | null {
    this.fresh();
    return this.supplies;
  }

  /** Buildings worth going back to: seen or entered, not emptied, not a dead end. */
  openLeads(): LedgerBuilding[] {
    return this.list().filter((record) => !record.searchedOut && !record.allLocked);
  }

  summary(): { generation: number; buildings: number; visited: number; searchedOut: number; allLocked: number; clues: number } {
    this.fresh();
    const records = [...this.buildings.values()];
    return {
      generation: this.stored,
      buildings: records.length,
      visited: records.filter((record) => record.visits > 0).length,
      searchedOut: records.filter((record) => record.searchedOut).length,
      allLocked: records.filter((record) => record.allLocked).length,
      clues: this.clueList.length,
    };
  }

  private persist(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      const body: LedgerFile = { generation: this.stored, buildings: this.list(), clues: this.clueList, safehouse: this.supplies };
      writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
      renameSync(tmp, this.file);
    } catch {
      // a ledger that cannot be written still works in memory; the next change tries again
    }
  }
}
