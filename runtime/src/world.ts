import type { InjuryEntry, PlayerState, ZombieSighting } from "./bridge-types";
import type { Policy, Safehouse } from "./policy";
import { activeCurfew } from "./policy";

export const distance2d = (ax: number, ay: number, bx: number, by: number): number => Math.hypot(ax - bx, ay - by);

/**
 * A zombie that is outside the character's building, has no line of sight and is not hunting the character: it cannot
 * reach or even see the character right now, so it is no reason to break off errands (the bridge's walk guard skips
 * the same zombies). Bridges older than M2.5 do not report the flags; those zombies are never treated as walled off.
 */
export const isWalledOff = (zombie: ZombieSighting): boolean => zombie.visible === false && zombie.sameBuilding === false && !zombie.targetsPlayer;

/**
 * The character is inside and the zombie is outside its building with no line to it (a wall or a shut door between): hunting or not,
 * pounding at the wall or not, it cannot reach the character right now. The bridge's fight orders leave such zombies out of the
 * pocket the same way; soak-v2 had them keep the thinking gap's retreat and the menu prefetch going for as long as they stood there.
 */
export const isShutOut = (state: Pick<PlayerState, "isOutside">, zombie: ZombieSighting): boolean =>
  state.isOutside === false && zombie.visible === false && (zombie.sameBuilding === false || zombie.meleeReachable === false);

/** Zombies on the player's own floor closer than `radius`, walled-off ones excluded (see {@link isWalledOff}). */
export function zombiesWithin(state: Pick<PlayerState, "nearestZombies" | "z">, radius: number): ZombieSighting[] {
  return state.nearestZombies.filter((zombie) => zombie.floor === state.z && zombie.distance < radius && !isWalledOff(zombie));
}

/** The world day (1 = first 24 h of the world); the bridge reports it as gameDay, older bridges only daysSurvived. */
export const gameDayOf = (state: Pick<PlayerState, "gameDay" | "daysSurvived">): number => state.gameDay ?? state.daysSurvived + 1;

export function zombiesNearPoint(state: Pick<PlayerState, "nearestZombies" | "z">, x: number, y: number, z: number, radius: number): ZombieSighting[] {
  return state.nearestZombies.filter((zombie) => zombie.floor === z && distance2d(zombie.x, zombie.y, x, y) < radius);
}

/**
 * Being at the safehouse: on its floor, inside a building (never the yard behind it), and — when the safehouse knows its
 * building — inside that building. A known building is authoritative: standing two tiles from the back wall is outside,
 * however close it is to the recorded point.
 *
 * The comparison uses `buildingDefId` (the map's own `BuildingDef.getID()`) whenever the safehouse has one: the
 * `IsoBuilding` id in `buildingId` is a fresh runtime handle after every client restart (live: 4, 14, 13, 19, 20 for the
 * same house in five sessions), so a policy written before a restart would otherwise never match again.
 */
export function inSafehouse(
  state: Pick<PlayerState, "x" | "y" | "z" | "buildingId" | "isOutside"> & { buildingDefId?: string | null },
  safehouse: Safehouse | null,
): boolean {
  if (!safehouse) return false;
  if (state.isOutside) return false;
  if (state.z !== safehouse.z) return false;
  if (safehouse.buildingDefId) return state.buildingDefId === safehouse.buildingDefId;
  if (safehouse.buildingId != null) return state.buildingId === safehouse.buildingId;
  return distance2d(state.x, state.y, safehouse.x, safehouse.y) <= safehouse.radius;
}

export const weightRatio = (state: Pick<PlayerState, "inventoryWeight" | "maxWeight">): number => (state.maxWeight > 0 ? state.inventoryWeight / state.maxWeight : 0);

/** Zombies within `radius` that have the character as their target and are not shut out by a wall (see {@link isShutOut}). */
export function huntersWithin(state: Pick<PlayerState, "nearestZombies" | "z" | "isOutside">, radius: number): ZombieSighting[] {
  return zombiesWithin(state, radius).filter((zombie) => zombie.targetsPlayer && !isShutOut(state, zombie));
}

// ---- what is still to do on the body (bridge 0.7.3) -------------------------------------------------------------

/** The wounds the game itself dresses: bleeding, scratched, cut, deep, bitten or burnt. */
export const isWounded = (injury: InjuryEntry): boolean =>
  Boolean(injury.bleeding || injury.scratched || injury.cut || injury.deepWounded || injury.bitten || injury.burnt);

/** A part at this health or above with nothing on it is whole again: a bandage over it is only in the way. */
export const HEALED_PART_HEALTH = 99;

/** A dressing that no longer protects: the bridge's own `isBandageDirty`, or its life ran out. */
export const isDirtyDressing = (injury: InjuryEntry): boolean =>
  injury.bandaged === true && (injury.bandageDirty === true || (injury.bandageLife ?? 1) <= 0);

/** Everything one `/action/bandage` in full mode would deal with, as counts and part names. */
export interface MedicalWork {
  /** Unbandaged wounds. */
  wounds: number;
  /** Parts still bleeding (bandaged or not). */
  bleeding: number;
  glass: string[];
  dirty: string[];
  /** A clean bandage left over a part that has healed completely. */
  healed: string[];
  /** Every part a bandage sits on right now. */
  dressed: string[];
}

export function medicalWork(state: Pick<PlayerState, "injuries">): MedicalWork {
  const work: MedicalWork = { wounds: 0, bleeding: 0, glass: [], dirty: [], healed: [], dressed: [] };
  for (const injury of state.injuries) {
    const wounded = isWounded(injury);
    if (injury.bleeding) work.bleeding += 1;
    if (wounded && injury.bandaged !== true) work.wounds += 1;
    if (injury.bandaged === true) work.dressed.push(injury.part);
    if (injury.haveGlass === true) work.glass.push(injury.part);
    else if (isDirtyDressing(injury)) work.dirty.push(injury.part);
    else if (injury.bandaged === true && !wounded && (injury.health ?? 100) >= HEALED_PART_HEALTH) work.healed.push(injury.part);
  }
  return work;
}

/** Whether a full treatment has anything to do at all (an emergency dressing only cares about `wounds`). */
export const needsMedical = (state: Pick<PlayerState, "injuries">): boolean => {
  const work = medicalWork(state);
  return work.wounds > 0 || work.glass.length > 0 || work.dirty.length > 0 || work.healed.length > 0;
};

/** The body part in the words the thinking layer and the stream use (`Foot_L` → 左脚). */
export const BODY_PART_NAMES: Record<string, string> = {
  Hand_L: "左手",
  Hand_R: "右手",
  ForeArm_L: "左前臂",
  ForeArm_R: "右前臂",
  UpperArm_L: "左上臂",
  UpperArm_R: "右上臂",
  Torso_Upper: "上身",
  Torso_Lower: "腹部",
  Head: "头部",
  Neck: "脖子",
  Groin: "胯部",
  UpperLeg_L: "左大腿",
  UpperLeg_R: "右大腿",
  LowerLeg_L: "左小腿",
  LowerLeg_R: "右小腿",
  Foot_L: "左脚",
  Foot_R: "右脚",
};

export const bodyPartName = (part: string): string => BODY_PART_NAMES[part] ?? part;

export const bleedingParts = (state: Pick<PlayerState, "injuries">): InjuryEntry[] => state.injuries.filter((injury) => injury.bleeding);

export function untreatedWounds(state: Pick<PlayerState, "injuries">): InjuryEntry[] {
  return state.injuries.filter((injury) => (injury.bleeding || injury.scratched || injury.cut || injury.deepWounded || injury.bitten || injury.burnt) && !injury.bandaged);
}

/** Compact view of the character for L2 tool results and Guarded Intent rejections. */
export function compactState(state: PlayerState, policy: Policy) {
  const curfew = activeCurfew(policy, state.timeOfDay);
  return {
    position: { x: round(state.x), y: round(state.y), z: state.z },
    inSafehouse: inSafehouse(state, policy.safehouse),
    room: state.roomName,
    outside: state.isOutside,
    sneaking: state.sneaking === true,
    time: state.gameTime,
    day: gameDayOf(state),
    hour: round(state.timeOfDay),
    curfew: curfew ? `${curfew.startHour}-${curfew.endHour}` : null,
    vitals: { health: state.health, bodyHealth: state.bodyHealth, hunger: state.hunger, thirst: state.thirst, fatigue: state.fatigue, endurance: state.endurance },
    weight: `${round(state.inventoryWeight)}/${state.maxWeight}`,
    bleeding: bleedingParts(state).map((injury) => injury.part),
    zombies: {
      total: state.zombieCount,
      nearest: state.nearestZombies.slice(0, 4).map((zombie) => ({ d: round(zombie.distance), floor: zombie.floor, hunting: zombie.targetsPlayer })),
    },
    teammates: state.nearbyPlayers.map((player) => ({ name: player.username, d: round(player.distance) })),
    busy: state.currentActions.map((action) => action.type),
    move: state.activeMove.status,
  };
}

export type CompactState = ReturnType<typeof compactState>;

export const round = (value: number, digits = 1): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
