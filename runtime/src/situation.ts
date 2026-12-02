/**
 * The one picture the thinking layer (and a person reading the log) is handed: what the character can see and touch
 * right now, in a compact, honest form.
 *
 * Everything comes from the bridge's own endpoints (`/state`, `/inventory`, `/nearby/doors`, `/containers`,
 * `/nearby/beds`, `/nearby/buildings`, `/nearby/tvs`). The text is deliberately short: vitals on one line, wounds on one,
 * zombies split into "a swing could reach it", "it is hunting me" and "there is a wall between us", then the exact keys
 * of the openings, boxes, beds and televisions around. Those keys are the only ones a plan may use, so they are also
 * returned as `knownKeys` for the plan validator.
 */

import type { BridgeApi, BuildingEntry, DoorEntry, FencesReply, FixtureEntry, GameItem, PlayerState, SectorsReply, TopologyReply, WorldContainer, ZombieSighting } from "./bridge-types";
import { EVENT_LABELS, planView, type CompiledPlan, type InteractionRef, type PlanProgress, type WhileThinkingAction, WHILE_THINKING_LABELS } from "./plan-dag";
import { prefetchNative, skippedPrefetch, type PrefetchedFixture, type PrefetchedItemGroup, type PrefetchOptions, type PrefetchResult, type PrefetchStats, type RefEntry } from "./prefetch";
import { isApplianceContainer, isFloorContainer, isPrescriptionGlasses, isUsableBandage, isVehicleContainer } from "./items";
import { clueLabel, type MapLedger } from "./map-ledger";
import { nearbyLandmarks, type Landmark } from "./landmarks";
import { macroBearing, type MacroGoal } from "./macro-goal";
import { compassWordOf, fenceAnchors, fenceLine, reachableEntrances, sectorLines, topologyLines } from "./terrain";
import type { Safehouse } from "./policy";
import { bleedingParts, distance2d, gameDayOf, inSafehouse, isShutOut, isWalledOff, round, untreatedWounds, weightRatio } from "./world";

export interface SituationOptions {
  safehouse?: Safehouse | null;
  /** How far out the openings and boxes are listed (tiles; one tile is about a metre). */
  radius?: number;
  /** The plan being walked, so the picture can say where it stopped and why. */
  plan?: CompiledPlan | null;
  progress?: Partial<PlanProgress> | null;
  /**
   * Read the game's own menus of what the character carries and stands next to, and give every usable entry a short `#number`
   * (default on; only ever done while the character is safe). `false` = look only (the cheap re-read a plan is checked against).
   */
  prefetch?: boolean | PrefetchOptions;
  /** The map ledger: read for the 已搜空 / 全锁 marks, and taught what this look sees (visits, boxes, clues, what the safehouse holds). */
  ledger?: MapLedger | null;
  /** The town around the safehouse (`landmarks.ts`), for the 周边城镇地标 block. */
  landmarks?: readonly Landmark[];
  /** The main objective of this life, for the 当前主线 line (and the helicopter alarm). */
  macroGoal?: MacroGoal | null;
}

export interface Situation {
  /** The compact text handed to the thinking layer. */
  text: string;
  /** Everything a plan may legitimately reference. */
  knownKeys: {
    doors: string[];
    windows: string[];
    containers: string[];
    items: number[];
    /** Every short `#number` this picture shows. */
    interactionRefs: string[];
    /** Beds seen around. */
    beds: string[];
    /** `BuildingDef` ids of the buildings the picture names (nearby ones and the ledger's). */
    buildings: string[];
    /** Low fences and climbable windows within 16 tiles (`lure_to_fence`); undefined = the bridge could not say. */
    fences?: Array<{ x: number; y: number }>;
    /** The floor the character stands on. */
    floor?: number;
  };
  /** What each short `#number` of the text stands for (target, path, fn, the game's own label, class). */
  interactions: Map<string, InteractionRef>;
  /** What the menu prefetch cost and why it did not run (`combat`, `cursor`, `asleep`, `paused`, `off`). */
  prefetch: PrefetchStats;
  zombies: { reachable: number; hunting: number; walled: number; total: number };
  /** Raw replies, for tools that need the pieces (`inspect_surroundings`). */
  raw: {
    state: PlayerState | null;
    doors: DoorEntry[];
    containers: Array<{ containerKey: string; type: string; distance: number; items: GameItem[] }>;
    beds: Array<{ objectKey: string; bedType: string; inside: boolean; distance: number; buildingDefId: string | null }>;
    buildings: Array<{ name: string; distance: number; residential: boolean; zombiesInside: number; zombiesAround6: number; doorsUnlocked: number; windowsClimbable: number; loaded: boolean }>;
    tvs: Array<{ objectKey: string; distance: number; powered: boolean; on: boolean }>;
    fixtures: FixtureEntry[];
  };
}

const COMPASS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"] as const;

/** Screen coordinates: +x east, +y south. The word is the direction from the character to the zombie. */
export function compassWord(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (dx === 0 && dy === 0) return "脚下";
  const angle = Math.atan2(dx, -dy); // 0 = north, clockwise
  const index = Math.round(angle / (Math.PI / 4));
  return COMPASS[((index % 8) + 8) % 8]!;
}

const percent = (value: number | undefined, fallback = 0): string => `${Math.round((value ?? fallback) * 100)}%`;
const meters = (tiles: number): string => `${Math.round(tiles * 10) / 10} 米`;

/** A swing could reach it: the bridge's own test first, then the same-building rule for older bridges. */
export function meleeReachableFor(player: PlayerState, zombie: ZombieSighting): boolean {
  if (zombie.meleeReachable !== undefined) return zombie.meleeReachable;
  return player.isOutside || zombie.sameBuilding !== false;
}

const itemName = (item: GameItem): string => item.name?.trim() || item.fullType.replace(/^.*\./, "");

export const MAX_OTHER_ITEM_ENTRIES = 12;
export const MAX_FIXTURE_ENTRIES = 12;
const MAX_IDS_SHOWN = 4;
/** A carried garment wetter than this (0..100) is called damp: it can be wrung out, and it chills the body. */
const DAMP_WETNESS = 10;

/** The few words that say why a carried thing is worth a `discover_interactions` call. */
export function itemHint(item: GameItem): string | null {
  if (item.food?.sealed) return "未开封";
  if (item.fluid && (item.fluid.amount ?? 0) <= 0.001) return "空容器";
  if ((item.clothing?.wetness ?? 0) > DAMP_WETNESS) return "潮湿";
  if (item.book || item.category === "Literature") return "书";
  return null;
}

/** What a carried thing is for, roughly: the things a survivor acts on first come first (food, drink, medicine, wet clothes). */
function otherItemRank(item: GameItem): number {
  if (item.food || item.fluid || item.medical || (item.clothing?.wetness ?? 0) > DAMP_WETNESS) return 0;
  if (item.book || item.category === "Literature" || item.category === "Tool" || item.category === "Electronics" || item.drainable) return 1;
  return 2;
}

/**
 * The carried, not-equipped things no other line of the picture names: cans and openers, bottles, medicine, books,
 * torches and batteries, damp clothes, a watch, cigarettes. Same-looking things share one entry (`×3`, ids listed).
 * Returns the text, the ids of every thing it names and how many more did not fit.
 */
export function otherCarriedItems(items: GameItem[], shownElsewhere: ReadonlySet<number>): { text: string | null; ids: number[]; more: number } {
  const others = items.filter((item) => !item.equipped && !shownElsewhere.has(item.id));
  const groups = new Map<string, { rank: number; first: GameItem; hint: string | null; ids: number[] }>();
  for (const item of others) {
    const hint = itemHint(item);
    const key = `${item.fullType}|${hint ?? ""}`;
    const group = groups.get(key);
    if (group) group.ids.push(item.id);
    else groups.set(key, { rank: otherItemRank(item), first: item, hint, ids: [item.id] });
  }
  const ordered = [...groups.values()].sort((a, b) => a.rank - b.rank);
  const shown = ordered.slice(0, MAX_OTHER_ITEM_ENTRIES);
  const text = shown.map((group) => {
    const ids = group.ids.slice(0, MAX_IDS_SHOWN).join("／") + (group.ids.length > MAX_IDS_SHOWN ? "…" : "");
    return `${itemName(group.first)}${group.ids.length > 1 ? ` ×${group.ids.length}` : ""}${group.hint ? `〔${group.hint}〕` : ""}（编号 ${ids}）`;
  });
  const more = ordered.slice(MAX_OTHER_ITEM_ENTRIES).reduce((sum, group) => sum + group.ids.length, 0);
  return { text: shown.length > 0 ? `${text.join("、")}${more > 0 ? `、另有 ${more} 件没列` : ""}` : null, ids: shown.flatMap((group) => group.ids), more };
}

const FIXTURE_LABELS: Record<string, string> = {
  water: "水源",
  stove: "炉灶",
  fireplace: "壁炉/烤架",
  light_switch: "电灯开关",
  washer: "洗衣机",
  dryer: "烘干机",
  generator: "发电机",
  tv: "电视",
  bed: "床",
};

/** The functional furniture around, each with the exact tile `discover_interactions` takes as x、y. */
export function fixtureLine(fixtures: FixtureEntry[]): string | null {
  if (fixtures.length === 0) return null;
  const entries = fixtures.slice(0, MAX_FIXTURE_ENTRIES).map((fixture) => `${FIXTURE_LABELS[fixture.kind] ?? fixture.kind}「${fixture.name}」(${fixture.x}, ${fixture.y})，${fixture.state}，${meters(fixture.distance)}`);
  return `附近设施（想知道能做什么：discover_interactions 传它的 x、y）：${entries.join("；")}`;
}

/** What a carried/worn set is missing: the first thing a naked survivor has to fix. */
export function clothingGaps(state: PlayerState, items: GameItem[], inventoryKnown: boolean): string[] {
  if (!inventoryKnown) return [];
  const worn = items.filter((item) => item.equipped);
  const has = (pattern: RegExp): boolean => worn.some((item) => pattern.test(`${item.fullType} ${item.name}`));
  const gaps: string[] = [];
  if (!has(/shirt|tshirt|sweater|jacket|coat|vest|tank|dress|blouse/i) && !has(/torso/i)) gaps.push("缺上衣");
  if (!has(/trousers|pants|jeans|shorts|skirt/i) && !has(/legs/i)) gaps.push("缺裤子");
  if (!has(/shoe|boot|sneaker/i) && !has(/feet/i)) gaps.push("缺鞋");
  if (!state.backBag && !worn.some((item) => item.bag)) gaps.push("没背包");
  return gaps;
}

/**
 * Dressings and tearable garments within two tiles of the character, corpses and boxes included: what `bandage`
 * would take when the character bleeds with nothing to dress with. Costs one extra look, only asked while it matters.
 */
async function nearbyDressingSupplies(bridge: BridgeApi): Promise<string[]> {
  const reply = await bridge.containers(2, { includeCorpses: true, includeFloor: true }).catch(() => null);
  if (!reply) return [];
  const names: string[] = [];
  for (const container of reply.containers) {
    if (/^(vehicle|veh):/.test(container.containerKey) || container.distance > 2.5) continue;
    for (const item of container.items ?? []) {
      if (item.favorite) continue;
      const filth = (item.clothing?.dirtiness ?? 0) + (item.clothing?.bloodLevel ?? 0);
      if (isUsableBandage(item) || ((item.rippable ?? item.rippableWorn) !== undefined && filth < 70)) names.push(`${container.type === "corpse" ? "尸体上的" : ""}${itemName(item)}`);
    }
  }
  return names;
}

/** How close a zombie that can reach the character, or is after it, makes the picture a fight and not a look around. */
export const PREFETCH_DANGER_RADIUS = 6;

/**
 * Whether the game's own menus may be read now: only while the character is safe. A zombie within six tiles that a swing could
 * reach, or that is hunting the character, an active placement cursor (building a menu cancels it), a sleeping character and a
 * missing state all skip it, at no cost at all.
 */
export function prefetchVerdict(state: PlayerState | null, zombies: ZombieSighting[], option: boolean | PrefetchOptions | undefined): string | null {
  if (option === false) return "off";
  if (!state) return "no_state";
  if (zombies.some((zombie) => zombie.distance <= PREFETCH_DANGER_RADIUS && (meleeReachableFor(state, zombie) || (zombie.targetsPlayer === true && !isShutOut(state, zombie))))) return "combat";
  if (state.placementCursor) return "cursor";
  if (state.isAsleep) return "asleep";
  return null;
}

const refText = (refs: RefEntry[]): string => refs.map((entry) => `${entry.ref} ${entry.label}${entry.needs === "oven" ? "（可带 oven）" : ""}`).join(" / ");

/** What a carried or worn thing is, in the few words that decide what to do with it. */
function groupHints(group: PrefetchedItemGroup): string[] {
  const item = group.first;
  const hints: string[] = [];
  const wearable = item.clothing?.bodyLocation !== undefined || item.bag?.canBeEquipped !== undefined;
  if (wearable) hints.push(group.worn ? "已穿" : "未穿");
  else if (group.worn) hints.push("手持");
  if (group.sealed) hints.push("未开封");
  if (group.empty) hints.push("空容器");
  if (group.wet) hints.push("潮湿");
  if (item.book || item.category === "Literature") hints.push("书");
  return hints;
}

/** `辣椒罐头（编号 88）：#1 开罐`, one line per kind of thing that has something to do. */
export function itemRefLines(groups: PrefetchedItemGroup[]): string[] {
  const lines: string[] = [];
  for (const group of groups) {
    if (group.refs.length === 0) continue;
    const hints = groupHints(group);
    const ids = group.ids.slice(0, MAX_IDS_SHOWN).join("／") + (group.ids.length > MAX_IDS_SHOWN ? "…" : "");
    lines.push(` - ${itemName(group.first)}${group.ids.length > 1 ? ` ×${group.ids.length}` : ""}${hints.length > 0 ? `〔${hints.join("、")}〕` : ""}（编号 ${ids}）：${refText(group.refs)}`);
  }
  return lines;
}

/** `水槽（2156,6089，有水）：#8 饮用 / #9 灌满水瓶`, the furniture around with what the game offers on it. */
export function fixtureRefLines(fixtures: PrefetchedFixture[]): string[] {
  const lines: string[] = [];
  for (const fixture of fixtures) {
    if (fixture.refs.length === 0) continue;
    const name = /[\u4e00-\u9fff]/.test(fixture.name) ? fixture.name : FIXTURE_LABELS[fixture.kind] ?? fixture.name;
    lines.push(` - ${name}（${fixture.x},${fixture.y}${fixture.state ? `，${fixture.state}` : ""}，${meters(fixture.distance)}）：${refText(fixture.refs)}`);
  }
  return lines;
}

/** `可做配方：RipSheets（撕碎布条）、MakeNewspaperHat（制作报纸帽）…`: the name goes into `craft.recipe`. */
export function recipeLine(recipes: PrefetchResult["recipes"]): string | null {
  if (recipes.length === 0) return null;
  return `可做配方（写进 craft 的 recipe 的是前面的名字）：${recipes.map((recipe) => `${recipe.name}（${recipe.displayName}）`).join("、")}`;
}

/** The building whose bounding box `[x, x+w) × [y, y+h)` holds the tile (x, y); null in the open. */
export function buildingContaining<T extends { x: number; y: number; w: number; h: number }>(x: number, y: number, buildings: readonly T[] | null | undefined): T | null {
  for (const building of buildings ?? []) {
    if (x >= building.x && x < building.x + building.w && y >= building.y && y < building.y + building.h) return building;
  }
  return null;
}

/** Floor piles, corpses and vehicles are not boxes in a building: they keep the open-air reach (outside) / the same-building rule (inside). */
const isLooseContainer = (container: Pick<WorldContainer, "containerKey" | "type" | "vehicleId">): boolean =>
  container.vehicleId !== undefined || container.containerKey.startsWith("floor:") || container.containerKey.startsWith("corpse:") || container.type === "floor" || container.type === "corpse";

/**
 * Which things the character can actually walk up to: outdoors, nothing that stands inside a building; indoors, only what stands in
 * the same building. `loose` things (floor piles, corpses, vehicles) are kept outdoors and, indoors, dropped only inside another
 * building. Without a topology (an older bridge) or without the character's own building in it, nothing is filtered.
 */
export function sameSideOfWalls(state: PlayerState | null, topology: TopologyReply | null): (x: number, y: number, loose: boolean) => boolean {
  const all = (): boolean => true;
  const buildings = topology?.buildings;
  if (!state || !buildings || buildings.length === 0) return all;
  if (state.isOutside) return (x, y, loose) => loose || buildingContaining(x, y, buildings) === null;
  const own = state.buildingDefId === null || state.buildingDefId === undefined ? null : String(state.buildingDefId);
  if (own === null || !buildings.some((building) => String(building.buildingDefId) === own)) return all;
  return (x, y, loose) => {
    const inside = buildingContaining(x, y, buildings);
    return inside === null ? loose : String(inside.buildingDefId) === own;
  };
}
/** The alarm at the very top of `[现场]` while the helicopter is over the character (bridge 0.7.5). */
export function helicopterBanner(state: Pick<PlayerState, "helicopter">): string {
  const dist = typeof state.helicopter?.dist === "number" ? `${Math.round(state.helicopter.dist)} 格` : "很近";
  return `⚠ 紧急：直升机正在上空盘旋（距离 ${dist}），立刻进屋关门拉帘隐蔽，绝不在室外晃悠引尸潮！`;
}

/**
 * `当前主线` and the town around the character: what the character is working toward, and the high-value places within
 * walking distance with what each holds — the cure for a life that keeps circling the same three houses by the safehouse.
 */
export function mainGoalLines(state: PlayerState, macroGoal: MacroGoal | null, landmarks: readonly Landmark[]): string[] {
  const out: string[] = [];
  if (macroGoal && macroGoal.status === "active") {
    const bearing = macroBearing(macroGoal, state.x, state.y);
    const at = bearing && typeof macroGoal.targetX === "number" && typeof macroGoal.targetY === "number"
      ? `（目标 ${Math.round(macroGoal.targetX)},${Math.round(macroGoal.targetY)}，${bearing.direction} ${Math.round(bearing.distance)} 格）`
      : "";
    out.push(`当前主线：${macroGoal.title}${at}`);
  }
  const near = nearbyLandmarks(landmarks, state.x, state.y, { limit: 6, maxDist: 400 });
  if (near.length > 0) {
    out.push("周边城镇地标（最近 6 个；补给够、状态好、白天时间充裕，就沿街向地标推进远征，别一直窝在家门口几栋民宅打转）：");
    for (const entry of near) out.push(` - ${entry.landmark.name}｜${entry.direction} ${Math.round(entry.distance)} 格｜${entry.landmark.value}`);
    out.push("提示：要去 100 格外的地方就分几段 head 沿街稳步推进；路过有怪绕开，体力或疲劳见黄先找临屋歇脚，实在不行先回安全屋。");
  }
  return out;
}

/**
 * Read the live picture (things behind a wall are left out, see `sameSideOfWalls`). Every endpoint is optional in practice (an older bridge, a momentarily busy game): a failed
 * look leaves that section out instead of failing the whole picture.
 */
export async function readSituation(bridge: BridgeApi, options: SituationOptions = {}): Promise<Situation> {
  const radius = Math.max(4, Math.min(24, options.radius ?? 10));
  const [stateResult, inventoryResult, doorsResult, containersResult, bedsResult, buildingsResult, tvsResult, fixturesResult, topologyResult, sectorsResult, fencesResult] = await Promise.all([
    bridge.state().then((value) => value).catch(() => null),
    bridge.inventory().catch(() => null),
    bridge.doors(radius).catch(() => null),
    bridge.containers(radius, { includeFloor: true, includeVehicles: true }).catch(() => null),
    bridge.beds(radius + 6).catch(() => null),
    bridge.buildings(40).catch(() => null),
    bridge.tvs(radius).catch(() => null),
    // an older bridge has no /nearby/fixtures: the line is simply left out
    bridge.nearbyFixtures(8).catch(() => null),
    // bridge 0.7.0's semantic space: where the character stands, which way is open, what a fence is good for. An older bridge
    // answers 404 and the picture falls back to the plain lists.
    bridge.topology(20).catch((): TopologyReply | null => null),
    bridge.sectors(20).catch((): SectorsReply | null => null),
    bridge.fences(16).catch((): FencesReply | null => null),
  ]);

  const state = stateResult;
  const items = inventoryResult?.items ?? [];
  const doors = (doorsResult?.doors ?? []).slice().sort((a, b) => a.distance - b.distance);
  // the bridge scans by straight-line distance, through walls: what stands behind a wall (a bookshelf next door, a sink in a house
  // the character has not entered) is dropped so the picture never offers what cannot be walked up to
  const here = sameSideOfWalls(state, topologyResult);
  const containers = (containersResult?.containers ?? []).slice().sort((a, b) => a.distance - b.distance).filter((container) => here(container.x, container.y, isLooseContainer(container)));
  const beds = (bedsResult?.beds ?? []).slice().sort((a, b) => a.distance - b.distance).filter((bed) => here(bed.x, bed.y, false));
  const buildings = (buildingsResult?.buildings ?? []).slice().sort((a, b) => a.distance - b.distance);
  const tvs = (tvsResult?.tvs ?? []).slice().sort((a, b) => a.distance - b.distance).filter((tv) => here(tv.x, tv.y, false));
  const fixtures = (fixturesResult?.fixtures ?? []).slice().sort((a, b) => a.distance - b.distance).filter((fixture) => here(fixture.x, fixture.y, false));
  let otherItemIds: number[] = [];

  const reach = state?.meleeReach ?? 1.1;
  const zombies = (state?.nearestZombies ?? []).filter((zombie) => (state ? zombie.floor === state.z : true));
  const reachable = state ? zombies.filter((zombie) => zombie.distance <= Math.max(2, reach + 0.6) && meleeReachableFor(state, zombie)) : [];
  const hunting = state ? zombies.filter((zombie) => zombie.targetsPlayer && !reachable.includes(zombie)) : [];
  const walled = zombies.filter((zombie) => isWalledOff(zombie));
  const nearby = zombies.filter((zombie) => zombie.distance <= 20 && !walled.includes(zombie));

  // the game's own menus, read only while the character is safe: a fight pays nothing for them, not even a word in the picture
  const verdict = prefetchVerdict(state, zombies, options.prefetch);
  const pre: PrefetchResult = verdict
    ? skippedPrefetch(verdict)
    : await prefetchNative(bridge, { items, fixtures, tvs, beds }, typeof options.prefetch === "object" ? options.prefetch : {});
  // what has a numbered line below is not named twice: only the things whose menu really was read
  const readIds = new Set<number>(pre.items.flatMap((group) => group.ids));

  const ledger = options.ledger ?? null;
  const topology = topologyResult;
  const fenceList = fenceAnchors(fencesResult);
  if (ledger) learnFromLook(ledger, { state, containers, fixtures, buildings, topology, safehouse: options.safehouse ?? null });

  const lines: string[] = [];
  if (state) {
    const where = state.isOutside ? "室外" : state.roomName ? `室内（${state.roomName}）` : "室内";
    const home = inSafehouse(state, options.safehouse ?? null) ? "，自家安全屋" : "";
    if (state.helicopter?.active === true) lines.push(helicopterBanner(state));
    lines.push(`现场：第 ${gameDayOf(state)} 天 ${String(Math.floor(state.timeOfDay)).padStart(2, "0")}:${String(Math.round((state.timeOfDay % 1) * 60)).padStart(2, "0")}，${where}${home}，坐标 ${round(state.x)},${round(state.y)}，楼层 ${state.z}`);
    lines.push(...mainGoalLines(state, options.macroGoal ?? null, options.landmarks ?? []));
    const heavy = weightRatio(state) >= 0.85 ? (weightRatio(state) > 1 ? "，已超载：走得极慢还容易卡住，先放下东西" : "，接近上限：别再往身上拿，先放进箱子") : "";
    const weight = `${round(state.inventoryWeight, 1)}/${round(state.maxWeight, 1)} 公斤（${percent(weightRatio(state))}${heavy}）`;
    const flags = [state.running ? "在跑" : null, state.sneaking ? "蹲着" : null, state.sitting ? "坐着" : null, state.isAsleep ? "睡着" : null].filter(Boolean);
    lines.push(`体征：生命 ${percent(state.health)}／体况 ${state.bodyHealth}／饱食 ${percent(1 - state.hunger)}／水分 ${percent(1 - state.thirst)}／耐力 ${percent(state.endurance)}／疲劳 ${percent(state.fatigue)}${state.pain >= 10 ? `／疼痛 ${Math.round(state.pain)}${state.pain >= 25 ? "（疼得睡不着）" : ""}` : ""}／负重 ${weight}${flags.length ? `／${flags.join("、")}` : ""}`);
    const bleeding = bleedingParts(state);
    const wounds = untreatedWounds(state);
    // a dressed wound can still hurt (the game's pain blocks sleep from 25): name the part, so a sleepless night has a visible cause
    const dirtyBandage = (injury: { bandaged?: boolean; bandageLife?: number }): boolean => injury.bandaged === true && typeof injury.bandageLife === "number" && injury.bandageLife <= 0;
    const aching = state.injuries.filter((injury) => injury.bandaged && ((injury.pain ?? 0) >= 15 || dirtyBandage(injury))).map((injury) => `${injury.part}(已包扎${(injury.pain ?? 0) >= 15 ? `，痛${Math.round(injury.pain ?? 0)}` : ""}${dirtyBandage(injury) ? "，绷带脏了，建议换干净布/绷带" : ""})`);
    // bridge 0.7.3: a shard still in a part, a fracture and a dressed part that keeps losing health are conditions the
    // plain wound list never showed. A viewer never sees the word bandage: that line is this one (see view.injuryLines).
    const glass = state.injuries.filter((injury) => injury.haveGlass === true)
      .map((injury) => `${injury.part}（嵌有碎玻璃，需用 bandage 拆布拔玻璃重包${injury.bandaged === true ? "，现包着绷带" : "，未包扎"}）`);
    const fractures = state.injuries.filter((injury) => injury.fractured === true)
      .map((injury) => `${injury.part}（骨折（${injury.splint === true ? "已打夹板" : "未打夹板"}））`);
    const weak = state.injuries.filter((injury) => injury.bandaged === true && injury.bleeding !== true && typeof injury.health === "number" && injury.health < 90)
      .map((injury) => `${injury.part}（包着绷带，这一处只有 ${Math.round(injury.health ?? 0)}%，在持续掉血）`);
    // bridge 0.7.4: the wound itself still has to close — a part whose surface scabbed over but whose deep wound has not run
    // out is not healed, and taking its bandage off opens it again
    const deep = state.injuries.filter((injury) => (injury.deepWoundTime ?? 0) > 0)
      .map((injury) => `${injury.part}（深伤未愈${injury.bandaged === true && !dirtyBandage(injury) ? "，绷带尚干净别反复包扎，少走动静养或找缝合针缝合" : ""}）`);
    const extra = [...glass, ...fractures, ...weak, ...deep];
    if (bleeding.length === 0 && wounds.length === 0 && aching.length === 0 && extra.length === 0) lines.push("伤势：没有伤口");
    else {
      const parts = bleeding.length > 0 ? `流血：${bleeding.map((injury) => injury.part).join("、")}` : null;
      const others = wounds.filter((injury) => !injury.bleeding).map((injury) => `${injury.part}（${[injury.bitten ? "被咬" : null, injury.deepWounded ? "深伤" : null, injury.scratched ? "抓伤" : null, injury.cut ? "割伤" : null].filter(Boolean).join("、") || "伤口"}，未包扎）`);
      lines.push(`伤势：${[parts, others.length > 0 ? others.join("、") : null, aching.length > 0 ? aching.join("、") : null, extra.length > 0 ? extra.join("、") : null].filter(Boolean).join("；")}`);
    }
    const weapon = state.equippedWeapon;
    lines.push(
      weapon
        ? `武器：${weapon.name}（挥击 ${meters(weapon.maxRange)}，耐久 ${weapon.condition}/${weapon.conditionMax}，${weapon.twoHanded ? "双手" : "单手"}）`
        : `武器：空手（徒手挥击 ${meters(reach)}）`,
    );
    // bridge 0.7.4: bare feet or shoes worn through (condition 0) — the engine treats both as bare feet and keeps cutting
    // them on outdoor ground and on broken glass. Only an explicit null (nothing worn) or 0 says it: an older bridge sends
    // no field at all and must not be reported as barefoot.
    if (state.shoesCondition === 0) lines.push("脚：鞋已磨穿（等同于赤脚，在室外路面或碎玻璃上走动会持续伤脚，换双好鞋再出门）");
    else if (state.shoesCondition === null) lines.push("脚：赤脚（在室外路面或碎玻璃上走动会持续伤脚，先找双鞋穿上）");
    const gaps = clothingGaps(state, items, inventoryResult !== null);
    const worn = items.filter((item) => item.equipped).map(itemName);
    lines.push(`衣着：${worn.length > 0 ? `已穿 ${worn.slice(0, 5).join("、")}` : "身上没穿什么"}${gaps.length > 0 ? `；${gaps.join("、")}` : ""}`);
    // without the menus (a fight, a look-only read) the plain lists of what could be swapped or put on stay as they were
    const carriedWeapons = items.filter((item) => item.weapon && !item.weapon.ranged && !item.equipped && !readIds.has(item.id)).slice(0, 3);
    if (carriedWeapons.length > 0) lines.push(`能换的武器：${carriedWeapons.map((item) => `${item.name}（编号 ${item.id}）`).join("、")}`);
    const wearable = items.filter((item) => (item.clothing?.bodyLocation || item.bag?.canBeEquipped) && !item.equipped && !readIds.has(item.id) && !isPrescriptionGlasses(item)).slice(0, 4);
    if (items.some((item) => item.equipped && isPrescriptionGlasses(item))) lines.push("提示：正戴着度数眼镜（不近视会让画面四周模糊，可摘掉）");
    if (wearable.length > 0) lines.push(`能穿的衣物：${wearable.map((item) => `${item.name}（编号 ${item.id}）`).join("、")}`);
    // A wound cannot be bandaged with a curtain: the game decides from the item's own medical flag, so the picture has
    // to say which carried things can actually be applied (found live 2026-11-29: seven bandage plans in a row, each
    // with cloth or a towel, every one refused with missing_supplies).
    const bandages = items.filter((item) => isUsableBandage(item));
    // 撕布料候选: carried, not-worn cotton garments and sheets the game turns into Ripped Sheets (a clean dressing)
    const rippable = items.filter((item) => item.rippable !== undefined && !item.equipped && !item.favorite);
    const ripText = rippable.length > 0 ? `撕布料候选：${rippable.slice(0, 4).map((item) => `${item.name}（编号 ${item.id}${item.rippable === "RipSheets" ? "，床单一撕约 10 条" : ""}）`).join("、")}` : null;
    if (bandages.length > 0) lines.push(`敷料：随身 ${bandages.map((item) => `${item.name}（编号 ${item.id}）`).join("、")}`);
    else if (bleeding.length > 0 || wounds.length > 0) {
      // Found live 2026-11-29 (soak r3): two characters bled to death wearing cotton shirts with a corpse in clothes at their
      // feet, because this line said a worn garment could not be torn. the bandage step now strips and tears it (or takes a
      // dressing / garment from a corpse or box within two tiles), so the picture says so instead of sending the model away.
      const wornRippable = items.filter((item) => item.rippableWorn !== undefined && item.equipped && !item.favorite);
      const nearbySupplies = await nearbyDressingSupplies(bridge);
      const ways: string[] = [];
      if (rippable.length > 0) ways.push("身上有没穿的布可撕");
      if (nearbySupplies.length > 0) ways.push(`脚边两格内有现成敷料或能撕的衣物（${nearbySupplies.slice(0, 3).join("、")}）`);
      if (wornRippable.length > 0) ways.push(`身上穿着能脱下来撕的棉布衣服（${wornRippable.slice(0, 3).map((item) => `${item.name}，编号 ${item.id}`).join("、")}）`);
      lines.push(
        ways.length > 0
          ? `敷料：随身没有绷带；${ways.join("；")}。危急时直接交 bandage 这一步（或在分支上挂 bleeding: ask_l2:bandage_now）：它会自己先撕备用布、再扒脚边尸体/箱子里的敷料和衣服、最后脱下身上最不要紧的衣服（袜子/内衣/T恤/衬衫，不脱鞋）撕成碎布条再包扎，不用干等`
          : "敷料：随身没有绷带，身上也没有能脱能撕的棉布衣服，脚边也没有现成的；去柜子里翻绷带、布条、床单或备用衣物",
      );
    }
    if (ripText) lines.push(ripText);
    // Everything else carried (cans and an opener, bottles, pills, books, a torch, damp clothes, a watch...) used to be
    // invisible here, so the thinking layer never saw an itemId to hand to discover_interactions (soak 2026-11-30).
    // A damp garment is also named here (with 〔潮湿〕) even when it is in the wearable / tearable list: wringing it out is a native interaction.
    const shownElsewhere = new Set<number>([...carriedWeapons, ...wearable, ...bandages, ...rippable.slice(0, 4)].filter((item) => itemHint(item) !== "潮湿").map((item) => item.id));
    // everything whose menu was read is told in the numbered list below (even when it had nothing to offer)
    for (const id of readIds) shownElsewhere.add(id);
    const other = otherCarriedItems(items, shownElsewhere);
    otherItemIds = [...other.ids, ...pre.items.flatMap((group) => group.ids)];
    const itemLines = itemRefLines(pre.items);
    if (itemLines.length > 0) {
      lines.push("随身物品（括号里是物品编号；#号是这一轮现成能做的事，要做就写 {\"type\":\"interact\",\"ref\":\"#n\"}，下一轮的编号会重排，别抄旧的）：");
      lines.push(...itemLines);
    }
    // read, but the game offers nothing to do with them: they are still named, so the character knows it carries them
    const idle = pre.items.filter((group) => group.refs.length === 0 && !group.worn);
    if (idle.length > 0) lines.push(`随身还有（没有现成操作）：${idle.slice(0, 8).map((group) => `${itemName(group.first)}${group.ids.length > 1 ? ` ×${group.ids.length}` : ""}`).join("、")}`);
    if (other.text) lines.push(`随身其他物品（没预读菜单，想知道能做什么：discover_interactions 传 itemId）：${other.text}`);
    const bitten = (state.injuries ?? []).filter((injury) => injury.bitten);
    if (bitten.length > 0) {
      lines.push(`致命：${bitten.map((injury) => injury.part).join("、")} 被咬了（这个难度下被咬必死）。别坐在屋里干等：拿武器出门，打怪、探图、搜刮，拼到最后一口气，把地图和打法经验留给下一代`);
    }

    lines.push(`僵尸：附近 ${zombies.length} 只（已加载区共 ${state.zombieCount} 只）`);
    for (const zombie of reachable.slice(0, 4)) {
      lines.push(` - 能打到：${meters(zombie.distance)}，${compassWord(state, zombie)}边${zombie.sameRoom ? "同屋" : zombie.sameBuilding ? "隔一道门/墙" : "屋外"}，${zombie.knockedDown ? "倒在地上" : zombie.targetsPlayer ? "正追我" : "还没发现我"}${zombie.id !== undefined ? `，编号 ${zombie.id}` : ""}`);
    }
    for (const zombie of hunting.slice(0, 3)) lines.push(` - 追我：${meters(zombie.distance)}，${compassWord(state, zombie)}边`);
    const walledCount = walled.length;
    if (walledCount > 0) lines.push(` - 隔着墙/关门 ${walledCount} 只（暂时够不到我）`);
    const unaware = nearby.filter((zombie) => !zombie.targetsPlayer && !reachable.includes(zombie)).slice(0, 3);
    for (const zombie of unaware) lines.push(` - 没察觉：${meters(zombie.distance)}，${compassWord(state, zombie)}边`);
  } else {
    lines.push("现场：读不到游戏状态（桥暂时没回话）");
  }

  lines.push("门窗（key 直接填进 door / climb_window）：");
  if (doors.length === 0) lines.push(" - 附近没有门窗");
  for (const door of doors.slice(0, 6)) {
    const kind = door.type === "window" ? "窗" : "门";
    const stateText = [door.open ? "开着" : "关着", door.locked ? "上锁" : null, door.barricaded ? "钉了木板" : null, door.type === "window" ? (door.climbable ? "可翻" : "不能翻") : null, door.hasCurtain ? (door.curtainOpen ? "窗帘开着" : "窗帘拉上") : null].filter(Boolean).join("、");
    lines.push(` - ${door.objectKey}｜${kind}｜${stateText}｜${meters(door.distance)}${door.insideSquare ? "｜室内侧可操作" : ""}${door.exterior === false ? "｜屋内门" : ""}`);
  }

  lines.push("容器（containerKey；括号里是物品编号）：");
  if (containers.length === 0) lines.push(" - 附近没有容器");
  for (const container of containers.slice(0, 5)) {
    const sample = container.items.slice(0, 4).map((item) => `${itemName(item)}${isUsableBandage(item) ? "〔敷料〕" : ""}（${item.id}）`).join("、");
    lines.push(` - ${container.containerKey}｜${container.type}｜${meters(container.distance)}｜${container.items.length} 件${sample ? `：${sample}` : ""}`);
  }

  if (beds.length > 0) lines.push(`床：${beds.slice(0, 3).map((bed) => `${bed.objectKey}（${bed.bedType}，${meters(bed.distance)}${bed.inside ? "，室内" : "，室外"}）`).join("、")}`);
  if (tvs.length > 0) lines.push(`电视：${tvs.slice(0, 2).map((tv) => `${tv.objectKey}（${meters(tv.distance)}${tv.powered ? "，通电" : "，没电"}）`).join("、")}`);
  {
    const fixtureLines = fixtureRefLines(pre.fixtures);
    if (fixtureLines.length > 0) {
      lines.push("附近设施（#号同样直接写 interact 的 ref；开着的灶、灯用完记得关）：");
      lines.push(...fixtureLines);
    }
    // plain fixtures that did not get a menu read keep the older way of being named
    const readTiles = new Set(pre.fixtures.map((fixture) => `${fixture.x},${fixture.y}`));
    const unread = fixtures.filter((fixture) => !readTiles.has(`${Math.floor(fixture.x)},${Math.floor(fixture.y)}`));
    const unreadText = fixtureLine(unread);
    if (unreadText) lines.push(unreadText);
    const recipes = recipeLine(pre.recipes);
    if (recipes) lines.push(recipes);
  }
  // where the character stands and which way is open (bridge 0.7.0): the semantic picture a plan's navigation verbs are written against
  lines.push(...topologyLines(topology));
  lines.push(...sectorLines(sectorsResult));
  const fenceText = fenceLine(fenceList);
  if (fenceText) lines.push(fenceText);
  lines.push(...buildingLines({ topology, buildings, ledger, safehouse: options.safehouse ?? null }));
  lines.push(...ledgerLines(ledger, options.safehouse ?? null, state));

  const plan = options.plan ?? null;
  if (plan) {
    const progress = options.progress ?? null;
    const view = planView(plan, progress ?? {});
    const step = view.nodes.find((node) => node.state === "current");
    const stopped = step ? `第 ${view.nodes.indexOf(step) + 1} 步「${step.label}」` : "已经走完";
    const hit = progress?.hitEvent ? EVENT_LABELS[progress.hitEvent] : null;
    const whileLabel = progress?.whileThinking ? WHILE_THINKING_LABELS[progress.whileThinking] : null;
    lines.push(`上一张图：${view.title}｜停在${stopped}${hit ? `｜遇到“${hit}”` : ""}${whileLabel ? `｜当时在做“${whileLabel}”` : ""}${view.thinking ? "｜正在等你重新安排" : ""}`);
  }

  const knownKeys = {
    doors: doors.filter((door) => door.type !== "window").map((door) => door.objectKey),
    windows: doors.filter((door) => door.type === "window").map((door) => door.objectKey),
    containers: containers.map((container) => container.containerKey),
    items: [...new Set([...otherItemIds, ...items.map((item) => item.id), ...containers.flatMap((container) => container.items.map((item) => item.id))])].slice(0, 60),
    interactionRefs: [...pre.interactions.keys()],
    beds: beds.map((bed) => bed.objectKey),
    buildings: [...new Set([...(topology?.buildings ?? []).map((building) => building.buildingDefId), ...buildings.map(buildingIdOf), ...(ledger?.list().map((record) => record.id) ?? [])])],
    ...(fencesResult ? { fences: fenceList.map((fence) => ({ x: fence.x, y: fence.y })) } : {}),
    ...(state ? { floor: state.z } : {}),
  };

  return {
    text: lines.join("\n"),
    knownKeys,
    interactions: pre.interactions,
    prefetch: pre.stats,
    zombies: { reachable: reachable.length, hunting: hunting.length, walled: walled.length, total: zombies.length },
    raw: {
      state,
      doors,
      containers: containers.map((container) => ({ containerKey: container.containerKey, type: container.type, distance: container.distance, items: container.items })),
      beds: beds.map((bed) => ({ objectKey: bed.objectKey, bedType: bed.bedType, inside: bed.inside, distance: bed.distance, buildingDefId: bed.buildingDefId })),
      buildings: buildings.map((building) => ({
        name: building.buildingDefId ?? String(building.defId),
        distance: building.distance,
        residential: building.residential,
        zombiesInside: building.zombiesInside,
        zombiesAround6: building.zombiesAround6,
        doorsUnlocked: building.entrances.doorsUnlocked,
        windowsClimbable: building.entrances.windowsClimbable,
        loaded: building.loaded,
      })),
      tvs: tvs.map((tv) => ({ objectKey: tv.objectKey, distance: tv.distance, powered: tv.powered, on: tv.on })),
      fixtures,
    },
  };
}

export type { WhileThinkingAction };

// ---- the map ledger and the buildings around ------------------------------------------------------------------------------

const buildingIdOf = (building: Pick<BuildingEntry, "buildingDefId" | "defId" | "id">): string => building.buildingDefId ?? building.id ?? String(building.defId);

/** A room type of a building that makes it worth remembering: a garage or tool shed, a pharmacy or clinic, a gun shop or armoury. */
const CLUE_ROOMS: ReadonlyArray<{ kind: "tools" | "medical" | "weapons"; pattern: RegExp }> = [
  { kind: "tools", pattern: /garage|shed|workshop|mechanic|toolstore|hardware|warehouse/i },
  { kind: "medical", pattern: /pharmacy|clinic|hospital|medical|doctor|dentist/i },
  { kind: "weapons", pattern: /gun|army|armou?ry|police|weapon|hunting|sheriff|survivalist/i },
];

const isWorthTaking = (item: GameItem): boolean => !item.food?.rotten;

/**
 * What this look teaches the ledger: the building the character stands in (a visit, and how much its boxes still hold), the
 * buildings seen in passing, a car, water and the garages / clinics / armouries on the way, and — in the safehouse — what its
 * boxes hold. Silent when the bridge did not answer (a missing state, no topology).
 */
function learnFromLook(
  ledger: MapLedger,
  look: {
    state: PlayerState | null;
    containers: WorldContainer[];
    fixtures: FixtureEntry[];
    buildings: BuildingEntry[];
    topology: TopologyReply | null;
    safehouse: Safehouse | null;
  },
): void {
  const { state } = look;
  for (const building of look.topology?.buildings ?? []) ledger.see(building.buildingDefId, { x: building.x + building.w / 2, y: building.y + building.h / 2 });
  for (const building of look.buildings) {
    const id = buildingIdOf(building);
    const known = ledger.get(id);
    if (!known) ledger.see(id, { x: building.centerX, y: building.centerY });
    for (const room of Object.keys(building.roomTypes ?? {})) {
      const clue = CLUE_ROOMS.find((entry) => entry.pattern.test(room));
      if (clue && !ledger.tag(id)) ledger.noteClue({ kind: clue.kind, x: building.centerX, y: building.centerY, buildingDefId: id, note: `${clueLabel(clue.kind)}（编号 ${id}）` });
    }
  }
  for (const container of look.containers) {
    if (isVehicleContainer(container) && container.type !== "floor") ledger.noteClue({ kind: "vehicle", x: container.x, y: container.y, z: container.z, note: "一辆车（后备箱/手套箱能翻）" });
  }
  for (const fixture of look.fixtures) if (fixture.kind === "water") ledger.noteClue({ kind: "water", x: fixture.x, y: fixture.y, z: fixture.z, note: `水源「${fixture.name}」` });
  if (!state || state.isOutside) return;
  const id = state.buildingDefId;
  if (!id) return;
  ledger.visit(id, { x: state.x, y: state.y });
  const boxes = look.containers.filter((container) => !isVehicleContainer(container) && !isFloorContainer(container) && container.z === state.z && !container.itemsPending);
  if (inSafehouse(state, look.safehouse)) {
    const all = boxes.flatMap((container) => container.items);
    ledger.noteSafehouse({
      food: all.filter((item) => item.food !== undefined && !item.food.rotten).length,
      drink: all.filter((item) => item.fluid !== undefined && (item.fluid.amount ?? 1) > 0).length,
      medical: all.filter((item) => item.medical !== undefined).length,
      weapons: all.filter((item) => item.weapon !== undefined && !item.weapon.ranged).length,
      clothing: all.filter((item) => item.clothing !== undefined).length,
      other: all.length,
      containers: boxes.length,
    });
    return;
  }
  ledger.observeContainers(
    id,
    boxes.filter((container) => !isApplianceContainer(container, [])).map((container) => ({ key: container.containerKey, count: container.items.filter(isWorthTaking).length })),
  );
}

/** `周边建筑`: each building with the entrances that can really be reached, who is in and around it, and the ledger's mark on it. */
function buildingLines(input: { topology: TopologyReply | null; buildings: BuildingEntry[]; ledger: MapLedger | null; safehouse: Safehouse | null }): string[] {
  const { topology, buildings, ledger, safehouse } = input;
  const byId = new Map(buildings.map((building) => [buildingIdOf(building), building]));
  const marks = (id: string): string => {
    const tag = ledger?.tag(id);
    const record = ledger?.get(id);
    const parts: string[] = [];
    if (safehouse?.buildingDefId === id) parts.push("自家安全屋");
    if (tag) parts.push(tag);
    else if (record && record.visits > 0) parts.push(`进过 ${record.visits} 次${record.remaining !== null ? `，还剩约 ${record.remaining} 件` : ""}`);
    return parts.length > 0 ? `｜〔${parts.join("、")}〕` : "";
  };
  const crowd = (id: string): string => {
    const legacy = byId.get(id);
    return legacy ? `｜屋内 ${legacy.zombiesInside} 只、周边 ${legacy.zombiesAround6} 只${legacy.loaded ? "" : "（没加载）"}` : "";
  };
  if (topology?.buildings && topology.buildings.length > 0) {
    const lines = ["周边建筑（enter_building 抄“编号”；可进 = 真实走得到的未锁门，已搜空/全锁的别再钻）："];
    for (const building of topology.buildings.slice(0, 6)) {
      const entrances = reachableEntrances(building);
      const door = entrances.doors > 0 ? `${entrances.doors} 扇未锁门可达` : entrances.beyondScan > 0 ? `${entrances.beyondScan} 扇门在扫描范围外没验证` : "没有走得到的未锁门";
      const entry = `${door}${entrances.windows > 0 ? `、${entrances.windows} 扇窗可翻（要 allowWindow）` : ""}${entrances.locked > 0 ? `、${entrances.locked} 扇锁死` : ""}`;
      lines.push(` - 编号 ${building.buildingDefId}｜${building.residential ? "民宅" : "建筑"}｜${compassWordOf(building.bearing)}边 ${Math.round(building.distance)} 米｜可进：${entry}${crowd(building.buildingDefId)}${marks(building.buildingDefId)}`);
    }
    return lines;
  }
  // an older bridge without /topology: the plain list of /nearby/buildings
  if (buildings.length === 0) return [];
  const nearest = buildings.slice(0, 3).map((building) => `${building.residential ? "民宅" : "建筑"}（编号 ${buildingIdOf(building)}）${meters(building.distance)}${building.loaded ? "" : "（没加载）"}，里面 ${building.zombiesInside} 只，附近 ${building.zombiesAround6} 只，${building.entrances.doorsUnlocked} 门没锁、${building.entrances.windowsClimbable} 窗可翻${marks(buildingIdOf(building)).replace(/^｜/, "，")}`);
  return [`周边：${buildings.length} 栋；${nearest.join("；")}`];
}

/** `地图账本`: how much of the neighbourhood is done, the leads worth a trip, what the safehouse holds. */
function ledgerLines(ledger: MapLedger | null, safehouse: Safehouse | null, state: PlayerState | null): string[] {
  if (!ledger) return [];
  const summary = ledger.summary();
  const lines: string[] = [];
  if (summary.buildings > 0 || summary.clues > 0) {
    lines.push(`地图账本：进过 ${summary.visited} 栋、搜空 ${summary.searchedOut} 栋、全锁 ${summary.allLocked} 栋（别重复钻）`);
    const clues = ledger.clues().slice(0, 5).map((clue) => `${clueLabel(clue.kind)}(${clue.x},${clue.y})`);
    if (clues.length > 0) lines.push(`  路过记下的线索：${clues.join("、")}`);
  }
  const supplies = ledger.safehouseSupplies();
  if (supplies && safehouse) {
    const where = state && inSafehouse(state, safehouse) ? "" : "（上次在家时数的）";
    lines.push(`  安全屋存货${where}：食物 ${supplies.food}、饮水 ${supplies.drink}、医疗 ${supplies.medical}、近战武器 ${supplies.weapons}、衣物 ${supplies.clothing}；共 ${supplies.containers} 个箱柜`);
  }
  return lines;
}
