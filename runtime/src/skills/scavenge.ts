import type { GameItem, PlayerState, WorldContainer } from "../bridge-types";
import { classifyItem, describeItem, isApplianceContainer, isVehicleContainer, matchTreasure, matchesPattern, pinnedContainerKeys } from "../items";
import { CARRY_LIMIT_RATIO, describeOpportunity, describeSpot } from "../opportunistic";
import type { Policy } from "../policy";
import { activeCurfew } from "../policy";
import { distance2d, inSafehouse, weightRatio, zombiesWithin } from "../world";
import { checkAborted, readContainers, returnToSafehouse, tooFarToWalk, transferItem, walkTo, type SkillContext, type SkillResult } from "./context";
import { equipBag, isBackBag, shouldEquip } from "./bags";
import { unloadToBase } from "./unload";

export interface ScavengeRequest {
  /** Capped at policy.scavengeRadius. */
  radius?: number;
  /** After going home, sort the haul into the base boxes (default true). */
  thenUnload?: boolean;
}

/** Worth carrying home: not clothing, not spoiled food, not already worn, and not something L2 asked to be consulted on. */
export function worthTaking(item: GameItem, policy: Policy): boolean {
  if (item.equipped) return false;
  if (item.food?.rotten || item.food?.poison) return false;
  const wished = policy.wishlist.find((entry) => matchesPattern(item, entry.match));
  if (wished?.mode === "ask_l2") return false;
  if (wished || matchTreasure(item, policy.treasureFilter)) return true;
  if (policy.scavengeIgnore.some((pattern) => matchesPattern(item, pattern))) return false;
  return classifyItem(item, policy.storageMap) !== "clothing";
}

function candidateContainers(containers: WorldContainer[], policy: Policy, state: PlayerState, radius: number, visited: ReadonlySet<string>): WorldContainer[] {
  const pinned = pinnedContainerKeys(policy);
  const centre = policy.safehouse ?? { x: state.x, y: state.y };
  return containers
    .filter(
      (container) =>
        container.itemCount > 0 &&
        container.z === state.z &&
        !visited.has(container.containerKey) &&
        !pinned.has(container.containerKey) &&
        !isVehicleContainer(container) &&
        !isApplianceContainer(container, policy.hardSafety.forbiddenApplianceTypes) &&
        distance2d(container.x, container.y, centre.x, centre.y) <= radius,
    )
    .sort((a, b) => a.distance - b.distance);
}

/**
 * scavenge_nearby — the careful scavenger: only inside scavengeRadius, a zombie-clearance check before every box,
 * stop at 75 % carry weight or when the area is searched, then return to base (and unload).
 */
export async function scavengeNearby(ctx: SkillContext, request: ScavengeRequest = {}): Promise<SkillResult> {
  const startPolicy = ctx.policy();
  const safehouse = startPolicy.safehouse;
  if (!safehouse) return { status: "escalate", summary: "no safehouse configured in policy", detail: { reason: "no_safehouse" } };
  const radius = Math.min(request.radius ?? startPolicy.scavengeRadius, startPolicy.scavengeRadius);

  const visited = new Set<string>();
  const taken: string[] = [];
  const equippedBags: string[] = [];
  const searched: string[] = [];
  let stopReason: "searched_everything" | "heavy" | "zombie" | "curfew" = "searched_everything";

  search: for (;;) {
    checkAborted(ctx);
    let state = await ctx.refresh();
    const containers = await readContainers(ctx, Math.min(12, Math.max(1, Math.ceil(radius))));
    reportAmbient(ctx, containers, state);
    const candidates = candidateContainers(containers, ctx.policy(), state, radius, visited);
    if (candidates.length === 0) break;

    for (const container of candidates) {
      checkAborted(ctx);
      state = await ctx.refresh();
      const policy = ctx.policy();
      if (activeCurfew(policy, state.timeOfDay)) {
        stopReason = "curfew";
        break search;
      }
      if (zombiesWithin(state, policy.minZombieClearance).length > 0) {
        stopReason = "zombie";
        break search;
      }
      if (weightRatio(state) > CARRY_LIMIT_RATIO) {
        stopReason = "heavy";
        break search;
      }
      visited.add(container.containerKey);
      ctx.report(`searching ${container.type} @${Math.round(container.x)},${Math.round(container.y)}`);
      const fresh = (await readContainers(ctx, Math.min(12, Math.max(1, Math.ceil(container.distance) + 1)))).find((entry) => entry.containerKey === container.containerKey) ?? container;
      searched.push(`${fresh.type}:${fresh.itemCount}`);

      let weight = state.inventoryWeight;
      // a better backpack goes first: it raises the carry limit for everything the box still holds; a bag that is not
      // clearly better than the worn one stays where it is
      const loot = fresh.items
        .filter((entry) => worthTaking(entry, policy))
        .filter((entry) => !isBackBag(entry) || shouldEquip(entry, state.backBag ?? null))
        .sort((a, b) => Number(isBackBag(b)) - Number(isBackBag(a)));
      for (const item of loot) {
        if ((weight + item.weight) / state.maxWeight > CARRY_LIMIT_RATIO) {
          stopReason = "heavy";
          continue; // a lighter item further down may still fit
        }
        const outcome = await transferItem(ctx, { itemId: item.id, from: fresh.containerKey, to: "inventory" });
        if (outcome.ok) {
          weight += item.weight;
          taken.push(describeItem(item));
          ctx.scanner.markHandled(item.id);
        } else ctx.log("scavenge_take_failed", { item: describeItem(item), reason: outcome.reason });
        state = await ctx.refresh();
        if (zombiesWithin(state, ctx.policy().minZombieClearance).length > 0) {
          stopReason = "zombie";
          break search;
        }
        if (outcome.ok && shouldEquip(item, state.backBag ?? null)) {
          // nothing near: try the new bag on now, while the box is still open
          const worn = await equipBag(ctx, item);
          if (worn) equippedBags.push(worn);
        }
      }
      if (stopReason === "heavy") break search;
    }
  }

  const home = await goHome(ctx);
  const bagNote = equippedBags.length > 0 ? `, wore ${equippedBags.join(", ")}` : "";
  const base = { searchedContainers: searched, taken, equippedBags, stopReason, backAtBase: home };
  if (!home) return { status: "failed", summary: `took ${taken.length} item(s) (${stopReason}) but could not get back to ${safehouse.name}`, detail: { ...base, reason: "unreachable" } };
  if (request.thenUnload === false || taken.length === 0) {
    return { status: "done", summary: `scavenged ${taken.length} item(s) from ${searched.length} container(s) (${stopReason})${bagNote}; back at ${safehouse.name}`, detail: base };
  }
  const unload = await unloadToBase(ctx);
  return {
    status: unload.status === "done" ? "done" : unload.status,
    summary: `scavenged ${taken.length} item(s) from ${searched.length} container(s) (${stopReason})${bagNote}; ${unload.summary}`,
    detail: { ...base, unload: unload.detail },
  };
}

export async function goHome(ctx: SkillContext): Promise<boolean> {
  const safehouse = ctx.policy().safehouse;
  if (!safehouse) return false;
  const state = await ctx.refresh();
  if (inSafehouse(state, safehouse)) return true;
  if (tooFarToWalk(state, safehouse)) return false;
  // clearance 0: if a zombie shows up on the way home, running past the guard is still better than standing still
  const outcome = await returnToSafehouse(ctx, safehouse, { clearance: 0 });
  if (!outcome.ok) ctx.log("scavenge_go_home_failed", { reason: outcome.reason ?? null, attempts: outcome.attempts });
  return outcome.ok;
}

/** The side scan: wishlist/treasure matches found while looking at containers are reported to L2 for free. */
export function reportAmbient(ctx: SkillContext, containers: WorldContainer[], state: PlayerState): void {
  const report = ctx.scanner.scan(containers, { carried: [], weight: state.inventoryWeight, maxWeight: state.maxWeight, allowGrab: false, atBase: inSafehouse(state, ctx.policy().safehouse) });
  for (const spot of report.spots) ctx.emit({ kind: "SPOT", text: describeSpot(spot) });
  for (const opportunity of report.opportunities) ctx.emit({ kind: "OPPORTUNITY", text: describeOpportunity(opportunity) });
}
