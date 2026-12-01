/**
 * Safe-state prefetch of the game's own right-click menus, so the thinking layer can see everything the character can do and
 * write it as `#number` in ONE model call (no `discover_interactions` round trip).
 *
 * Where it runs: only when the character is safe (see `isSafeForPrefetch` in situation.ts). It reads
 *   1. the menu of one representative of every kind of carried / worn thing — grouped by `(fullType, worn, wet, sealed, empty)`,
 *      at most `MAX_ITEM_CLASSES` groups —,
 *   2. the world menu of the functional furniture around (water, stove, light, fireplace, washer, television, bed; at most
 *      `MAX_FIXTURE_TARGETS`, merged by tile),
 *   3. the recipes the character can make right now (`/craft/recipes?scope=canPerform&limit=15`),
 * and gives every usable entry a short number `#1`, `#2`, … for this one picture.
 *
 * What it costs the game: one small menu build per request (`/interact/options`, 2–17 ms on the game thread, nothing in between),
 * the requests are spread one per frame (`paceMs`) and stop after `budgetMs`, so a frame is never asked for more than one menu.
 */

import { BridgeError } from "./bridge-client";
import type { BedEntry, BridgeApi, CraftRecipeEntry, FixtureEntry, GameItem, InteractNeeds, InteractTarget, TvEntry } from "./bridge-types";
import { isPrescriptionGlasses, isSafeFood } from "./items";
import { refLabel, shortFn, shortRefOptions, type ListedOption } from "./interact-view";
import type { InteractionRef } from "./plan-dag";

export const MAX_ITEM_CLASSES = 12;
export const MAX_FIXTURE_TARGETS = 6;
export const MAX_OPTIONS_PER_TARGET = 6;
export const MAX_REFS = 80;
export const MAX_RECIPES = 15;
/** Whole prefetch stops asking for more menus after this long (the slowest real run so far: 18 menus in 0.3 s). */
export const PREFETCH_BUDGET_MS = 2_500;
/** One menu request per frame at 60 fps. */
export const PREFETCH_PACE_MS = 16;
/** A carried garment wetter than this (0..100) is damp. */
export const DAMP_WETNESS = 10;
/** Furniture farther than this is not worth a menu (the character would have to walk). */
const FIXTURE_REACH = 10;
const BED_REACH = 8;

export interface RefEntry {
  ref: string;
  label: string;
  needs?: InteractNeeds;
  kind?: "panel" | "destructive";
}

export interface ItemGroup {
  key: string;
  first: GameItem;
  ids: number[];
  worn: boolean;
  wet: boolean;
  sealed: boolean;
  empty: boolean;
  rank: number;
}

export interface PrefetchedItemGroup extends ItemGroup {
  refs: RefEntry[];
}

export interface FixtureTarget {
  /** `water`, `stove`, `light_switch`, … or `tv` / `bed` for the two that come from their own endpoints. */
  kind: string;
  name: string;
  x: number;
  y: number;
  z: number;
  distance: number;
  state?: string;
  /** Beds only: 0 good, 1 average, 2 bad (what the sleep quality is read from). */
  quality?: number;
}

export interface PrefetchedFixture extends FixtureTarget {
  refs: RefEntry[];
}

export interface PrefetchStats {
  /** Why nothing was read (`combat`, `cursor`, `asleep`, `paused`, `off`, …); null when it ran. */
  skipped: string | null;
  /** Wall time of the whole prefetch, ms. */
  ms: number;
  /** Menu requests sent. */
  calls: number;
  failures: number;
  /** What the game's main thread spent building menus, ms: the sum and the slowest single one. */
  menuMsTotal: number;
  menuMsMax: number;
  itemClasses: number;
  fixtures: number;
  recipes: number;
  refs: number;
  /** The budget ran out before every target was read. */
  truncated: boolean;
}

export interface PrefetchResult {
  items: PrefetchedItemGroup[];
  /** Carried things that did not get a menu read (past the class cap or the time budget). */
  unreadItems: GameItem[];
  fixtures: PrefetchedFixture[];
  unreadFixtures: FixtureTarget[];
  recipes: CraftRecipeEntry[];
  interactions: Map<string, InteractionRef>;
  stats: PrefetchStats;
}

export interface PrefetchInput {
  items: GameItem[];
  fixtures: FixtureEntry[];
  tvs: TvEntry[];
  beds: BedEntry[];
}

export interface PrefetchOptions {
  maxItemClasses?: number;
  maxFixtures?: number;
  paceMs?: number;
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Entries whose own word says too little on the screen ("设备选项" is the television's panel; the stove's "设置" is its dial). */
const ENTRY_LABEL_OVERRIDES: Record<string, string> = { openTvPanel: "看电视", onStoveSetting: "调烤箱旋钮" };

export const emptyStats = (skipped: string | null): PrefetchStats => ({ skipped, ms: 0, calls: 0, failures: 0, menuMsTotal: 0, menuMsMax: 0, itemClasses: 0, fixtures: 0, recipes: 0, refs: 0, truncated: false });

export function skippedPrefetch(reason: string): PrefetchResult {
  return { items: [], unreadItems: [], fixtures: [], unreadFixtures: [], recipes: [], interactions: new Map(), stats: emptyStats(reason) };
}

/** What a carried thing is for decides how soon it is read: food and drink first, worn things last. */
export function itemRank(item: GameItem): number {
  if (item.equipped) return (item.clothing?.wetness ?? 0) > DAMP_WETNESS ? 1 : 6;
  if (item.food || item.fluid || item.medical) return 0;
  if (item.clothing?.bodyLocation || item.bag?.canBeEquipped) return 0;
  if (item.weapon && !item.weapon.ranged) return 1;
  if (item.book || item.category === "Literature") return 1;
  if ((item.clothing?.wetness ?? 0) > DAMP_WETNESS) return 0;
  if (item.drainable || item.category === "Tool" || item.category === "Electronics") return 2;
  return 4;
}

const isEmptyContainer = (item: GameItem): boolean => item.fluid !== undefined && (item.fluid.amount ?? 0) <= 0.001;

/** One group per `(fullType, worn, wet, sealed, empty)`: the menu of one stands for all of them. Ordered by rank, then as they come. */
export function groupItems(items: GameItem[]): ItemGroup[] {
  const groups = new Map<string, ItemGroup>();
  for (const item of items) {
    const wet = (item.clothing?.wetness ?? 0) > DAMP_WETNESS;
    const sealed = item.food?.sealed === true;
    const empty = isEmptyContainer(item);
    const key = [item.fullType, item.equipped ? "worn" : "carried", wet ? "wet" : "dry", sealed ? "sealed" : "open", empty ? "empty" : "filled"].join("|");
    const group = groups.get(key);
    if (group) group.ids.push(item.id);
    else groups.set(key, { key, first: item, ids: [item.id], worn: item.equipped, wet, sealed, empty, rank: itemRank(item) });
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank);
}

/** The order the kinds of furniture are read in, one of each first: a kitchen of three sinks does not hide the light switch and the bed. */
const FIXTURE_KIND_ORDER = ["water", "stove", "light_switch", "tv", "bed", "washer", "fireplace", "dryer", "generator"];
const BED_QUALITY: Record<string, number> = { goodBed: 0, averageBed: 1, badBed: 2 };
/** The owner's rule is no microwave at all: its menu is never even read. A toilet is not a place to drink or fill a bottle. */
const MICROWAVE_NAME = /微波|microwave/i;
const TOILET_NAME = /马桶|厕|toilet/i;

/** Furniture, televisions and beds as one list of squares: merged by tile, one of each kind first, at most `limit` read. */
export function fixtureTargets(input: Pick<PrefetchInput, "fixtures" | "tvs" | "beds">, limit = MAX_FIXTURE_TARGETS): { read: FixtureTarget[]; rest: FixtureTarget[] } {
  const all: FixtureTarget[] = [
    ...input.fixtures
      .filter((fixture) => fixture.distance <= FIXTURE_REACH && !MICROWAVE_NAME.test(fixture.name) && !(fixture.kind === "water" && TOILET_NAME.test(fixture.name)))
      .map((fixture) => ({ kind: fixture.kind, name: fixture.name, x: fixture.x, y: fixture.y, z: fixture.z, distance: fixture.distance, state: fixture.state })),
    ...input.tvs.filter((tv) => tv.distance <= FIXTURE_REACH).map((tv) => ({ kind: "tv", name: tv.name?.trim() || "电视", x: tv.x, y: tv.y, z: tv.z, distance: tv.distance, state: tv.on ? "开着" : tv.powered ? "关着" : "没电" })),
    ...input.beds.filter((bed) => bed.distance <= BED_REACH).map((bed) => ({ kind: "bed", name: bed.name?.trim() || "床", x: bed.x, y: bed.y, z: bed.z, distance: bed.distance, quality: BED_QUALITY[bed.bedType] ?? 3 })),
  ];
  const seen = new Set<string>();
  const merged: FixtureTarget[] = [];
  for (const target of all) {
    const tile = `${Math.floor(target.x)},${Math.floor(target.y)},${target.z}`;
    if (seen.has(tile)) continue;
    seen.add(tile);
    merged.push({ ...target, x: Math.floor(target.x), y: Math.floor(target.y) });
  }
  const kindRank = (kind: string): number => {
    const index = FIXTURE_KIND_ORDER.indexOf(kind);
    return index < 0 ? FIXTURE_KIND_ORDER.length : index;
  };
  // nearest first inside a kind; for beds the best one first (a real bed before a chair that the map also calls a bed)
  const within = (a: FixtureTarget, b: FixtureTarget): number => (a.quality ?? 0) - (b.quality ?? 0) || a.distance - b.distance;
  const byKind = new Map<string, FixtureTarget[]>();
  for (const target of merged.sort(within)) byKind.set(target.kind, [...(byKind.get(target.kind) ?? []), target]);
  const kinds = [...byKind.keys()].sort((a, b) => kindRank(a) - kindRank(b));
  const ordered: FixtureTarget[] = [];
  for (let round = 0; ordered.length < merged.length; round++) {
    for (const kind of kinds) {
      const target = byKind.get(kind)?.[round];
      if (target) ordered.push(target);
    }
  }
  return { read: ordered.slice(0, limit), rest: ordered.slice(limit) };
}
/** Recipes that break something for real (the owner's rule: no smashed glass). */
const DESTRUCTIVE_RECIPE = /^(BreakGlass|Smash|Dismantle|Demolish|Destroy|Disassemble)/i;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The fixed-sized picture of one target's options: numbered later, when every target is known. */
function refOptionsOf(options: ListedOption[], limit: number): ListedOption[] {
  // two entries with the same word (two "开启" in one square) are told apart by the submenu they sit in
  const words = new Map<string, number>();
  for (const entry of options) words.set(entry.leaf ?? entry.label, (words.get(entry.leaf ?? entry.label) ?? 0) + 1);
  return options.slice(0, limit).map((entry) => ((words.get(entry.leaf ?? entry.label) ?? 0) > 1 ? { ...entry, leaf: entry.label } : entry));
}

export async function prefetchNative(bridge: BridgeApi, input: PrefetchInput, options: PrefetchOptions = {}): Promise<PrefetchResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const pace = options.paceMs ?? PREFETCH_PACE_MS;
  const budget = options.budgetMs ?? PREFETCH_BUDGET_MS;
  const started = now();
  const stats = emptyStats(null);
  const interactions = new Map<string, InteractionRef>();
  let counter = 0;
  /** A world menu lists the objects around the clicked square too: the same sink on two neighbouring squares is offered once. */
  const seenWorldEntries = new Set<string>();
  const assign = (target: InteractTarget, listed: ListedOption[]): RefEntry[] => {
    const refs: RefEntry[] = [];
    const entries =
      target.kind === "world"
        ? listed.filter((entry) => {
            const key = `${entry.label}|${shortFn(entry.fn)}`;
            if (!entry.label.includes(" > ")) return true;
            if (seenWorldEntries.has(key)) return false;
            seenWorldEntries.add(key);
            return true;
          })
        : listed;
    // a square with two objects on it (a chair and a light switch) keeps each entry's object in front of it
    const headers = new Set(entries.filter((entry) => entry.label.includes(" > ")).map((entry) => entry.label.split(" > ")[0]));
    const keepHeader = target.kind === "world" && headers.size > 1;
    for (const entry of entries) {
      if (counter >= MAX_REFS) break;
      counter += 1;
      const ref = `#${counter}`;
      // what the viewer and the thinking layer read: the game's own words, without the object's name in front
      const label = ENTRY_LABEL_OVERRIDES[shortFn(entry.fn)] ?? (keepHeader ? refLabel(entry.label, "item") : refLabel(entry.label, target.kind));
      interactions.set(ref, { target, path: entry.path, fn: entry.fn, label, class: entry.needs === "confirm" ? "needs_input" : entry.kind ?? "direct", ...(entry.needs ? { needs: entry.needs } : {}) });
      refs.push({ ref, label, ...(entry.needs ? { needs: entry.needs } : {}), ...(entry.kind ? { kind: entry.kind } : {}) });
    }
    return refs;
  };

  const groups = groupItems(input.items);
  const itemGroups = groups.slice(0, options.maxItemClasses ?? MAX_ITEM_CLASSES);
  const fixtures = fixtureTargets(input, options.maxFixtures ?? MAX_FIXTURE_TARGETS);

  let aborted: string | null = null;
  // the pause between menus only matters after a menu the game really built: a refused request cost it nothing
  let paceNext = false;
  /** Reads one menu; null when it could not be read (the whole run stops for a paused game or a menu somebody else is using). */
  const readMenu = async (target: InteractTarget, item?: { weapon?: boolean; tool?: boolean; foodUnsafe?: boolean }): Promise<ListedOption[] | null> => {
    if (aborted) return null;
    if (now() - started > budget) {
      stats.truncated = true;
      return null;
    }
    if (paceNext && pace > 0) await sleep(pace);
    paceNext = false;
    stats.calls += 1;
    try {
      const reply = await bridge.interactOptions({ target, maxDepth: 3, includeUnavailable: false });
      paceNext = true;
      stats.menuMsTotal += reply.ms ?? 0;
      stats.menuMsMax = Math.max(stats.menuMsMax, reply.ms ?? 0);
      return refOptionsOf(shortRefOptions(reply.options, item), MAX_OPTIONS_PER_TARGET);
    } catch (error) {
      const code = error instanceof BridgeError && error.kind === "http" ? error.code ?? "http_error" : null;
      if (code === "game_paused" || code === "menu_busy") aborted = code === "game_paused" ? "paused" : "menu_busy";
      else stats.failures += 1;
      if (error instanceof BridgeError && error.notInGame) aborted = "not_in_game";
      return null;
    }
  };

  const readItems: PrefetchedItemGroup[] = [];
  const unreadItems: GameItem[] = groups.slice(itemGroups.length).flatMap((group) => input.items.filter((item) => group.ids.includes(item.id)));
  for (const group of itemGroups) {
    const menu = await readMenu({ kind: "item", itemId: group.first.id }, { weapon: group.first.weapon !== undefined && !group.first.weapon.ranged, tool: group.first.category === "Tool", foodUnsafe: group.first.food !== undefined && !isSafeFood(group.first) });
    if (menu === null) {
      unreadItems.push(...input.items.filter((item) => group.ids.includes(item.id)));
      continue;
    }
    // prescription glasses in the pack are not offered to put on (they blur a character who is not short-sighted); taking them off stays
    const shown = isPrescriptionGlasses(group.first) && !group.first.equipped ? menu.filter((entry) => !/onWearItems/i.test(entry.fn)) : menu;
    readItems.push({ ...group, refs: assign({ kind: "item", itemId: group.first.id }, shown) });
  }

  const readFixtures: PrefetchedFixture[] = [];
  const unreadFixtures: FixtureTarget[] = [...fixtures.rest];
  for (const fixture of fixtures.read) {
    const target: InteractTarget = { kind: "world", x: fixture.x, y: fixture.y, z: fixture.z };
    const menu = await readMenu(target);
    if (menu === null) {
      unreadFixtures.push(fixture);
      continue;
    }
    readFixtures.push({ ...fixture, refs: assign(target, menu) });
  }

  let recipes: CraftRecipeEntry[] = [];
  if (!aborted) {
    try {
      recipes = (await bridge.craftRecipes("canPerform", MAX_RECIPES)).recipes.filter((recipe) => !DESTRUCTIVE_RECIPE.test(recipe.name)).slice(0, MAX_RECIPES);
    } catch {
      recipes = [];
    }
  }

  stats.ms = now() - started;
  stats.itemClasses = readItems.length;
  stats.fixtures = readFixtures.length;
  stats.recipes = recipes.length;
  stats.refs = interactions.size;
  if (aborted) stats.skipped = aborted;
  return { items: readItems, unreadItems, fixtures: readFixtures, unreadFixtures, recipes, interactions, stats };
}
