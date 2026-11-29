import { BridgeError } from "../bridge-client";
import type { BuildingEntrance, BuildingEntry, WorldContainer } from "../bridge-types";
import type { ExploredBuildings } from "../explored";
import { describeItem, isApplianceContainer, isVehicleContainer, pinnedContainerKeys } from "../items";
import { CARRY_LIMIT_RATIO } from "../opportunistic";
import type { Policy } from "../policy";
import { activeCurfew } from "../policy";
import { distance2d, weightRatio, zombiesWithin } from "../world";
import { checkAborted, readContainers, returnToSafehouse, transferItem, waitForActionsIdle, walkTo, type SkillContext, type SkillResult } from "./context";
import { equipBag, isBackBag, shouldEquip } from "./bags";
import { reportAmbient, worthTaking } from "./scavenge";
import { unloadToBase } from "./unload";

export interface NeighborhoodRequest {
  /** Capped at policy.scavengeRadius; measured from the safehouse. */
  radius?: number;
  /** How many buildings one run may visit before it goes home for good (default 4). */
  maxBuildings?: number;
  /** Sort the haul into the base boxes at the end (default true). */
  thenUnload?: boolean;
}

/**
 * Doorstep zombie reconnaissance: a building is "dangerous" (and skipped, ledger `skipped_danger`) when two or more
 * zombies are inside, three or more are standing around it (6 tiles), or four or more in total.
 */
export const DANGER_INSIDE = 2;
export const DANGER_AROUND = 3;
export const DANGER_TOTAL = 4;

export const isDangerous = (building: Pick<BuildingEntry, "zombiesInside" | "zombiesAround6">): boolean =>
  building.zombiesInside >= DANGER_INSIDE || building.zombiesAround6 >= DANGER_AROUND || building.zombiesInside + building.zombiesAround6 >= DANGER_TOTAL;

const BUILDING_PAD = 1;

const containsPoint = (building: BuildingEntry, x: number, y: number): boolean => x >= building.minX && x <= building.maxX + BUILDING_PAD && y >= building.minY && y <= building.maxY + BUILDING_PAD;

/** Nearest-to-home first: an unvisited, loaded house inside the radius that is not the safehouse itself. */
export function pickCandidate(
  buildings: BuildingEntry[],
  context: { policy: Policy; explored: ExploredBuildings; radius: number; skip?: ReadonlySet<number> },
): BuildingEntry | undefined {
  const home = context.policy.safehouse;
  if (!home) return undefined;
  return buildings
    .filter(
      (building) =>
        building.residential &&
        building.loaded &&
        !context.skip?.has(building.defId) &&
        context.explored.eligible(building.defId) &&
        !(home.buildingId != null && building.buildingId === home.buildingId) &&
        !(home.buildingDefId != null && building.buildingDefId === home.buildingDefId) &&
        !containsPoint(building, home.x, home.y) &&
        distance2d(building.centerX, building.centerY, home.x, home.y) <= context.radius &&
        building.entrances.doors + building.entrances.windows > 0,
    )
    .sort((a, b) => distance2d(a.centerX, a.centerY, home.x, home.y) - distance2d(b.centerX, b.centerY, home.x, home.y))[0];
}

/**
 * The way in: an unlocked, unbarricaded door first (already open ones before closed ones), then a window the bridge may
 * climb (unlocked, not barricaded, not smashed). Locked doors and windows are never forced or smashed.
 */
export function entrancesInOrder(building: Pick<BuildingEntry, "entrances">): BuildingEntrance[] {
  const list = building.entrances.list;
  const doors = list.filter((entry) => entry.type === "door" && !entry.locked && !entry.barricaded).sort((a, b) => Number(b.open) - Number(a.open));
  const windows = list.filter((entry) => entry.type === "window" && entry.climbable);
  return [...doors, ...windows];
}

type VisitOutcome = "cleared" | "heavy" | "danger" | "locked_all" | "interrupted";

interface Visit {
  outcome: VisitOutcome;
  /** For `interrupted`: why. */
  why?: "zombie" | "curfew" | "focus";
  taken: string[];
  /** Backpacks that were put on during the visit. */
  bags: string[];
  searched: number;
  note: string;
}

function guardReason(ctx: SkillContext, state: Awaited<ReturnType<SkillContext["refresh"]>>): "zombie" | "curfew" | "focus" | null {
  const policy = ctx.policy();
  if (policy.focus !== "scavenge") return "focus";
  if (activeCurfew(policy, state.timeOfDay)) return "curfew";
  if (zombiesWithin(state, policy.minZombieClearance).length > 0) return "zombie";
  return null;
}

async function buildingNow(ctx: SkillContext, defId: number, radius: number): Promise<BuildingEntry | undefined> {
  return (await ctx.bridge.buildings(radius)).buildings.find((entry) => entry.defId === defId);
}

/** Polls until the character is inside again and its action queue is empty, or the time is up. */
async function waitUntilInside(ctx: SkillContext, timeoutMs: number): Promise<void> {
  const deadline = ctx.clock.now() + timeoutMs;
  for (;;) {
    checkAborted(ctx);
    const state = await ctx.refresh();
    if (!state.isOutside && state.currentActions.length === 0) return;
    if (ctx.clock.now() >= deadline) return;
    await ctx.clock.sleep(ctx.pollMs, ctx.signal);
  }
}

/** Walks to the entrance and gets through it. Returns null on success or the reason it did not work. */
async function getInside(ctx: SkillContext, building: BuildingEntry, entrance: BuildingEntrance): Promise<"ok" | "danger" | "blocked"> {
  const policy = ctx.policy();
  ctx.report(`走到入口 ${entrance.type === "door" ? "门" : "窗"}`);
  const outcome = await walkTo(ctx, { x: entrance.x + 0.5, y: entrance.y + 0.5, z: entrance.z }, { clearance: policy.minZombieClearance, timeoutMs: 60_000 });
  if (!outcome.arrived) return outcome.move.status === "aborted_zombie" ? "danger" : "blocked";

  // doorstep recon: look again now that we are here
  const fresh = await buildingNow(ctx, building.defId, 12).catch(() => undefined);
  if (fresh && isDangerous(fresh)) return "danger";

  try {
    if (entrance.type === "door") {
      if (!entrance.open) {
        await ctx.bridge.doorToggle({ objectKey: entrance.objectKey, op: "open" });
        await waitForActionsIdle(ctx, 15_000);
      }
    } else {
      const reply = await ctx.bridge.climbWindow(entrance.objectKey);
      await waitForActionsIdle(ctx, 20_000);
      // B42 online, found live: the climb itself is an animation that never shows in `currentActions` (the queue looks
      // empty at once), and a closed window is opened first with the climb queued only after the server confirmed the
      // open. So the queue says nothing here: keep looking until we really are inside.
      await waitUntilInside(ctx, reply.deferredClimb ? 15_000 : 8_000);
    }
  } catch (error) {
    if (error instanceof BridgeError && error.kind === "http" && !error.notInGame) {
      ctx.log("neighborhood_entrance_refused", { key: entrance.objectKey, code: error.code, message: error.message });
      return "blocked";
    }
    throw error;
  }
  const state = await ctx.refresh();
  if (entrance.type === "window" && state.isOutside) return "blocked";
  return "ok";
}

/** Searches every box and floor pile of one house, nearest first, until nothing is left or the pack is 75 % full. */
async function searchHouse(ctx: SkillContext, building: BuildingEntry): Promise<Visit> {
  const visited = new Set<string>();
  const taken: string[] = [];
  const bags: string[] = [];
  const width = building.maxX - building.minX + 1;
  const depth = building.maxY - building.minY + 1;
  const scanRadius = Math.min(24, Math.max(6, Math.max(width, depth) + 2));
  let searched = 0;
  for (;;) {
    checkAborted(ctx);
    let state = await ctx.refresh();
    const stop = guardReason(ctx, state);
    if (stop) return { outcome: "interrupted", why: stop, taken, bags, searched, note: "中途停下" };
    if (weightRatio(state) > CARRY_LIMIT_RATIO) return { outcome: "heavy", taken, bags, searched, note: "背包快满了" };

    const policy = ctx.policy();
    const containers = await readContainers(ctx, scanRadius, 4, { includeFloor: true });
    reportAmbient(ctx, containers, state);
    const pinned = pinnedContainerKeys(policy);
    const candidates = containers
      .filter(
        (container: WorldContainer) =>
          container.itemCount > 0 &&
          container.z === state.z &&
          !visited.has(container.containerKey) &&
          !pinned.has(container.containerKey) &&
          !isVehicleContainer(container) &&
          !isApplianceContainer(container, policy.hardSafety.forbiddenApplianceTypes) &&
          containsPoint(building, container.x, container.y),
      )
      .sort((a, b) => a.distance - b.distance);
    const next = candidates[0];
    if (!next) return { outcome: "cleared", taken, bags, searched, note: "整栋搜完" };

    visited.add(next.containerKey);
    searched += 1;
    ctx.report(`翻 ${next.type === "floor" ? "地上的东西" : "箱柜"}`);
    let weight = state.inventoryWeight;
    let leftForWeight = false;
    // a better backpack goes first: it raises the carry limit for the rest of this box; anything not clearly better
    // than the worn bag stays where it is
    const loot = next.items
      .filter((entry) => worthTaking(entry, policy))
      .filter((entry) => !isBackBag(entry) || shouldEquip(entry, state.backBag ?? null))
      .sort((a, b) => Number(isBackBag(b)) - Number(isBackBag(a)));
    for (const item of loot) {
      if ((weight + item.weight) / state.maxWeight > CARRY_LIMIT_RATIO) {
        leftForWeight = true; // a lighter item further down may still fit
        continue;
      }
      const outcome = await transferItem(ctx, { itemId: item.id, from: next.containerKey, to: "inventory" });
      if (outcome.ok) {
        weight += item.weight;
        taken.push(describeItem(item));
        ctx.scanner.markHandled(item.id);
      } else ctx.log("neighborhood_take_failed", { item: describeItem(item), reason: outcome.reason });
      state = await ctx.refresh();
      const interrupted = guardReason(ctx, state);
      if (interrupted) return { outcome: "interrupted", why: interrupted, taken, bags, searched, note: "中途停下" };
      if (outcome.ok && isBackBag(item)) {
        // nothing dangerous in the warning distance: try the new bag on here
        const worn = await equipBag(ctx, item);
        if (worn) bags.push(worn);
      }
    }
    // something worth taking stayed behind because the pack is full: this house is not finished
    if (leftForWeight) return { outcome: "heavy", taken, bags, searched, note: "背包放不下了" };
  }
}

async function visitBuilding(ctx: SkillContext, building: BuildingEntry): Promise<Visit> {
  const ways = entrancesInOrder(building);
  if (ways.length === 0) return { outcome: "locked_all", taken: [], bags: [], searched: 0, note: "门窗全锁或封板" };
  for (const entrance of ways.slice(0, 3)) {
    checkAborted(ctx);
    const inside = await getInside(ctx, building, entrance);
    if (inside === "danger") return { outcome: "danger", taken: [], bags: [], searched: 0, note: "门口僵尸太多" };
    if (inside === "ok") return searchHouse(ctx, building);
  }
  return { outcome: "locked_all", taken: [], bags: [], searched: 0, note: "进不去" };
}

/**
 * Found live (B42, a house whose door was locked): the path finder lets the character out through a locked door from the
 * inside, but a locked door cannot be passed from the outside, so the way back ended "4 tiles short". Before leaving, every
 * locked exterior door of the safehouse is unlocked from the inside (standing inside is all the game asks for); the shelter
 * routine locks them again once the character is home.
 */
async function unlockHomeDoors(ctx: SkillContext): Promise<void> {
  const state = await ctx.refresh();
  if (state.isOutside) return;
  const home = (await ctx.bridge.buildings(14)).buildings.find((entry) => entry.playerInside);
  if (!home) return;
  for (const entrance of home.entrances.list.filter((entry) => entry.type === "door" && entry.locked && !entry.barricaded)) {
    checkAborted(ctx);
    try {
      await ctx.bridge.doorToggle({ objectKey: entrance.objectKey, op: "unlock" });
      await waitForActionsIdle(ctx, 10_000);
      ctx.log("neighborhood_home_door_unlocked", { key: entrance.objectKey });
    } catch (error) {
      if (!(error instanceof BridgeError && error.kind === "http" && !error.notInGame)) throw error;
      ctx.log("neighborhood_home_door_unlock_refused", { key: entrance.objectKey, code: error.code });
    }
  }
}

/**
 * Home from wherever the run ended: the shared {@link returnToSafehouse} (plain walk → the safehouse's own door
 * unlocked with the key when it is locked → a climbable window), so a house locked by `shelter_and_lock` no longer
 * turns «took N item(s)» into «could not get back to home».
 */
async function returnHome(ctx: SkillContext): Promise<boolean> {
  const safehouse = ctx.policy().safehouse;
  if (!safehouse) return false;
  const outcome = await returnToSafehouse(ctx, safehouse, { clearance: 0 });
  ctx.log("neighborhood_home_return", { ok: outcome.ok, via: outcome.via, opening: outcome.opening ?? null, attempts: outcome.attempts });
  return outcome.ok;
}

/**
 * scavenge_neighborhood — leaves the safehouse and goes through the neighbouring houses one by one: the nearest
 * unsearched house inside scavengeRadius (centre = safehouse), a doorstep zombie count (too many → `skipped_danger`, on to
 * the next house), only unlocked doors or climbable windows (everything locked → `locked_all`; glass is never smashed),
 * every box plus the loose items on the floor (wishlist and treasure table apply), home to unload at 75 % load or when a
 * house is done (→ `cleared`). Curfew, a zombie in the warning distance or a focus other than "scavenge" end the run.
 */
export async function scavengeNeighborhood(ctx: SkillContext, request: NeighborhoodRequest = {}): Promise<SkillResult> {
  const startPolicy = ctx.policy();
  const safehouse = startPolicy.safehouse;
  if (!safehouse) return { status: "escalate", summary: "no safehouse configured in policy", detail: { reason: "no_safehouse" } };
  const radius = Math.min(request.radius ?? startPolicy.scavengeRadius, startPolicy.scavengeRadius);
  const maxBuildings = Math.max(1, request.maxBuildings ?? 4);

  await unlockHomeDoors(ctx);

  const taken: string[] = [];
  const equippedBags: string[] = [];
  const cleared: number[] = [];
  const skipped: number[] = [];
  const lockedAll: number[] = [];
  /** Houses this run is done with (finished, or emptied as far as it can be). */
  const attempted = new Set<number>();
  let stopReason: "none_left" | "max_buildings" | "zombie" | "curfew" | "focus" = "none_left";
  /** Houses counted against `maxBuildings`: cleared, skipped for zombies or locked up. */
  let finished = 0;
  /** The house being emptied right now; kept across the trips home while the pack is full. */
  let current: BuildingEntry | undefined;
  let trips = 0;
  let guard = 0;

  tour: for (;;) {
    // a net only: every round either finishes a house, switches to another one, or ends the run
    if (++guard > maxBuildings * 6 + 6) break;
    checkAborted(ctx);
    const state = await ctx.refresh();
    const stop = guardReason(ctx, state);
    if (stop) {
      stopReason = stop;
      break;
    }
    if (weightRatio(state) > CARRY_LIMIT_RATIO) {
      // full: home, unload, then carry on with the same house — a trip home is not a finished building
      if (!(await returnHome(ctx))) break;
      const unload = await unloadToBase(ctx);
      ctx.log("neighborhood_unloaded", { status: unload.status, summary: unload.summary });
      continue;
    }
    if (!current) {
      if (finished >= maxBuildings) {
        stopReason = "max_buildings";
        break;
      }
      // the house list is measured from the character, so look as far as the safehouse radius reaches from here
      const lookRadius = Math.min(120, Math.ceil(radius + distance2d(state.x, state.y, safehouse.x, safehouse.y)));
      const listing = await ctx.bridge.buildings(lookRadius);
      const target = pickCandidate(listing.buildings, { policy: ctx.policy(), explored: ctx.explored, radius, skip: attempted });
      if (!target) break;
      if (isDangerous(target)) {
        const where = { x: target.centerX, y: target.centerY };
        attempted.add(target.defId);
        finished += 1;
        skipped.push(target.defId);
        ctx.explored.set(target.defId, "skipped_danger", { ...where, note: `僵尸多：里面${target.zombiesInside}只，周围${target.zombiesAround6}只` });
        continue;
      }
      current = target;
    }

    const target = current;
    const where = { x: target.centerX, y: target.centerY };
    ctx.report(`去 ${Math.round(target.centerX)},${Math.round(target.centerY)} 附近的民宅`);
    const visit = await visitBuilding(ctx, target);
    taken.push(...visit.taken);
    equippedBags.push(...visit.bags);
    switch (visit.outcome) {
      case "cleared":
        current = undefined;
        attempted.add(target.defId);
        finished += 1;
        cleared.push(target.defId);
        ctx.explored.set(target.defId, "cleared", { ...where, note: `搜了${visit.searched}处，拿到${visit.taken.length}件` });
        break;
      case "heavy":
        trips += 1; // the pack filled up: unload and come back to the same house
        if (!(await returnHome(ctx))) {
          current = undefined;
          break tour;
        }
        await unloadToBase(ctx).then((unload) => ctx.log("neighborhood_unloaded", { status: unload.status, summary: unload.summary }));
        if (visit.taken.length === 0) {
          // a round that brought nothing home cannot be improved by another walk: leave the house for a later run
          attempted.add(target.defId);
          current = undefined;
        }
        break;
      case "danger":
        current = undefined;
        attempted.add(target.defId);
        finished += 1;
        skipped.push(target.defId);
        ctx.explored.set(target.defId, "skipped_danger", { ...where, note: visit.note });
        break;
      case "locked_all":
        current = undefined;
        attempted.add(target.defId);
        finished += 1;
        lockedAll.push(target.defId);
        ctx.explored.set(target.defId, "locked_all", { ...where, note: visit.note });
        break;
      case "interrupted":
        stopReason = visit.why ?? "zombie";
        break tour;
    }
  }

  const home = await returnHome(ctx);
  const detail = { taken, equippedBags, cleared, skippedDanger: skipped, lockedAll, housesFinished: finished, trips, stopReason, backAtBase: home };
  if (!home) return { status: "failed", summary: `took ${taken.length} item(s) (${stopReason}) but could not get back to ${safehouse.name}`, detail: { ...detail, reason: "unreachable" } };
  if (cleared.length === 0 && taken.length === 0 && skipped.length === 0 && lockedAll.length === 0) {
    return { status: "done", summary: stopReason === "none_left" ? "no unsearched house in range" : `stopped (${stopReason}) before searching a house`, detail: { ...detail, reason: stopReason === "none_left" ? "nothing_to_search" : undefined } };
  }
  const bagNote = equippedBags.length > 0 ? `, wore ${equippedBags.join(", ")}` : "";
  const summaryBase = `${cleared.length} house(s) cleared, ${skipped.length} skipped for zombies, ${lockedAll.length} locked up; took ${taken.length} item(s)${bagNote} (${stopReason})`;
  if (request.thenUnload === false || taken.length === 0) return { status: "done", summary: `${summaryBase}; back at ${safehouse.name}`, detail };
  const unload = await unloadToBase(ctx);
  return { status: unload.status === "done" ? "done" : unload.status, summary: `${summaryBase}; ${unload.summary}`, detail: { ...detail, unload: unload.detail } };
}
