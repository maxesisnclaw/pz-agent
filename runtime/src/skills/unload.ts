import type { GameItem, WorldContainer } from "../bridge-types";
import { classifyItem, containerFreeWeight, describeItem, isApplianceContainer, isFloorContainer, isVehicleContainer, isVehicleKey, matchesPattern } from "../items";
import type { ItemClass, Policy, StorageRoute } from "../policy";
import { ITEM_CLASS_LABELS } from "../shift";
import { inSafehouse } from "../world";
import { checkAborted, MAX_WALK_DISTANCE, readContainers, returnToSafehouse, transferItem, type SkillContext, type SkillResult } from "./context";

export interface PlannedMove {
  item: GameItem;
  itemClass: ItemClass;
  destination: WorldContainer;
  /** Route id, or "fallback" when the item overflowed into the catch-all box. */
  route: string;
}

export interface Leftover {
  item: GameItem;
  itemClass: ItemClass;
  reason: "no_destination" | "no_room";
}

/** A class of goods the base has no matching box for: everything of it went into the catch-all box. */
export interface MissingRoute {
  itemClass: ItemClass;
  count: number;
}

export interface UnloadPlan {
  moves: PlannedMove[];
  leftovers: Leftover[];
  missing: MissingRoute[];
}

/** What the base is missing for a class, in the owner's words: 「家里还没有书架，13 本书暂放进兜底收纳箱」. */
const MISSING_NOUNS: Record<ItemClass, { noun: string; unit: string; what?: string }> = {
  book: { noun: "书架", unit: "本", what: "书" },
  tool_weapon: { noun: "工具柜", unit: "件" },
  medical: { noun: "药箱", unit: "件" },
  food_dry: { noun: "食品柜", unit: "件" },
  food_perishable: { noun: "冰箱", unit: "件" },
  drink: { noun: "饮料架", unit: "件" },
  clothing: { noun: "衣柜", unit: "件" },
  misc: { noun: "杂物箱", unit: "件" },
};

export const missingLine = (itemClass: ItemClass, count: number): string => {
  const { noun, unit, what } = MISSING_NOUNS[itemClass];
  return `家里还没有${noun}，${count} ${unit}${what ?? ITEM_CLASS_LABELS[itemClass]}暂放进兜底收纳箱`;
};

export interface PlanOptions {
  policy: Policy;
  /** Container the items come from, kept out of the destination list. */
  sourceKey: string;
  /** Destination keys that already proved full/locked/unreachable during this run. */
  excludedKeys?: ReadonlySet<string>;
}

const FALLBACK_ROUTE = "fallback";

/** Candidate destination containers for one route, pinned keys first, then by the route's type preference order. */
function candidatesFor(
  route: { containerTypes: string[]; containerKeys?: string[] },
  containers: WorldContainer[],
  usable: (container: WorldContainer) => boolean,
): WorldContainer[] {
  const ordered: WorldContainer[] = [];
  const push = (container: WorldContainer | undefined) => {
    if (container && usable(container) && !ordered.includes(container)) ordered.push(container);
  };
  for (const key of route.containerKeys ?? []) push(containers.find((container) => container.containerKey === key));
  for (const type of route.containerTypes) for (const container of containers.filter((entry) => entry.type.toLowerCase() === type.toLowerCase())) push(container);
  return ordered;
}

/**
 * Routes items to base containers: route by item class, first container with room wins, a full route overflows into
 * the fallback box, and anything that still fits nowhere is reported as a leftover for L2.
 */
export function planUnload(items: GameItem[], containers: WorldContainer[], options: PlanOptions): UnloadPlan {
  const { policy, sourceKey, excludedKeys } = options;
  const free = new Map(containers.map((container) => [container.containerKey, containerFreeWeight(container)]));
  const usable = (container: WorldContainer) =>
    container.containerKey !== sourceKey &&
    !excludedKeys?.has(container.containerKey) &&
    !isVehicleContainer(container) &&
    !isFloorContainer(container) &&
    !isApplianceContainer(container, policy.hardSafety.forbiddenApplianceTypes);

  const routeFor = (itemClass: ItemClass): StorageRoute | undefined => policy.storageMap.routes.find((route) => route.accepts.includes(itemClass));
  const place = (item: GameItem, candidates: WorldContainer[]): WorldContainer | undefined =>
    candidates.find((container) => (free.get(container.containerKey) ?? 0) >= item.weight);

  const plan: UnloadPlan = { moves: [], leftovers: [], missing: [] };
  const missing = new Map<ItemClass, number>();
  // heavier items first: they are the ones that run out of room
  for (const item of [...items].sort((a, b) => b.weight - a.weight)) {
    const itemClass = classifyItem(item, policy.storageMap);
    const route = routeFor(itemClass);
    const routeCandidates = route ? candidatesFor(route, containers, usable) : [];
    const primary = route ? place(item, routeCandidates) : undefined;
    const overflow = primary ? undefined : place(item, candidatesFor(policy.storageMap.fallback, containers, usable));
    const destination = primary ?? overflow;
    // no box of its own in the base at all (no route, or none of its containers is here): it is a category the base lacks
    if (!primary && routeCandidates.length === 0) missing.set(itemClass, (missing.get(itemClass) ?? 0) + 1);
    if (!destination) {
      const anyCandidate = [...routeCandidates, ...candidatesFor(policy.storageMap.fallback, containers, usable)].length > 0;
      plan.leftovers.push({ item, itemClass, reason: anyCandidate ? "no_room" : "no_destination" });
      continue;
    }
    free.set(destination.containerKey, (free.get(destination.containerKey) ?? 0) - item.weight);
    plan.moves.push({ item, itemClass, destination, route: primary ? (route?.id ?? FALLBACK_ROUTE) : FALLBACK_ROUTE });
  }
  plan.missing = [...missing.entries()].map(([itemClass, count]) => ({ itemClass, count }));
  return plan;
}

/** What may leave a source: inventory keeps equipped/favourite/bags/carry-keep items, vehicles keep their tool kit. */
export function movableItems(items: GameItem[], source: "inventory" | "container" | "vehicle", policy: Policy): GameItem[] {
  return items.filter((item) => {
    if (item.bag) return false;
    if (source === "inventory") {
      if (item.equipped || item.favorite) return false;
      return !policy.storageMap.carryKeepPatterns.some((pattern) => matchesPattern(item, pattern));
    }
    if (source === "vehicle") return !policy.storageMap.vehicleKeepBlacklist.some((pattern) => matchesPattern(item, pattern));
    return true;
  });
}

const BATCH_SIZE = 6;

export interface UnloadRequest {
  /** Source container key; defaults to everything the character carries. */
  sourceContainerKey?: string;
}

/**
 * unload_to_base — sort the carried items (or one source container) into the base boxes in batches, re-reading the
 * containers after each batch. Locks, full boxes and unexpected errors are collected; they escalate to L2 at the end.
 */
export async function unloadToBase(ctx: SkillContext, request: UnloadRequest = {}): Promise<SkillResult> {
  const policy = ctx.policy();
  const safehouse = policy.safehouse;
  if (!safehouse) return { status: "escalate", summary: "no safehouse configured in policy", detail: { reason: "no_safehouse" } };

  let state = await ctx.refresh();
  if (!inSafehouse(state, safehouse)) {
    // the way in is the shared one: plain walk, the safehouse's own door (unlocked with the key when it is locked), a
    // climbable window — a returning haul is never stranded in front of a door this project locked itself
    const back = await returnToSafehouse(ctx, safehouse, { clearance: policy.minZombieClearance });
    if (!back.ok) {
      if (back.reason === "too_far") return { status: "escalate", summary: `${safehouse.name} is more than ${MAX_WALK_DISTANCE} tiles away; not walking`, detail: { reason: "safehouse_too_far" } };
      return { status: "failed", summary: `could not reach ${safehouse.name}: ${back.attempts.join("; ") || "unreachable"}`, detail: { reason: "unreachable", attempts: back.attempts } };
    }
    state = await ctx.refresh();
  }

  const excluded = new Set<string>();
  const problems: string[] = [];
  const movedByRoute: Record<string, number> = {};
  const movedNames: string[] = [];
  const missingTotals = new Map<ItemClass, number>();
  let leftovers: Leftover[] = [];
  let lastMarker = -1;

  // a vehicle source (the car at the door) lives outside the usual 12-tile scan and is only listed on request
  const wideScan = request.sourceContainerKey !== undefined && isVehicleKey(request.sourceContainerKey);
  for (let round = 0; round < 50; round++) {
    checkAborted(ctx);
    const containers = await readContainers(ctx, wideScan ? 24 : 12, 4, wideScan ? { includeVehicles: true } : {});
    const source = await sourceItems(ctx, request, containers);
    if (!source.ok) return { status: "escalate", summary: source.problem, detail: { reason: "source_missing" } };

    const plan = planUnload(source.items, containers, { policy: ctx.policy(), sourceKey: source.key, excludedKeys: excluded });
    leftovers = plan.leftovers;
    if (plan.moves.length === 0) break;
    const progressMarker = Object.values(movedByRoute).reduce((sum, count) => sum + count, 0) + excluded.size;
    if (progressMarker === lastMarker) break;
    lastMarker = progressMarker;

    ctx.report(`unloading ${plan.moves.length} item(s), round ${round + 1}`);
    for (const move of plan.moves.slice(0, BATCH_SIZE)) {
      const outcome = await transferItem(ctx, { itemId: move.item.id, from: move.item.container, to: move.destination.containerKey });
      if (outcome.ok) {
        movedByRoute[move.route] = (movedByRoute[move.route] ?? 0) + 1;
        movedNames.push(`${describeItem(move.item)}→${move.destination.type}`);
        // a class with no box of its own in the base goes into the catch-all box and is reported afterwards
        if (move.route === FALLBACK_ROUTE) missingTotals.set(move.itemClass, (missingTotals.get(move.itemClass) ?? 0) + 1);
        // only what came from the pack or a car is new stock; shuffling between base boxes is not
        if (source.key === "inventory" || isVehicleKey(source.key)) ctx.stored?.(move.item);
        continue;
      }
      if (outcome.reason === "vehicle_locked") {
        // the source car cannot be opened: no other destination changes that, and the bridge never breaks in
        const movedSoFar = Object.values(movedByRoute).reduce((sum, count) => sum + count, 0);
        return { status: "escalate", summary: `${move.item.container} is locked; nothing more was taken out`, detail: { reason: "vehicle_locked", moved: movedSoFar, message: outcome.message } };
      }
      excluded.add(move.destination.containerKey);
      problems.push(`${describeItem(move.item)} → ${move.destination.containerKey}: ${outcome.reason}${outcome.message ? ` (${outcome.message})` : ""}`);
      break; // re-plan around the bad container
    }
  }

  const movedTotal = Object.values(movedByRoute).reduce((sum, count) => sum + count, 0);
  // a class without a box of its own in the base is said out loud, not swallowed by the catch-all box
  const missing = [...missingTotals.entries()].map(([itemClass, count]) => ({ itemClass, count, line: missingLine(itemClass, count) }));
  for (const entry of missing) {
    ctx.log("unload_missing_category", { itemClass: entry.itemClass, count: entry.count });
    ctx.feed?.(entry.line);
  }
  const detail = {
    moved: movedTotal,
    byRoute: movedByRoute,
    moves: movedNames,
    problems,
    blockedContainers: [...excluded],
    leftovers: leftovers.map((entry) => `${describeItem(entry.item)}:${entry.reason}`),
    missingCategories: missing.map(({ itemClass, count }) => ({ itemClass, count })),
  };
  if (leftovers.length > 0 || (problems.length > 0 && movedTotal === 0)) {
    return { status: "escalate", summary: `unloaded ${movedTotal}; ${leftovers.length} item(s) have nowhere to go, ${problems.length} problem(s)`, detail: { ...detail, reason: "unload_blocked" } };
  }
  return { status: "done", summary: movedTotal > 0 ? `unloaded ${movedTotal} item(s) into base boxes` : "nothing to unload", detail };
}

async function sourceItems(
  ctx: SkillContext,
  request: UnloadRequest,
  containers: WorldContainer[],
): Promise<{ ok: true; items: GameItem[]; key: string } | { ok: false; problem: string }> {
  const policy = ctx.policy();
  if (request.sourceContainerKey) {
    const container = containers.find((entry) => entry.containerKey === request.sourceContainerKey);
    if (!container) return { ok: false, problem: `source container ${request.sourceContainerKey} is not within reach` };
    const kind = isVehicleContainer(container) ? "vehicle" : "container";
    return { ok: true, items: movableItems(container.items, kind, policy), key: container.containerKey };
  }
  const inventory = await ctx.bridge.inventory();
  return { ok: true, items: movableItems(inventory.items, "inventory", policy), key: "inventory" };
}
