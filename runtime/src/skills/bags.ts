import type { BackBagInfo, GameItem } from "../bridge-types";
import { describeItem } from "../items";
import { waitForActionsIdle, type SkillContext } from "./context";

/**
 * Backpacks found while looting.
 *
 * A bag is only swapped in when it is clearly better than the one on the character's back — a bit more room or a bit less
 * weight is not worth the walk, and a bag that is worse than the current one is left where it is. The swap itself goes
 * through the game's own wear action, and the bridge moves the old bag's contents out first, so nothing is lost.
 */

/** A candidate must offer at least this much more room than the worn bag (relative) … */
export const BAG_CAPACITY_MARGIN = 0.15;
/** … or at least this many percentage points more weight reduction. */
export const BAG_REDUCTION_MARGIN = 10;

/**
 * The game's own slot name for a bag: `InventoryContainer.canBeEquipped().toString()`. On a live B42.22.2 client that is
 * `base:back` (the enum prefix included), not the bare `BACK` this repo's mocks used — the comparison normalises both.
 */
export const bodySlot = (value: string | null | undefined): string => (value ?? "").replace(/^base:/i, "").toLowerCase();

/** A carried, not yet worn backpack (the game's back slot). */
export const isBackBag = (item: GameItem): boolean => item.bag !== undefined && bodySlot(item.bag.canBeEquipped) === "back" && !item.equipped;

/** How much the bag really carries: its capacity, plus a discount proportional to the weight reduction. */
export const bagRoom = (bag: { capacity: number; weightReduction?: number }): number => bag.capacity * (1 + (bag.weightReduction ?? 0) / 100);

export function isBetterBag(candidate: { capacity: number; weightReduction?: number }, current: BackBagInfo | null): boolean {
  if (!current) return true;
  if (current.capacity <= 0) return true;
  const capacityGain = (candidate.capacity - current.capacity) / current.capacity;
  const reductionGain = (candidate.weightReduction ?? 0) - current.weightReduction;
  return capacityGain >= BAG_CAPACITY_MARGIN || reductionGain >= BAG_REDUCTION_MARGIN;
}

/** The best backpack among the items up for grabs, or undefined when none beats the worn one. */
export function bestBagOffered(items: GameItem[], current: BackBagInfo | null): GameItem | undefined {
  return items
    .filter(isBackBag)
    .filter((item) => isBetterBag(item.bag!, current))
    .sort((a, b) => bagRoom(b.bag!) - bagRoom(a.bag!))[0];
}

/** Whether a bag just picked up is worth putting on: a back bag, and clearly better than the one worn. */
export const shouldEquip = (item: GameItem, current: BackBagInfo | null): boolean =>
  isBackBag(item) && item.bag !== undefined && isBetterBag(item.bag, current);

/**
 * Wears a bag the character has just picked up. Returns the bag's name when it is on the back, null when the bridge
 * refused (bag still in another container, no body slot, …) — a failed swap never aborts the loot run.
 */
export async function equipBag(ctx: SkillContext, item: GameItem): Promise<string | null> {
  try {
    const reply = await ctx.bridge.equipBag(item.id);
    await waitForActionsIdle(ctx, 15_000);
    ctx.log("bag_equipped", { item: describeItem(item), slot: reply.slot, movedOut: reply.movedOut ?? 0, alreadyWorn: reply.alreadyWorn === true });
    return item.name;
  } catch (error) {
    ctx.log("bag_equip_failed", { item: describeItem(item), message: (error as Error).message });
    return null;
  }
}
