import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** `unvisited` is the implicit default; the others are recorded in explored-buildings.json. */
export type BuildingStatus = "unvisited" | "cleared" | "skipped_danger" | "locked_all";

export const BUILDING_STATUSES: readonly BuildingStatus[] = ["unvisited", "cleared", "skipped_danger", "locked_all"];

export interface BuildingRecord {
  /** `BuildingDef` id of the bridge (map-stable). */
  id: number;
  status: BuildingStatus;
  /** ISO time of the last status change. */
  updatedAt: string;
  x?: number;
  y?: number;
  /** Short Chinese note: why it got this status. */
  note?: string;
}

/** A building left because of zombies is looked at again after this long. */
export const DANGER_RETRY_MS = 30 * 60_000;

/** The ledger of which buildings the assistant has already been through; persisted so a restart keeps the picture. */
export class ExploredBuildings {
  private records = new Map<number, BuildingRecord>();

  constructor(
    private readonly filePath: string | null = null,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { buildings?: BuildingRecord[] };
        for (const record of parsed.buildings ?? []) if (BUILDING_STATUSES.includes(record.status)) this.records.set(record.id, record);
      } catch {
        // a damaged ledger is not worth stopping the daemon for; it starts empty and is rewritten on the next change
      }
    }
  }

  statusOf(id: number): BuildingStatus {
    return this.records.get(id)?.status ?? "unvisited";
  }

  get(id: number): BuildingRecord | undefined {
    return this.records.get(id);
  }

  set(id: number, status: BuildingStatus, meta: { x?: number; y?: number; note?: string } = {}): BuildingRecord {
    const record: BuildingRecord = { id, status, updatedAt: this.now().toISOString(), ...meta };
    if (status === "unvisited") this.records.delete(id);
    else this.records.set(id, record);
    this.persist();
    return record;
  }

  /** Should the scavenger consider this building now? Cleared and fully locked ones never; dangerous ones after a pause. */
  eligible(id: number, nowMs = this.now().getTime()): boolean {
    const record = this.records.get(id);
    if (!record) return true;
    if (record.status === "skipped_danger") return nowMs - Date.parse(record.updatedAt) >= DANGER_RETRY_MS;
    return record.status === "unvisited";
  }

  list(): BuildingRecord[] {
    return [...this.records.values()].sort((a, b) => a.id - b.id);
  }

  summary(): Record<BuildingStatus, number> {
    const counts: Record<BuildingStatus, number> = { unvisited: 0, cleared: 0, skipped_danger: 0, locked_all: 0 };
    for (const record of this.records.values()) counts[record.status] += 1;
    return counts;
  }

  /** Forget everything (owner request). */
  clear(): void {
    this.records.clear();
    this.persist();
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ buildings: this.list() }, null, 2)}\n`, "utf8");
    renameSync(tmp, this.filePath);
  }
}
