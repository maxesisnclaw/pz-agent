/**
 * The 4 Hz hot-swappable script layer: the contract between the runtime and the JS the evolver writes.
 *
 * Three layers share the body (docs/runtime-architecture.md):
 *   - the bridge's 60 Hz cerebellum (Java, never changes at run time): physics, kiting, fuses;
 *   - this layer: a sandboxed script with two pure functions, `reflex(snap, mem)` and `dmn(snap, mem)`, evaluated about every
 *     250 ms against a frozen snapshot of the world. It answers with ONE whitelisted action (or null = hands off);
 *   - the thinking layer (L2): writes the plan, and after a death rewrites this script.
 *
 * Nothing here talks to the bridge or the clock. `validateAction` is the only door an output goes through.
 */

export const COMPASS_DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type CompassDir = (typeof COMPASS_DIRS)[number];

export const COMBAT_STANCES = ["clear_pocket", "lure_to_fence", "hold_doorway", "peel_retreat"] as const;
export type ScriptStance = (typeof COMBAT_STANCES)[number];

export const PLAN_KINDS = ["combat", "navigate", "interact", "idle", "waiting_plan"] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

/** One zombie of the picture. `dx`/`dy` are tile offsets from the character (+x east, +y south, as the game's map). */
export interface SnapZombie {
  id: number;
  dx: number;
  dy: number;
  dist: number;
  /** Tiles per second it has been moving at (0 = standing still / unknown). */
  speed: number;
  /** On the ground (shoved or knocked down): will stand up again. */
  down: boolean;
  /** A crawler: stays on the ground, still bites at close range. */
  crawling: boolean;
  /** A wall or a shut door is between it and the character: it can neither reach nor see the character right now. */
  walled: boolean;
  /** Standing about without having noticed the character (not hunting it). */
  dormant: boolean;
  /** It has the character as its target. */
  targetPlayer: boolean;
}

export interface SnapSector {
  /** Tiles that can be walked in this 45° wedge before something stops the walk (capped at the report range, 15). */
  clearDist: number;
  /** Zombies standing in the wedge. */
  zombies: number;
  /** Distance of the nearest of them (99 = none). */
  nearestZombie: number;
}

export interface SnapFence {
  dir: CompassDir;
  dist: number;
}

/** The frozen picture one tick of the script reads. Every number is plain, every list is plain JSON. */
export interface ReflexSnapshot {
  /** Milliseconds on the runtime clock. */
  t: number;
  // ---- the character -------------------------------------------------------------------------------------------------
  /** Body health, 0-100 (100 = unhurt). */
  hp: number;
  /** How many body parts bleed right now. */
  bleeding: number;
  /** Estimated blood loss in hit points per second (an estimate from the wound kinds). */
  bleedingRate: number;
  /** Endurance, 0-1 (1 = fresh; the cerebellum's own stamina fuse blows near 0.15). */
  endurance: number;
  /** Tiredness, 0-1 (`/state.vitals.fatigue`, 1 = dropping where it stands). Bridge 0.7.4. */
  fatigue: number;
  /** Carrying more than the backpack takes (`inventoryWeight > maxWeight`): slow, clumsy, and a fight is lost before it starts. */
  overweight: boolean;
  /** Stress / panic, 0-1. */
  panic: number;
  /** A usable dressing (or a spare garment that can be torn into one) is in the pack. */
  hasBandage: boolean;
  /** The weapon in the hands is gone (nothing, or worn to nothing). */
  weaponBroken: boolean;
  /** A usable carried melee weapon other than the one in the hands. */
  hasSpareWeapon: boolean;
  indoors: boolean;
  /** Name of the room ("" outdoors). */
  room: string;
  z: number;
  /** The character is on the slope of a flight of stairs (`z` is not a whole floor): the game cancels a dressing there, so never answer `bandage` in place. */
  onStairs: boolean;
  x: number;
  y: number;
  /** A timed game action (a dressing, equipping, a transfer) is running: it should not be cut without a reason. */
  busy: boolean;
  // ---- what the plan / body are doing ---------------------------------------------------------------------------------
  planKind: PlanKind;
  /** The plan step's stance or verb (`clear_pocket`, `head`, `enter_building`, ...), "" when none. */
  planStance: string;
  /** The step's target: a compass direction, a room or building, "" when none. */
  planTarget: string;
  /** The order the cerebellum holds right now, `kind/stance` ("combat/peel_retreat"), "" when the hand is free. */
  bodyOrder: string;
  /** Why the cerebellum's fuse blew (`stamina`, `bleeding`, `too_many:3`, ...), "" when it did not. */
  fusedReason: string;
  /** What the plan wrote as the idle-time preference (`tidy_home`, `loot_more`, `cautious_drift`, `sit_rest`, `stand_still`), "" outside the idle spell. */
  dmnHint: string;
  /** Compass heading the character has been moving in ("" = standing). */
  heading: string;
  // ---- the threats ----------------------------------------------------------------------------------------------------
  zombies: SnapZombie[];
  /** Zombies within 10 tiles that are not walled off (fallen and crawling ones included). */
  zombiesReachable: number;
  /** The same, without the fallen and the crawlers. */
  standingReachable: number;
  /** Reachable zombies within 6 tiles in the 100° cone of the way the character is heading. */
  zombiesAhead: number;
  /** Nearest zombie that is not walled off (99 = none). */
  nearestAnyDist: number;
  /** Nearest standing, not walled-off zombie (99 = none). */
  nearestStandingDist: number;
  /** A shove would be available (nothing timed running, some breath left). */
  shoveReady: boolean;
  // ---- the ground -----------------------------------------------------------------------------------------------------
  sectors: Record<CompassDir, SnapSector>;
  /** The nearest low fence the wedge scan saw, null when none. */
  nearestFence: SnapFence | null;
}

// ---- the whitelisted actions ----------------------------------------------------------------------------------------------

export interface CombatAction {
  type: "combat";
  stance: ScriptStance;
  dir?: CompassDir;
  maxZombies?: number;
  staminaFloor?: number;
}
export interface NavigateAction {
  type: "navigate";
  mode: "head" | "go_home" | "go_room";
  dir?: CompassDir;
  dist?: number;
  room?: string;
  run?: boolean;
}
export type ReflexAction =
  | CombatAction
  | NavigateAction
  | { type: "bandage" }
  | { type: "equip_spare" }
  | { type: "dmn_loot" }
  | { type: "dmn_tidy" }
  | { type: "dmn_rest" }
  | { type: "idle" };

export type ScriptKind = "reflex" | "dmn";

/** Which output types each of the two functions may return. */
export const ALLOWED_TYPES: Record<ScriptKind, readonly ReflexAction["type"][]> = {
  reflex: ["combat", "navigate", "bandage", "equip_spare", "idle"],
  dmn: ["navigate", "dmn_loot", "dmn_tidy", "dmn_rest", "idle"],
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const KEYS: Record<ReflexAction["type"], readonly string[]> = {
  combat: ["type", "stance", "dir", "maxZombies", "staminaFloor"],
  navigate: ["type", "mode", "dir", "dist", "room", "run"],
  bandage: ["type"],
  equip_spare: ["type"],
  dmn_loot: ["type"],
  dmn_tidy: ["type"],
  dmn_rest: ["type"],
  idle: ["type"],
};

export type ActionCheck = { ok: true; action: ReflexAction | null } | { ok: false; error: string };

/** The one door: `null` passes (hands off), anything else must be exactly one whitelisted action with sane parameters. */
export function validateAction(raw: unknown, kind: ScriptKind): ActionCheck {
  if (raw === null || raw === undefined) return { ok: true, action: null };
  if (!isObject(raw)) return { ok: false, error: "action must be an object or null" };
  const type = raw.type;
  if (typeof type !== "string" || !(type in KEYS)) return { ok: false, error: `unknown action type: ${String(type)}` };
  if (!ALLOWED_TYPES[kind].includes(type as ReflexAction["type"])) return { ok: false, error: `${kind}() may not return ${type}` };
  for (const key of Object.keys(raw)) if (!KEYS[type as ReflexAction["type"]].includes(key)) return { ok: false, error: `${type}: unknown field ${key}` };
  const dirOk = (value: unknown): boolean => value === undefined || (typeof value === "string" && (COMPASS_DIRS as readonly string[]).includes(value));
  const num = (value: unknown, min: number, max: number): boolean => value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max);
  switch (type) {
    case "combat":
      if (!(COMBAT_STANCES as readonly unknown[]).includes(raw.stance)) return { ok: false, error: `combat.stance invalid: ${String(raw.stance)}` };
      if (!dirOk(raw.dir)) return { ok: false, error: `combat.dir invalid: ${String(raw.dir)}` };
      if (!(raw.maxZombies === undefined || (Number.isInteger(raw.maxZombies) && num(raw.maxZombies, 1, 8)))) return { ok: false, error: "combat.maxZombies must be an integer 1-8" };
      if (!num(raw.staminaFloor, 0, 1)) return { ok: false, error: "combat.staminaFloor must be 0-1" };
      break;
    case "navigate":
      if (raw.mode !== "head" && raw.mode !== "go_home" && raw.mode !== "go_room") return { ok: false, error: `navigate.mode invalid: ${String(raw.mode)}` };
      if (!dirOk(raw.dir)) return { ok: false, error: `navigate.dir invalid: ${String(raw.dir)}` };
      if (!num(raw.dist, 1, 40)) return { ok: false, error: "navigate.dist must be 1-40" };
      if (raw.mode === "head" && raw.dir === undefined) return { ok: false, error: "navigate head needs a dir" };
      if (raw.mode === "go_room" && !(typeof raw.room === "string" && raw.room.length > 0 && raw.room.length <= 40)) return { ok: false, error: "navigate go_room needs a room name (1-40 chars)" };
      if (!(raw.run === undefined || typeof raw.run === "boolean")) return { ok: false, error: "navigate.run must be boolean" };
      break;
    default:
      break;
  }
  return { ok: true, action: { ...raw } as unknown as ReflexAction };
}

/** Key-sorted JSON of an action: two outputs are the same order exactly when these are equal. */
export function actionKey(action: ReflexAction | null): string {
  if (!action) return "null";
  const record = action as unknown as Record<string, unknown>;
  return JSON.stringify(Object.keys(record).sort().map((key) => [key, record[key]]));
}

/** `combat/peel_retreat`, `navigate/head:E`, `bandage`: the short words logs and the control surface use. */
export function actionLabel(action: ReflexAction | null): string {
  if (!action) return "none";
  switch (action.type) {
    case "combat":
      return `combat/${action.stance}`;
    case "navigate":
      return `navigate/${action.mode}${action.dir ? `:${action.dir}` : ""}`;
    default:
      return action.type;
  }
}

export const emptySectors = (): Record<CompassDir, SnapSector> =>
  Object.fromEntries(COMPASS_DIRS.map((dir) => [dir, { clearDist: 15, zombies: 0, nearestZombie: 99 }])) as Record<CompassDir, SnapSector>;
