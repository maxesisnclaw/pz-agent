import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname } from "node:path";

export type ItemClass = "food_perishable" | "food_dry" | "drink" | "medical" | "book" | "tool_weapon" | "clothing" | "misc";

export const ITEM_CLASSES: readonly ItemClass[] = ["food_perishable", "food_dry", "drink", "medical", "book", "tool_weapon", "clothing", "misc"];

export interface Safehouse {
  name: string;
  x: number;
  y: number;
  z: number;
  /** Optional: the building the safehouse lives in; when set, "inside" means being in that building. */
  buildingId?: number | null;
  /**
   * `BuildingDef.getID()` of that building (bridge 0.4.2 decimal string). Unlike `buildingId` (an `IsoBuilding` handle
   * that the client hands out afresh every restart) this id is the map's own, so it is what "home" is compared against
   * whenever it is known; `buildingId` stays as the fallback for policy files written by older runtimes.
   */
  buildingDefId?: string | null;
  /** Tiles around (x, y) that count as "at the safehouse" when no buildingId is known. */
  radius: number;
}

/** Who made a change: the owner through the control surface, or the assistant (the L2 brain) on its own. */
export type Author = "user" | "assistant";

/** One resolved curfew window as the engine consumes it (see {@link activeCurfew}). */
export interface CurfewWindow {
  startHour: number;
  endHour: number;
  action: "shelter";
}

/** The curfew setting: an independent on/off switch plus the window, game hours, may wrap midnight. */
export interface CurfewSetting {
  enabled: boolean;
  startHour: number;
  endHour: number;
}

export type Focus = "scavenge" | "organize" | "rest";
export const FOCUS_VALUES: readonly Focus[] = ["scavenge", "organize", "rest"];

/** Watch "Life and Living" on a TV in the safehouse at 06/12/18 h during the first days. */
export interface TvSchedule {
  enabled: boolean;
  /** Last game day (1-based) on which the schedule runs. */
  untilDay: number;
  /** TV volume 0..1 (kept low so the noise does not carry). */
  volume: number;
  /** Channel name or frequency understood by the bridge's tv action. */
  channel: string;
}

/** The policy items the owner and the assistant share; each one can be locked against assistant edits. */
export const STRATEGY_FIELDS = ["focus", "scavengeRadius", "wishlist", "curfew", "tvSchedule", "noSmashGlass"] as const;
export type StrategyField = (typeof STRATEGY_FIELDS)[number];

export type StrategyLocks = Record<StrategyField, boolean>;

export interface ChangeMeta {
  updatedBy: Author;
  /** ISO timestamp of the last change. */
  updatedAt: string;
  /** Short Chinese reason, only ever set for assistant changes. */
  reason: string | null;
  /** What the assistant did, in a few Chinese words (e.g. "收窄"), for the line under the item. */
  verb?: string | null;
}

export type StrategyChangeMeta = Record<StrategyField, ChangeMeta>;

export interface StorageRoute {
  id: string;
  label: string;
  accepts: ItemClass[];
  /** Container `type` values (as reported by /containers) that serve this route. */
  containerTypes: string[];
  /** Pinned containers, tried before the type match. */
  containerKeys?: string[];
}

export interface StorageMap {
  routes: StorageRoute[];
  fallback: { label: string; containerTypes: string[]; containerKeys?: string[] };
  /** Regex sources; items matching one stay in a vehicle when unloading from it. */
  vehicleKeepBlacklist: string[];
  /** Regex sources; items matching one stay on the character when unloading the inventory. */
  carryKeepPatterns: string[];
  /** Regex source (matched on fullType and name) that marks shelf-stable food. */
  dryFoodPattern: string;
}

export interface WishlistEntry {
  id: string;
  /** Regex source (case-insensitive) matched against fullType and name; invalid regexes degrade to a literal match. */
  match: string;
  /** Keep at most this many matching items on the character when grabbing automatically. */
  maxCount: number;
  mode: "auto_grab" | "ask_l2";
  /** Who put the entry on the list; the control surface shows assistant entries highlighted. */
  addedBy: Author;
  /** Plain words the owner typed (the page shows these instead of the pattern). */
  label?: string;
}

export interface TreasureEntry {
  id: string;
  label: string;
  match: string;
}

export interface HardSafety {
  /** Never use a microwave; appliance containers are also excluded as unload targets. */
  banMicrowave: boolean;
  /** Anything that cooks must be switched off before the character leaves it. */
  stoveMustBeOff: boolean;
  forbiddenApplianceTypes: string[];
  autoLogout: {
    enabled: boolean;
    /** Body health (0..100) at or below which the character is "badly hurt" on its own. */
    bodyHealthBelow: number;
    /** Heavy bleeding: this many bleeding body parts … */
    bleedingPartsAtLeast: number;
    /** … together with body health at or below this also counts as badly hurt. */
    bleedingBodyHealthBelow: number;
    /** A zombie targeting the player this close counts as "no way out". */
    threatRadius: number;
  };
}

/** Stat levels (0..1) at which L0 eats / drinks on its own; the defaults are the game's moodle thresholds. */
export interface NeedsThresholds {
  hungerSoft: number;
  hungerUrgent: number;
  thirstSoft: number;
  thirstUrgent: number;
}

export interface Policy {
  version: number;
  needs: NeedsThresholds;
  safehouse: Safehouse | null;
  curfew: CurfewSetting;
  /** Current priority: scavenge (go out), organize (base chores only) or rest (stay in and recover). */
  focus: Focus;
  tvSchedule: TvSchedule;
  /** Never smash glass to get in. The bridge has no smash action at all; this records the owner's rule. */
  noSmashGlass: boolean;
  /** `true` = only the owner may change that item; the assistant's attempt is refused with `field_locked`. */
  locks: StrategyLocks;
  /** Who changed each strategy item last, when, and (for the assistant) why. */
  changeMeta: StrategyChangeMeta;
  /** Max tiles from the safehouse for autonomous scavenging. */
  scavengeRadius: number;
  /** Regex sources for items the scavenger leaves where they are (rubbish, paperwork). Wishlist and treasure hits override. */
  scavengeIgnore: string[];
  minZombieClearance: number;
  storageMap: StorageMap;
  wishlist: WishlistEntry[];
  treasureFilter: TreasureEntry[];
  hardSafety: HardSafety;
}

export const DEFAULT_SAFEHOUSE_RADIUS = 8;

const EPOCH = new Date(0).toISOString();
const initialMeta = (): ChangeMeta => ({ updatedBy: "user", updatedAt: EPOCH, reason: null });

export const DEFAULT_POLICY: Policy = {
  version: 1,
  needs: { hungerSoft: 0.15, hungerUrgent: 0.3, thirstSoft: 0.12, thirstUrgent: 0.25 },
  safehouse: null,
  curfew: { enabled: true, startHour: 20, endHour: 6 },
  focus: "scavenge",
  tvSchedule: { enabled: true, untilDay: 9, volume: 0.15, channel: "Life and Living" },
  noSmashGlass: true,
  locks: { focus: false, scavengeRadius: false, wishlist: false, curfew: true, tvSchedule: false, noSmashGlass: true },
  changeMeta: { focus: initialMeta(), scavengeRadius: initialMeta(), wishlist: initialMeta(), curfew: initialMeta(), tvSchedule: initialMeta(), noSmashGlass: initialMeta() },
  // 260 tiles covers every key landmark around one town (fire station, school, market, police, clinic, junkyard):
  // the search is no longer locked to the eighty tiles around the safehouse
  scavengeRadius: 260,
  scavengeIgnore: ["^Empty ", "Garbage", "Napkin", "Tissue", "Toilet ?Paper", "Flier", "Brochure", "Invitation", "^Letter", "ID ?Card", "Index ?Card"],
  minZombieClearance: 8,
  storageMap: {
    routes: [
      { id: "perishable", label: "易腐食物→冰箱", accepts: ["food_perishable"], containerTypes: ["fridge", "freezer"] },
      { id: "dry_food", label: "干粮→橱柜", accepts: ["food_dry", "drink"], containerTypes: ["cupboard", "counter", "shelves", "metal_shelves"] },
      { id: "medical", label: "医疗→医疗柜", accepts: ["medical"], containerTypes: ["medicine", "medicinecabinet", "medical"] },
      { id: "books", label: "书→书架", accepts: ["book"], containerTypes: ["bookshelf", "shelves"] },
      { id: "gear", label: "工具/武器→仓库", accepts: ["tool_weapon"], containerTypes: ["locker", "toolcabinet", "metal_shelves", "crate", "workbench"] },
    ],
    fallback: { label: "兜底杂物箱", containerTypes: ["crate", "wardrobe", "dresser", "locker", "smallbox", "metal_shelves", "shelves", "counter", "sidetable", "desk"] },
    vehicleKeepBlacklist: ["Wrench", "TireIron", "Jack", "Screwdriver", "Jumper", "Spare ?Tire", "Tyre", "CarBattery", "Jerry|PetrolCan|GasCan", "FirstAidKit"],
    carryKeepPatterns: ["KeyRing", "Watch", "Wallet", "IDcard", "Pager", "Bandage", "Painkiller", "WaterBottle|Water Bottle"],
    dryFoodPattern:
      "Canned|Tin|Bean|Cereal|Cracker|Granola|Chips|Biscuit|Cookie|Rice|Pasta|Flour|Sugar|Noodle|Peanut|Jerky|Candy|Chocolate|Dried|Powder|Spice|Salt|Pepper|Oil|Sauce|Ketchup|Mustard|Honey|Syrup|Jam|Crisps|Popcorn|Sweet|Marshmallow|Seed|Nut",
  },
  wishlist: [],
  treasureFilter: [
    { id: "sledgehammer", label: "大锤", match: "Sledge ?hammer" },
    { id: "generator_mag", label: "发电机操作杂志", match: "Generator.*Mag|Mag.*Generator|ElectronicsMag4" },
    { id: "fire_axe", label: "消防斧", match: "Fire ?Axe|AxeFire" },
    { id: "crowbar", label: "撬棍", match: "Crowbar" },
    { id: "big_bag", label: "大背包", match: "ALICE|BigHiking|Hiking ?Bag|Duffel" },
    { id: "suture", label: "缝合针", match: "Suture ?Needle" },
    { id: "car_key", label: "车钥匙", match: "CarKey|Car Key|VehicleKey" },
    { id: "gas_can", label: "汽油桶", match: "PetrolCan|GasCan|Gas ?Can|Jerry ?Can" },
  ],
  hardSafety: {
    banMicrowave: true,
    stoveMustBeOff: true,
    forbiddenApplianceTypes: ["microwave", "oven", "stove"],
    autoLogout: { enabled: true, bodyHealthBelow: 20, bleedingPartsAtLeast: 3, bleedingBodyHealthBelow: 65, threatRadius: 4 },
  },
};

export class PolicyError extends Error {
  constructor(readonly issues: string[]) {
    super(`invalid policy: ${issues.join("; ")}`);
    this.name = "PolicyError";
  }
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Object fields merge key by key, arrays and scalars replace, `null` replaces. */
export function mergePolicyPatch(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) return patch;
  const merged: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) merged[key] = key in base ? mergePolicyPatch(base[key], value) : value;
  return merged;
}

/** Validates a complete policy candidate; fills nothing in, so merge onto the current policy first. */
export function validatePolicy(candidate: unknown): Policy {
  const issues: string[] = [];
  if (!isObject(candidate)) throw new PolicyError(["policy must be an object"]);
  const c = candidate as unknown as Policy;
  const num = (value: unknown, path: string, min = -Infinity, max = Infinity) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) issues.push(`${path} must be a number in [${min}, ${max}]`);
  };
  const str = (value: unknown, path: string) => {
    if (typeof value !== "string" || value.length === 0) issues.push(`${path} must be a non-empty string`);
  };
  const strList = (value: unknown, path: string) => {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) issues.push(`${path} must be an array of strings`);
  };

  if (c.safehouse !== null) {
    if (!isObject(c.safehouse)) issues.push("safehouse must be an object or null");
    else {
      str(c.safehouse.name, "safehouse.name");
      num(c.safehouse.x, "safehouse.x");
      num(c.safehouse.y, "safehouse.y");
      num(c.safehouse.z, "safehouse.z", -8, 32);
      num(c.safehouse.radius, "safehouse.radius", 0.5, 200);
      // a decimal string, never a number: BuildingDef ids are longs and JSON numbers come back as doubles
      if (c.safehouse.buildingDefId !== undefined && c.safehouse.buildingDefId !== null && !/^\d+$/.test(String(c.safehouse.buildingDefId))) {
        issues.push("safehouse.buildingDefId must be a decimal string or null");
      }
    }
  }
  if (!isObject(c.curfew)) issues.push("curfew must be an object {enabled,startHour,endHour}");
  else {
    if (typeof c.curfew.enabled !== "boolean") issues.push("curfew.enabled must be true or false");
    num(c.curfew.startHour, "curfew.startHour", 0, 24);
    num(c.curfew.endHour, "curfew.endHour", 0, 24);
  }
  if (!FOCUS_VALUES.includes(c.focus)) issues.push(`focus must be one of ${FOCUS_VALUES.join(", ")}`);
  if (!isObject(c.tvSchedule)) issues.push("tvSchedule must be an object");
  else {
    if (typeof c.tvSchedule.enabled !== "boolean") issues.push("tvSchedule.enabled must be true or false");
    num(c.tvSchedule.untilDay, "tvSchedule.untilDay", 1, 3650);
    num(c.tvSchedule.volume, "tvSchedule.volume", 0, 1);
    str(c.tvSchedule.channel, "tvSchedule.channel");
  }
  if (typeof c.noSmashGlass !== "boolean") issues.push("noSmashGlass must be true or false");
  if (!isObject(c.locks)) issues.push("locks must be an object");
  else for (const field of STRATEGY_FIELDS) if (typeof c.locks[field] !== "boolean") issues.push(`locks.${field} must be true or false`);
  if (!isObject(c.changeMeta)) issues.push("changeMeta must be an object");
  else
    for (const field of STRATEGY_FIELDS) {
      const meta = c.changeMeta[field];
      if (!isObject(meta) || (meta.updatedBy !== "user" && meta.updatedBy !== "assistant") || typeof meta.updatedAt !== "string" || !(meta.reason === null || typeof meta.reason === "string")) issues.push(`changeMeta.${field} must be {updatedBy:"user"|"assistant", updatedAt:string, reason:string|null}`);
    }
  num(c.scavengeRadius, "scavengeRadius", 0, 1000);
  strList(c.scavengeIgnore, "scavengeIgnore");
  num(c.minZombieClearance, "minZombieClearance", 0, 200);
  num(c.version, "version", 0);
  if (!isObject(c.needs)) issues.push("needs must be an object");
  else for (const key of ["hungerSoft", "hungerUrgent", "thirstSoft", "thirstUrgent"] as const) num(c.needs[key], `needs.${key}`, 0, 1);

  const map = c.storageMap;
  if (!isObject(map)) issues.push("storageMap must be an object");
  else {
    if (!Array.isArray(map.routes)) issues.push("storageMap.routes must be an array");
    else
      map.routes.forEach((route, index) => {
        str(route?.id, `storageMap.routes[${index}].id`);
        strList(route?.containerTypes, `storageMap.routes[${index}].containerTypes`);
        if (!Array.isArray(route?.accepts) || route.accepts.some((cls) => !ITEM_CLASSES.includes(cls))) issues.push(`storageMap.routes[${index}].accepts must list item classes (${ITEM_CLASSES.join(",")})`);
        if (route?.containerKeys !== undefined) strList(route.containerKeys, `storageMap.routes[${index}].containerKeys`);
      });
    if (!isObject(map.fallback)) issues.push("storageMap.fallback must be an object");
    else strList(map.fallback.containerTypes, "storageMap.fallback.containerTypes");
    strList(map.vehicleKeepBlacklist, "storageMap.vehicleKeepBlacklist");
    strList(map.carryKeepPatterns, "storageMap.carryKeepPatterns");
    str(map.dryFoodPattern, "storageMap.dryFoodPattern");
  }

  if (!Array.isArray(c.wishlist)) issues.push("wishlist must be an array");
  else
    c.wishlist.forEach((entry, index) => {
      str(entry?.id, `wishlist[${index}].id`);
      str(entry?.match, `wishlist[${index}].match`);
      num(entry?.maxCount, `wishlist[${index}].maxCount`, 0, 10_000);
      if (entry?.mode !== "auto_grab" && entry?.mode !== "ask_l2") issues.push(`wishlist[${index}].mode must be auto_grab or ask_l2`);
      if (entry?.addedBy !== "user" && entry?.addedBy !== "assistant") issues.push(`wishlist[${index}].addedBy must be user or assistant`);
    });
  if (!Array.isArray(c.treasureFilter)) issues.push("treasureFilter must be an array");
  else
    c.treasureFilter.forEach((entry, index) => {
      str(entry?.id, `treasureFilter[${index}].id`);
      str(entry?.match, `treasureFilter[${index}].match`);
    });

  const safety = c.hardSafety;
  if (!isObject(safety)) issues.push("hardSafety must be an object");
  else {
    strList(safety.forbiddenApplianceTypes, "hardSafety.forbiddenApplianceTypes");
    if (!isObject(safety.autoLogout)) issues.push("hardSafety.autoLogout must be an object");
    else {
      num(safety.autoLogout.bodyHealthBelow, "hardSafety.autoLogout.bodyHealthBelow", 0, 100);
      num(safety.autoLogout.bleedingPartsAtLeast, "hardSafety.autoLogout.bleedingPartsAtLeast", 1, 30);
      num(safety.autoLogout.bleedingBodyHealthBelow, "hardSafety.autoLogout.bleedingBodyHealthBelow", 0, 100);
      num(safety.autoLogout.threatRadius, "hardSafety.autoLogout.threatRadius", 0, 100);
    }
  }
  if (issues.length) throw new PolicyError(issues);
  return candidate as unknown as Policy;
}

export interface PolicyChange {
  previous: Policy;
  next: Policy;
  changedKeys: string[];
  source: string;
  /** Who made the change; the strategy items it touched carry the same author in `next.changeMeta`. */
  by: Author;
}

export type PolicyListener = (change: PolicyChange) => void;

/** Bookkeeping keys never count as a change of their own. */
const SILENT_KEYS = new Set<string>(["version", "changeMeta"]);

function changedTopLevelKeys(previous: Policy, next: Policy): string[] {
  return (Object.keys(next) as Array<keyof Policy>).filter((key) => !SILENT_KEYS.has(key) && JSON.stringify(previous[key]) !== JSON.stringify(next[key]));
}

/** Compact, human-readable description of what changed, for the L2 `[POLICY_UPDATE]` event. */
export function describePolicyChange(change: PolicyChange): string {
  const parts = change.changedKeys.map((key) => `${key}=${JSON.stringify(change.next[key as keyof Policy])}`);
  const text = parts.join("; ");
  return `v${change.next.version} by ${change.source}: ${text.length > 700 ? `${text.slice(0, 700)}…` : text}`;
}

export const FOCUS_LABELS: Record<Focus, string> = { scavenge: "出门搜刮", organize: "基地整理", rest: "在家休息" };

/** What an assistant edit of one strategy item amounted to, in a few Chinese words. */
export function strategyVerb(field: StrategyField, previous: Policy, next: Policy): string {
  switch (field) {
    case "focus":
      return `把重心改成${FOCUS_LABELS[next.focus]}`;
    case "scavengeRadius":
      return next.scavengeRadius < previous.scavengeRadius ? "收窄" : "放宽";
    case "wishlist": {
      const before = new Set(previous.wishlist.map((entry) => entry.id));
      const added = next.wishlist.filter((entry) => !before.has(entry.id)).length;
      const kept = new Set(next.wishlist.map((entry) => entry.id));
      const removed = previous.wishlist.filter((entry) => !kept.has(entry.id)).length;
      return added > 0 && removed === 0 ? "添加心愿" : removed > 0 && added === 0 ? "删减心愿" : "调整心愿单";
    }
    case "curfew":
      return "调整宵禁";
    case "tvSchedule":
      return next.tvSchedule.enabled ? "开启看电视" : "关掉看电视";
    case "noSmashGlass":
      return "调整砸玻璃限制";
  }
}

/** The assistant tried to change strategy items the owner has locked. Nothing was changed. */
export class FieldLockedError extends Error {
  constructor(readonly fields: StrategyField[]) {
    super(`field_locked: ${fields.join(", ")}`);
    this.name = "FieldLockedError";
  }
}

export interface UpdateOptions {
  /** Defaults to `assistant` for source `l2`, `user` for everything else. */
  by?: Author;
  /** Short Chinese reason, stored with the change when the assistant makes it. */
  reason?: string;
}

/**
 * Brings older or hand-written policy documents into the current shape before validation: a legacy `curfew` array
 * becomes the single curfew setting, and wishlist entries without an author belong to the owner (or to the author of
 * the patch that carried them).
 */
export function normalizePolicyInput(input: unknown, defaultAuthor: Author = "user"): unknown {
  if (!isObject(input)) return input;
  const out: Json = { ...input };
  if (Array.isArray(out.curfew)) {
    const first = out.curfew[0] as Partial<CurfewWindow> | undefined;
    out.curfew = first ? { enabled: true, startHour: first.startHour, endHour: first.endHour } : { enabled: false };
  }
  if (Array.isArray(out.wishlist)) out.wishlist = out.wishlist.map((entry) => (isObject(entry) && entry.addedBy === undefined ? { ...entry, addedBy: defaultAuthor } : entry));
  return out;
}

/**
 * Holds the live policy. Every accepted change is persisted to policy.json right away and pushed to listeners;
 * edits made to the file by hand are picked up through a file watcher.
 */
export class PolicyStore {
  private current: Policy;
  private readonly listeners = new Set<PolicyListener>();
  private watcher: FSWatcher | null = null;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWrittenText = "";

  constructor(
    private readonly filePath: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.current = structuredClone(DEFAULT_POLICY);
    if (filePath && existsSync(filePath)) {
      const text = readFileSync(filePath, "utf8");
      this.current = validatePolicy(mergePolicyPatch(DEFAULT_POLICY, normalizePolicyInput(JSON.parse(text))));
      this.lastWrittenText = text;
    } else if (filePath) {
      this.persist();
    }
  }

  get(): Policy {
    return this.current;
  }

  onChange(listener: PolicyListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Merge a partial policy onto the live one. Throws PolicyError (and changes nothing) when the result is invalid.
   * An assistant edit may only touch strategy items, and never one that is locked (FieldLockedError, nothing changed).
   */
  update(patch: unknown, source = "api", options: UpdateOptions = {}): PolicyChange {
    if (!isObject(patch)) throw new PolicyError(["patch must be an object"]);
    const by: Author = options.by ?? (source === "l2" ? "assistant" : "user");
    const { version: _ignored, ...rest } = normalizePolicyInput(patch, by) as Json;
    if (isObject(rest.safehouse) && !this.current.safehouse && rest.safehouse.radius === undefined) rest.safehouse = { ...rest.safehouse, radius: DEFAULT_SAFEHOUSE_RADIUS };
    if (by === "assistant") this.assertAssistantMayWrite(rest);
    const merged = mergePolicyPatch(this.current, rest) as Policy;
    const next = this.withMeta(validatePolicy({ ...merged, version: this.current.version + 1 }), rest, by, options.reason);
    return this.commit(next, source, by);
  }

  /** Replace the whole policy (missing keys fall back to defaults). */
  replace(policy: unknown, source = "api"): PolicyChange {
    const base = isObject(policy) ? normalizePolicyInput(policy) : {};
    const next = validatePolicy({ ...(mergePolicyPatch(DEFAULT_POLICY, base) as Policy), version: this.current.version + 1 });
    return this.commit(next, source, "user");
  }

  /** Lock or unlock single strategy items (an owner action, so it is never itself subject to locks). */
  setLocks(locks: Partial<Record<StrategyField, boolean>>, source = "control"): PolicyChange {
    for (const [field, value] of Object.entries(locks)) {
      if (!(STRATEGY_FIELDS as readonly string[]).includes(field)) throw new PolicyError([`unknown strategy field: ${field}`]);
      if (typeof value !== "boolean") throw new PolicyError([`locks.${field} must be true or false`]);
    }
    return this.update({ locks }, source, { by: "user" });
  }

  /**
   * The assistant's edit of strategy items, with the short reason the owner will read. Locked items are refused as a
   * whole: FieldLockedError and the policy stays exactly as it was.
   */
  updateStrategy(patch: Partial<Pick<Policy, StrategyField>>, reason: string): PolicyChange {
    return this.update(patch, "l2", { by: "assistant", reason });
  }

  private assertAssistantMayWrite(patch: Json): void {
    const foreign = Object.keys(patch).filter((key) => !(STRATEGY_FIELDS as readonly string[]).includes(key));
    if (foreign.length > 0) throw new PolicyError([`the assistant may only change strategy items (${STRATEGY_FIELDS.join(", ")}); not: ${foreign.join(", ")}`]);
    const locked = (STRATEGY_FIELDS as readonly StrategyField[]).filter((field) => field in patch && this.current.locks[field] && JSON.stringify(mergePolicyPatch(this.current[field], patch[field])) !== JSON.stringify(this.current[field]));
    if (locked.length > 0) throw new FieldLockedError(locked);
  }

  /** Stamps who/when/why on every strategy item the patch actually changed. */
  private withMeta(next: Policy, patch: Json, by: Author, reason?: string): Policy {
    if ("changeMeta" in patch) return next;
    const touched = (STRATEGY_FIELDS as readonly StrategyField[]).filter((field) => JSON.stringify(this.current[field]) !== JSON.stringify(next[field]));
    if (touched.length === 0) return next;
    const stamp = this.now().toISOString();
    const changeMeta = { ...next.changeMeta };
    for (const field of touched) changeMeta[field] = { updatedBy: by, updatedAt: stamp, reason: by === "assistant" ? (reason ?? null) : null, verb: by === "assistant" ? strategyVerb(field, this.current, next) : null };
    return { ...next, changeMeta };
  }

  private commit(next: Policy, source: string, by: Author): PolicyChange {
    const change: PolicyChange = { previous: this.current, next, changedKeys: changedTopLevelKeys(this.current, next), source, by };
    this.current = next;
    this.persist();
    for (const listener of this.listeners) listener(change);
    return change;
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const text = `${JSON.stringify(this.current, null, 2)}\n`;
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, this.filePath);
    this.lastWrittenText = text;
  }

  /** Reload when someone edits policy.json by hand. Invalid edits are ignored and reported through onError. */
  watchFile(onError: (error: Error) => void = () => {}): void {
    if (!this.filePath || this.watcher) return;
    const file = this.filePath;
    this.watcher = watch(dirname(file), (_event, name) => {
      if (name !== "policy.json") return;
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => {
        try {
          const text = readFileSync(file, "utf8");
          if (text === this.lastWrittenText) return;
          this.lastWrittenText = text;
          const next = validatePolicy({ ...(mergePolicyPatch(DEFAULT_POLICY, normalizePolicyInput(JSON.parse(text))) as Policy), version: this.current.version + 1 });
          this.commit(next, "file", "user");
        } catch (error) {
          onError(error as Error);
        }
      }, 150);
    });
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
  }
}

/** Is `hour` (0..24) inside the window? Windows may wrap midnight (20 → 6). */
export function hourInWindow(hour: number, window: Pick<CurfewWindow, "startHour" | "endHour">): boolean {
  const { startHour, endHour } = window;
  if (startHour === endHour) return false;
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

/** The curfew window in force at `hour`, or null when the curfew is switched off or `hour` is outside the window. */
export function activeCurfew(policy: Policy, hour: number): CurfewWindow | null {
  const { enabled, startHour, endHour } = policy.curfew;
  return enabled && hourInWindow(hour, { startHour, endHour }) ? { startHour, endHour, action: "shelter" } : null;
}
