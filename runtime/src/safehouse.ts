import type { PlayerState, WorldContainer } from "./bridge-types";
import { isApplianceContainer, isFloorContainer, isVehicleContainer } from "./items";
import { DEFAULT_SAFEHOUSE_RADIUS, type Safehouse, type StorageMap } from "./policy";
import { distance2d } from "./world";

export interface StorageScan {
  storageMap: StorageMap;
  /** How many containers were pinned per route (and to the fallback box), for the owner's confirmation line. */
  summary: Array<{ id: string; label: string; containers: number }>;
  considered: number;
}

/**
 * Builds the initial storage map of a freshly chosen safehouse from the containers around the character: every fridge,
 * freezer, cupboard, shelf, bookcase and storage box in range is pinned (`containerKeys`) to the first route that
 * accepts its type; leftovers that fit the fallback box types become fallback boxes. Everything else about the current
 * storage map (patterns, route labels, blacklist) is kept; old pinned keys are dropped because they belong to the old house.
 */
export function scanStorage(containers: WorldContainer[], current: StorageMap, centre: { x: number; y: number; z: number }, radius: number, forbiddenAppliances: string[]): StorageScan {
  const usable = containers
    .filter((container) => container.z === centre.z && distance2d(container.x, container.y, centre.x, centre.y) <= radius + 2)
    .filter((container) => !isVehicleContainer(container) && !isFloorContainer(container) && !isApplianceContainer(container, forbiddenAppliances))
    .sort((a, b) => distance2d(a.x, a.y, centre.x, centre.y) - distance2d(b.x, b.y, centre.x, centre.y));

  const taken = new Set<string>();
  const pin = (types: string[]): string[] => {
    const wanted = new Set(types.map((type) => type.toLowerCase()));
    const keys: string[] = [];
    for (const container of usable) {
      if (taken.has(container.containerKey) || !wanted.has(container.type.toLowerCase())) continue;
      taken.add(container.containerKey);
      keys.push(container.containerKey);
    }
    return keys;
  };

  const routes = current.routes.map((route) => ({ ...route, containerKeys: pin(route.containerTypes) }));
  const fallbackKeys = pin(current.fallback.containerTypes);
  const storageMap: StorageMap = { ...current, routes, fallback: { ...current.fallback, containerKeys: fallbackKeys } };
  const summary = [
    ...routes.map((route) => ({ id: route.id, label: route.label, containers: route.containerKeys.length })),
    { id: "fallback", label: current.fallback.label, containers: fallbackKeys.length },
  ];
  return { storageMap, summary, considered: usable.length };
}

/** The safehouse record for "the building I am standing in right now". */
export function safehouseFromState(state: Pick<PlayerState, "x" | "y" | "z" | "buildingId"> & { buildingDefId?: string | null }, options: { name?: string; radius?: number } = {}): Safehouse {
  return {
    name: options.name?.trim() || "安全屋",
    x: Math.round(state.x * 10) / 10,
    y: Math.round(state.y * 10) / 10,
    z: state.z,
    radius: options.radius ?? DEFAULT_SAFEHOUSE_RADIUS,
    buildingId: state.buildingId ?? null,
    // set_safehouse_here remembers the map-stable building, so every later session recognises home without re-seeding
    ...(state.buildingDefId ? { buildingDefId: state.buildingDefId } : {}),
  };
}
