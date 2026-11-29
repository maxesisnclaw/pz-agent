import type { GameItem, PlayerState, WorldContainer } from "./bridge-types";
import type { ExploredBuildings } from "./explored";
import { classifyItem, isApplianceContainer, isFuelContainer, isFloorContainer, isFood, isVehicleContainer, matchTreasure, matchWishlist } from "./items";
import type { ItemClass, Policy } from "./policy";
import { gameDayOf, inSafehouse } from "./world";

/**
 * One play shift as the stream pages report it: from the moment the character is in the game until the safe logout (or
 * a longer disconnect). Counted here: how long it lasted, houses emptied, what went into the base boxes (and which of
 * it is a highlight), how long the base food lasts, the latest decision and why the character left.
 */

/** Rough day of eating: used to turn calories in the base boxes into "enough for X days". */
export const KCAL_PER_DAY = 2000;
/** The bridge reports `hungerChange` as a fraction of the hunger bar; when no calories are given, a full bar counts as this many. */
export const KCAL_PER_FULL_HUNGER_BAR = 2000;
/** A short dropout does not end the shift. */
export const SHIFT_GRACE_MS = 3 * 60_000;
export const BASE_SCAN_INTERVAL_MS = 60_000;

/** One tile is about one metre in Project Zomboid; the stream pages quote distances in metres. */
export const METERS_PER_TILE = 1;
export const metersOf = (tiles: number): number => Math.round(tiles * METERS_PER_TILE);

export const ITEM_CLASS_LABELS: Record<ItemClass, string> = {
  food_perishable: "食物",
  food_dry: "食物",
  drink: "饮品",
  medical: "医疗",
  book: "书籍",
  tool_weapon: "工具武器",
  clothing: "衣物",
  misc: "杂物",
};

export interface StoredLine {
  /** Display name: the owner's own label for it when the treasure table or wishlist knows it. */
  name: string;
  itemClass: ItemClass;
  classLabel: string;
  highlight: boolean;
  /** Where the highlight comes from. */
  source: "treasure" | "wishlist" | null;
  count: number;
}

export interface ShiftSummary {
  /** `null` until the character has been in the game once. */
  startedAt: string | null;
  endedAt: string | null;
  active: boolean;
  aliveMs: number;
  /** Game days that went by during the shift (0 on the first day). */
  gameDaysElapsed: number;
  /** Game minutes that went by during the shift (day change and clock together), for `5 天 19 小时`. */
  gameMinutesElapsed: number;
  clearedHouses: number;
  /** Zombies this shift killed: total, plus how many of them solo (1–2 around) and while crowded (a third close). */
  kills: { total: number; solo: number; crowded: number };
  stored: { total: number; highlight: number; highlights: StoredLine[]; byClass: Array<{ label: string; count: number }> };
  baseFood: { days: number | null; kcal: number; scannedAt: string | null };
  logout: { reason: string; label: string; at: string } | null;
  lastKnown: { name: string | null; gameDay: number | null; clock: string | null };
}

interface ShiftRecord {
  startedAt: number;
  endedAt: number | null;
  startGameDay: number | null;
  startGameMinutes: number | null;
  stored: Map<string, StoredLine>;
  kills: { total: number; solo: number; crowded: number };
  /** Highest lifetime kill count the bridge reported, so a kill made outside a tracked fight still counts once. */
  reportedKills: number;
}

const clockOf = (gameTime: string): string | null => /\d{2}:\d{2}$/.exec(gameTime)?.[0] ?? null;

/** The storage class, except that fuel cans are tools in the report (the storage rules see any liquid as a drink). */
export function reportClassOf(item: GameItem, policy: Policy): ItemClass {
  if (/Petrol|Gas ?Can|Jerry ?Can/i.test(`${item.fullType} ${item.name}`)) return "tool_weapon";
  return classifyItem(item, policy.storageMap);
}

/** Why the character left, in plain words, from the engine's English reason. */
export function describeLogout(reason: string): string {
  if (/^desperate/i.test(reason)) return "角色受了重伤，僵尸贴身，已自动安全退服";
  if (/^control:\s*owner/i.test(reason)) return "你在控制台让角色安全退服";
  if (/^control:/i.test(reason)) return "按控制台的指令安全退服";
  const assistant = /^l2:\s*(.+)$/i.exec(reason);
  if (assistant) return `助手判断退服：${assistant[1]!.trim()}`;
  return "已安全退服";
}

/** Food worth counting as stock: not spoiled, not poisonous, not raw-and-dangerous. */
export function isEdibleStock(item: GameItem): boolean {
  const food = item.food;
  if (!food) return false;
  if (food.rotten || food.poison || food.tainted || food.burnt) return false;
  if (food.dangerousUncooked && !food.cooked) return false;
  return (food.calories ?? 0) > 0 || (food.hungerChange ?? 0) < 0;
}

export const kcalOf = (item: GameItem): number => {
  const food = item.food;
  if (!food) return 0;
  if ((food.calories ?? 0) > 0) return food.calories!;
  return Math.abs(food.hungerChange ?? 0) * KCAL_PER_FULL_HUNGER_BAR;
};

/** Edible calories sitting in the base boxes (floor piles, vehicles and appliances are not stock). */
export function baseFoodStock(containers: WorldContainer[], policy: Policy): { kcal: number; days: number } {
  let kcal = 0;
  for (const container of containers) {
    if (isFloorContainer(container) || isVehicleContainer(container) || isApplianceContainer(container, policy.hardSafety.forbiddenApplianceTypes)) continue;
    for (const item of container.items) if (isFood(item) && isEdibleStock(item)) kcal += kcalOf(item);
  }
  return { kcal: Math.round(kcal), days: Math.round((kcal / KCAL_PER_DAY) * 10) / 10 };
}

export class ShiftTracker {
  private shift: ShiftRecord | null = null;
  private offlineSince: number | null = null;
  private offlineByLogout = false;
  private lastName: string | null = null;
  private lastDay: number | null = null;
  private lastClock: string | null = null;
  private baseFood: { days: number; kcal: number; at: number } | null = null;
  private lastBaseScan = 0;
  private logout: { reason: string; at: number } | null = null;

  constructor(
    private readonly explored: ExploredBuildings | null = null,
    private readonly now: () => number = () => Date.now(),
    private readonly graceMs = SHIFT_GRACE_MS,
  ) {}

  /** The engine saw the game become playable or stop being playable. */
  onOnline(online: boolean, context: { loggedOut: boolean }): void {
    const at = this.now();
    if (online) {
      const resume = this.shift && !this.offlineByLogout && this.offlineSince !== null && at - this.offlineSince <= this.graceMs;
      if (resume) {
        this.shift!.endedAt = null;
      } else if (!this.shift || this.shift.endedAt !== null) {
        this.shift = { startedAt: at, endedAt: null, startGameDay: null, startGameMinutes: null, stored: new Map(), kills: { total: 0, solo: 0, crowded: 0 }, reportedKills: 0 };
        this.logout = null;
        this.baseFood = null;
        this.lastBaseScan = 0;
      }
      this.offlineSince = null;
      this.offlineByLogout = false;
      return;
    }
    if (this.offlineSince === null) this.offlineSince = at;
    this.offlineByLogout = this.offlineByLogout || context.loggedOut;
    if (this.shift && this.shift.endedAt === null) this.shift.endedAt = at;
  }

  /** Absolute game minutes of the last state seen (`day * 1440 + clock`), or null while unknown. */
  private gameMinutes(): number | null {
    const clock = /^(\d{1,2}):(\d{2})$/.exec(this.lastClock ?? "");
    if (this.lastDay === null || !clock) return null;
    return this.lastDay * 1440 + Number(clock[1]) * 60 + Number(clock[2]);
  }

  observeState(state: PlayerState): void {
    this.lastName = state.name;
    this.lastDay = gameDayOf(state);
    this.lastClock = clockOf(state.gameTime);
    // a new shift starts counting game time from the first state of this character (not from the last one of the previous life)
    if (this.shift && this.shift.startGameDay === null) this.shift.startGameDay = this.lastDay;
    if (this.shift && this.shift.startGameMinutes === null) this.shift.startGameMinutes = this.gameMinutes();
    if (state.zombieKills !== undefined) this.observeZombieKills(state.zombieKills);
  }

  /**
   * The character's lifetime kill count from the bridge. Kills this engine did not see as a fight result (a stomp the
   * game finished after the attack call returned, a kill before the fight skill started) are counted once, on the way up.
   */
  observeZombieKills(lifetime: number): void {
    if (!this.shift) return;
    if (lifetime > this.shift.reportedKills) {
      this.shift.kills.total += lifetime - this.shift.reportedKills;
      this.shift.reportedKills = lifetime;
    }
  }

  /** A kill a fight accounted for: solo (1–2 zombies around) or crowded (a third one already close). The total comes from
   *  the character's own lifetime counter (see {@link observeZombieKills}); these two split it by circumstance. */
  recordKill(kind: "solo" | "crowded"): void {
    if (!this.shift) return;
    if (kind === "solo") this.shift.kills.solo += 1;
    else this.shift.kills.crowded += 1;
  }

  /** A haul item went into a base box. */
  recordStored(item: GameItem, policy: Policy): void {
    if (!this.shift) return;
    const treasure = matchTreasure(item, policy.treasureFilter);
    const wish = treasure ? undefined : matchWishlist(item, policy.wishlist);
    const itemClass = reportClassOf(item, policy);
    const source = treasure ? "treasure" : wish ? "wishlist" : null;
    const name = treasure?.label ?? (wish ? (wish.label ?? item.name) : item.name);
    const key = `${item.fullType}|${name}`;
    const line = this.shift.stored.get(key);
    if (line) line.count += 1;
    else this.shift.stored.set(key, { name, itemClass, classLabel: ITEM_CLASS_LABELS[itemClass], highlight: source !== null, source, count: 1 });
  }

  /** The character is leaving through the game's own exit: the shift ends now, not when the menu finally shows. */
  recordLogout(reason: string): void {
    const at = this.now();
    this.logout = { reason, at };
    this.offlineByLogout = true;
    if (this.shift && this.shift.endedAt === null) this.shift.endedAt = at;
  }

  baseScanDue(): boolean {
    return this.shift !== null && this.shift.endedAt === null && this.now() - this.lastBaseScan >= BASE_SCAN_INTERVAL_MS;
  }

  /** Counts the food in the boxes around the character; call it only while the character stands in the safehouse. */
  recordBaseScan(containers: WorldContainer[], policy: Policy): void {
    this.lastBaseScan = this.now();
    if (containers.some((container) => container.itemsPending)) return; // contents not loaded yet: keep the older figure
    const stock = baseFoodStock(containers, policy);
    this.baseFood = { ...stock, at: this.now() };
  }

  /** Whether `state` is somewhere the base boxes can be read (the engine asks before scanning). */
  static canScanBase(state: PlayerState, policy: Policy): boolean {
    return inSafehouse(state, policy.safehouse);
  }

  summary(): ShiftSummary {
    const shift = this.shift;
    const at = this.now();
    const lines = shift ? [...shift.stored.values()] : [];
    const highlights = lines.filter((line) => line.highlight).sort((a, b) => b.count - a.count); // stable: equal counts keep the order they came in
    const startedAt = shift?.startedAt ?? null;
    const cleared = startedAt === null || !this.explored ? 0 : this.explored.list().filter((record) => record.status === "cleared" && Date.parse(record.updatedAt) >= startedAt).length;
    const byClass = new Map<string, number>();
    for (const line of lines) byClass.set(line.classLabel, (byClass.get(line.classLabel) ?? 0) + line.count);
    return {
      startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
      endedAt: shift?.endedAt != null ? new Date(shift.endedAt).toISOString() : null,
      active: shift !== null && shift.endedAt === null,
      aliveMs: shift ? Math.max(0, (shift.endedAt ?? at) - shift.startedAt) : 0,
      gameMinutesElapsed: shift && shift.startGameMinutes !== null && this.gameMinutes() !== null ? Math.max(0, this.gameMinutes()! - shift.startGameMinutes) : 0,
      gameDaysElapsed: shift && shift.startGameDay !== null && this.lastDay !== null ? Math.max(0, this.lastDay - shift.startGameDay) : 0,
      clearedHouses: cleared,
      kills: { total: shift?.kills.total ?? 0, solo: shift?.kills.solo ?? 0, crowded: shift?.kills.crowded ?? 0 },
      stored: { total: lines.reduce((sum, line) => sum + line.count, 0), highlight: highlights.reduce((sum, line) => sum + line.count, 0), highlights, byClass: [...byClass.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count) },
      baseFood: { days: this.baseFood ? this.baseFood.days : null, kcal: this.baseFood?.kcal ?? 0, scannedAt: this.baseFood ? new Date(this.baseFood.at).toISOString() : null },
      logout: this.logout ? { reason: this.logout.reason, label: describeLogout(this.logout.reason), at: new Date(this.logout.at).toISOString() } : null,
      lastKnown: { name: this.lastName, gameDay: this.lastDay, clock: this.lastClock },
    };
  }
}
