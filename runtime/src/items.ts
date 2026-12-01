import type { GameItem, WorldContainer } from "./bridge-types";
import type { ItemClass, Policy, StorageMap, TreasureEntry, WishlistEntry } from "./policy";

const patternCache = new Map<string, RegExp>();

/** Case-insensitive regex from a policy string; an invalid regex degrades to a literal substring match. */
export function compilePattern(source: string): RegExp {
  let compiled = patternCache.get(source);
  if (!compiled) {
    try {
      compiled = new RegExp(source, "i");
    } catch {
      compiled = new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
    patternCache.set(source, compiled);
  }
  return compiled;
}

export const matchesPattern = (item: Pick<GameItem, "fullType" | "name">, source: string): boolean => {
  const pattern = compilePattern(source);
  return pattern.test(item.fullType) || pattern.test(item.name);
};

export function matchWishlist(item: GameItem, wishlist: WishlistEntry[]): WishlistEntry | undefined {
  return wishlist.find((entry) => matchesPattern(item, entry.match));
}

export function matchTreasure(item: GameItem, filter: TreasureEntry[]): TreasureEntry | undefined {
  return filter.find((entry) => matchesPattern(item, entry.match));
}

const MEDICAL_PATTERN = /Bandage|Pills|Antibiotic|Disinfectant|Tweezers|Suture|Splint|Painkiller|Vitamins|Ointment|Cotton|Alcohol|Antidep|FirstAid|Medic/i;
const CLOTHING_CATEGORIES = new Set(["Clothing"]);

export function isFood(item: GameItem): boolean {
  return item.category === "Food" || item.food !== undefined;
}

export function isFluidContainer(item: GameItem): boolean {
  return item.fluid !== undefined;
}

const FUEL_PATTERN = /Petrol|Gasoline|Gas ?Can|Jerry ?Can|Diesel|Kerosene|Fuel/i;

/** A can/barrel holding fuel (never a drink): by its liquid ("Petrol", "Gasoline"...) or, for an empty can, by its name. */
export function isFuelContainer(item: Pick<GameItem, "fullType" | "name" | "fluid">): boolean {
  if (item.fluid === undefined) return false;
  if (item.fluid.primary && FUEL_PATTERN.test(item.fluid.primary)) return true;
  return FUEL_PATTERN.test(`${item.fullType} ${item.name}`);
}

export function classifyItem(item: GameItem, map: StorageMap): ItemClass {
  if (item.medical || MEDICAL_PATTERN.test(item.fullType)) return "medical";
  if (item.book || item.category === "Literature") return "book";
  if (isFood(item)) return matchesPattern(item, map.dryFoodPattern) || item.food?.sealed ? "food_dry" : "food_perishable";
  if (isFuelContainer(item)) return "tool_weapon";
  if (isFluidContainer(item) && (item.fluid?.amount ?? 0) > 0) return "drink";
  if (CLOTHING_CATEGORIES.has(item.category)) return "clothing";
  if (item.category === "Weapon" || item.category === "Tool" || item.category === "Instrument") return "tool_weapon";
  return "misc";
}

/** Safe to eat straight away: mirrors the bridge's own `/action/eat` filter. */
export function isSafeFood(item: GameItem): boolean {
  const food = item.food;
  if (!food) return false;
  if (food.rotten || food.poison || food.tainted || food.burnt || food.frozen || food.sealed) return false;
  if (food.dangerousUncooked && !food.cooked) return false;
  return (food.hungerChange ?? 0) < 0;
}

export function isCleanDrink(item: GameItem): boolean {
  const fluid = item.fluid;
  if (!fluid) return false;
  return (fluid.amount ?? 0) > 0 && fluid.cleanWater === true && !fluid.tainted && !fluid.poisonous;
}

/**
 * B42 vision-correcting glasses: on a character who is not short-sighted they blur the edges of the picture (found live 2026-12-01).
 * Matched on the exact `fullType`; safety goggles, sunglasses, aviators and shooting glasses are not in the list.
 */
const PRESCRIPTION_GLASSES = new Set(["Glasses_Normal", "Glasses_Reading", "Glasses_Prescription", "Glasses_CatsEye", "Glasses_Eyepatch"]);
export function isPrescriptionGlasses(item: { fullType?: string } | string | null | undefined): boolean {
  const fullType = typeof item === "string" ? item : item?.fullType;
  if (typeof fullType !== "string") return false;
  return PRESCRIPTION_GLASSES.has(fullType.replace(/^Base\./, ""));
}

export function isUsableBandage(item: GameItem): boolean {
  return item.medical?.canBandage === true && !/Dirty/i.test(item.fullType);
}

/**
 * Whether the character can stop a bleeding wound with this item, exactly as `dressWounds` goes about it: a clean dressing it carries
 * (`/action/bandage`), a carried garment or sheet that is not a favourite (torn first), or - when nothing else is left and the
 * character is bleeding - a worn garment the bridge would take off and tear (`rippableWorn`, never shoes / bags / hats / favourites).
 * The script's `hasBandage` is this and nothing else.
 */
export function canDressWith(item: GameItem): boolean {
  if (isUsableBandage(item)) return true;
  if (item.favorite) return false;
  return item.equipped ? item.rippableWorn !== undefined : item.rippable !== undefined;
}

export function containerFreeWeight(container: Pick<WorldContainer, "capacity" | "items">): number {
  const used = container.items.reduce((sum, item) => sum + item.weight, 0);
  return container.capacity - used;
}

export function describeItem(item: GameItem): string {
  return `${item.name}(${item.fullType.replace(/^Base\./, "")})`;
}

export function carriedCount(items: GameItem[], entry: WishlistEntry): number {
  return items.filter((item) => matchesPattern(item, entry.match)).length;
}

export function isApplianceContainer(container: Pick<WorldContainer, "type" | "object" | "sprite">, forbiddenTypes: string[]): boolean {
  const type = container.type.toLowerCase();
  return forbiddenTypes.some((forbidden) => type.includes(forbidden.toLowerCase()));
}

/** Vehicle containers: `vehicle:<id>:<part>` (M2.5 bridge) and the older `veh:` form. */
export const isVehicleKey = (key: string): boolean => key.startsWith("vehicle:") || key.startsWith("veh:");

export const isVehicleContainer = (container: Pick<WorldContainer, "containerKey">): boolean => isVehicleKey(container.containerKey);

/** A pile of loose items on the ground (`floor:x,y,z`), only ever a pick-up source. */
export const isFloorContainer = (container: Pick<WorldContainer, "containerKey">): boolean => container.containerKey.startsWith("floor:");

export function pinnedContainerKeys(policy: Policy): Set<string> {
  const keys = new Set<string>();
  for (const route of policy.storageMap.routes) for (const key of route.containerKeys ?? []) keys.add(key);
  for (const key of policy.storageMap.fallback.containerKeys ?? []) keys.add(key);
  return keys;
}
