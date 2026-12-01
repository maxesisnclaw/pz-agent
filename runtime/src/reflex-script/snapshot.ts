/**
 * The frozen picture the script reads: built every tick from the current `/state`, `/ctl/state`, `/sectors` and the zombies around.
 *
 * `deriveThreats` and `compassOf` are shared with the offline gate's simulator, so a derived field means the same thing in the
 * simulator the script is verified on and in the game it runs in.
 */

import type { CtlState, PlayerState, SectorsReply, ZombieSighting } from "../bridge-types";
import { usableWeapon } from "../skills/combat";
import { isShutOut, isWalledOff } from "../world";
import { COMPASS_DIRS, emptySectors, type CompassDir, type PlanKind, type ReflexSnapshot, type SnapFence, type SnapSector, type SnapZombie } from "./types";

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Unit vectors of the compass in map coordinates (+x east, +y south). */
export const COMPASS_VECTORS: Record<CompassDir, readonly [number, number]> = {
  N: [0, -1],
  NE: [Math.SQRT1_2, -Math.SQRT1_2],
  E: [1, 0],
  SE: [Math.SQRT1_2, Math.SQRT1_2],
  S: [0, 1],
  SW: [-Math.SQRT1_2, Math.SQRT1_2],
  W: [-1, 0],
  NW: [-Math.SQRT1_2, -Math.SQRT1_2],
};

/** The compass direction closest to a vector ("" for a zero vector). */
export function compassOf(dx: number, dy: number): CompassDir | "" {
  const length = Math.hypot(dx, dy);
  if (length < 1e-6) return "";
  let best: CompassDir = "N";
  let bestDot = -2;
  for (const dir of COMPASS_DIRS) {
    const [vx, vy] = COMPASS_VECTORS[dir];
    const dot = (dx * vx + dy * vy) / length;
    if (dot > bestDot) {
      bestDot = dot;
      best = dir;
    }
  }
  return best;
}

export interface Threats {
  zombiesReachable: number;
  standingReachable: number;
  zombiesAhead: number;
  nearestAnyDist: number;
  nearestStandingDist: number;
}

/** Reachable = not walled off and within 10 tiles; ahead = reachable, within 6 tiles, in the 100° cone around the heading. */
export function deriveThreats(zombies: readonly SnapZombie[], heading: CompassDir | ""): Threats {
  const open = zombies.filter((zombie) => !zombie.walled);
  const reachable = open.filter((zombie) => zombie.dist <= 10);
  const standing = reachable.filter((zombie) => !zombie.down && !zombie.crawling);
  const cone = Math.cos((50 * Math.PI) / 180);
  let ahead = 0;
  if (heading) {
    const [hx, hy] = COMPASS_VECTORS[heading];
    for (const zombie of reachable) {
      if (zombie.dist > 6 || zombie.dist < 1e-6) continue;
      if ((zombie.dx * hx + zombie.dy * hy) / zombie.dist >= cone) ahead += 1;
    }
  }
  const nearest = (list: readonly SnapZombie[]): number => (list.length === 0 ? 99 : round2(Math.min(...list.map((zombie) => zombie.dist))));
  return {
    zombiesReachable: reachable.length,
    standingReachable: standing.length,
    zombiesAhead: ahead,
    nearestAnyDist: nearest(open),
    nearestStandingDist: nearest(open.filter((zombie) => !zombie.down && !zombie.crawling)),
  };
}

/** Rough blood loss in hit points per second from the wounds that bleed (bites and deep wounds bleed hardest). */
export function bleedingRateOf(state: Pick<PlayerState, "injuries">): number {
  let rate = 0;
  for (const injury of state.injuries) {
    if (!injury.bleeding || injury.bandaged) continue;
    rate += injury.bitten ? 1.1 : injury.deepWounded ? 0.9 : injury.cut ? 0.5 : 0.3;
  }
  return round2(rate);
}

/** What the executor knows about the plan at this moment, passed to the builder. */
export interface PlanContext {
  kind: PlanKind;
  stance: string;
  target: string;
  /** The plan's idle-time preference once the plan has ended (or "" while a plan runs). */
  dmnHint: string;
}

/** The previous tick's picture, for the heading and the zombies' speed. */
export interface PreviousTick {
  x: number;
  y: number;
  z: number;
  zombies: ReadonlyMap<number, { x: number; y: number }>;
  dtMs: number;
}

export interface SnapshotInput {
  now: number;
  state: PlayerState;
  ctl: CtlState | null;
  sectors: SectorsReply | null;
  plan: PlanContext;
  /** A usable dressing (or a garment that can be torn into one) is carried. */
  hasBandage: boolean;
  hasSpareWeapon: boolean;
  previous?: PreviousTick | null;
}

/** Same building but no line and no melee reach (a solid inner wall, a shut inner door): the bridge counts it as walled whatever `sameBuilding` says. */
const sealedOff = (zombie: ZombieSighting): boolean => zombie.visible === false && zombie.meleeReachable === false;

/** The bridge's pocket scan reaches this far (`Cerebellum.java`: `threats.scan(.., 15f)`). */
export const POCKET_SCAN_RADIUS = 15;

/**
 * The 60 Hz bridge is the authority: it counts walled-off zombies in `pocket.walled` and leaves them out of `pocket.zombies`. A zombie
 * inside the scan radius that the pocket does not list, while the pocket counts walled ones, is one of them (the caller has already
 * limited the list to the player's floor).
 */
function bridgeWalled(zombie: ZombieSighting, id: number, ctl: CtlState | null): boolean {
  const pocket = ctl?.pocket;
  if (!pocket || !((pocket.walled ?? 0) > 0)) return false;
  if (zombie.distance > POCKET_SCAN_RADIUS) return false;
  return !pocket.zombies?.some((entry) => entry.id === id);
}

/** A zombie of the `/state` list as the script sees it. */
function snapZombie(state: PlayerState, zombie: ZombieSighting, index: number, ctl: CtlState | null, previous: PreviousTick | null | undefined): SnapZombie {
  const id = zombie.id ?? -(index + 1);
  const pocket = ctl?.pocket?.zombies?.find((entry) => entry.id === id);
  const moved = previous?.zombies.get(id);
  let speed = 0;
  if (pocket?.vx !== undefined && pocket?.vy !== undefined) speed = Math.hypot(pocket.vx, pocket.vy);
  else if (moved && previous && previous.dtMs > 0) speed = Math.hypot(zombie.x - moved.x, zombie.y - moved.y) / (previous.dtMs / 1000);
  const down = zombie.knockedDown === true;
  const crawling = pocket?.crawling === true;
  return {
    id,
    dx: round2(zombie.x - state.x),
    dy: round2(zombie.y - state.y),
    dist: round2(zombie.distance),
    speed: round2(speed),
    down: down && !crawling,
    crawling,
    walled: isWalledOff(zombie) || isShutOut(state, zombie) || sealedOff(zombie) || bridgeWalled(zombie, id, ctl),
    dormant: !zombie.targetsPlayer && !down,
    targetPlayer: zombie.targetsPlayer === true,
  };
}

function snapSectors(reply: SectorsReply | null): { sectors: Record<CompassDir, SnapSector>; fence: SnapFence | null } {
  const sectors = emptySectors();
  let fence: SnapFence | null = null;
  if (!reply) return { sectors, fence };
  for (const entry of reply.sectors) {
    if (!(COMPASS_DIRS as readonly string[]).includes(entry.dir)) continue;
    sectors[entry.dir as CompassDir] = { clearDist: round1(Math.min(entry.clearDist, reply.range ?? 15)), zombies: entry.zombies, nearestZombie: entry.nearestZombie === null ? 99 : round1(entry.nearestZombie) };
    if (entry.lowFenceDist !== null && entry.lowFenceDist !== undefined && (!fence || entry.lowFenceDist < fence.dist)) fence = { dir: entry.dir as CompassDir, dist: round1(entry.lowFenceDist) };
  }
  return { sectors, fence };
}

/** Not on a whole floor: the character is on the slope of a flight of stairs (the engine cancels a dressing there). */
export const onStairsAt = (z: number): boolean => Math.abs(z - Math.round(z)) > 0.02;

export function buildSnapshot(input: SnapshotInput): ReflexSnapshot {
  const { state, ctl, plan } = input;
  // on a flight of stairs `z` is fractional: the floor the zombies are on is the one below it, never `=== z` (which dropped every one of them)
  const floor = Math.floor(state.z + 0.02);
  const zombies = state.nearestZombies.filter((zombie) => zombie.floor === floor).map((zombie, index) => snapZombie(state, zombie, index, ctl, input.previous));
  zombies.sort((a, b) => a.dist - b.dist);
  let heading: CompassDir | "" = "";
  if (input.previous && input.previous.z === state.z) {
    const mx = state.x - input.previous.x;
    const my = state.y - input.previous.y;
    if (Math.hypot(mx, my) >= 0.15) heading = compassOf(mx, my);
  }
  if (!heading && plan.kind === "navigate" && (COMPASS_DIRS as readonly string[]).includes(plan.target)) heading = plan.target as CompassDir;
  const threats = deriveThreats(zombies, heading);
  const bleeding = state.injuries.filter((injury) => injury.bleeding).length;
  const busy = state.currentActions.length > 0;
  const { sectors, fence } = snapSectors(input.sectors);
  const order = ctl?.intent ? `${ctl.intent.kind}/${ctl.intent.stance}` : "";
  const fused = ctl?.combat?.fused === true ? ctl.combat.fuseReason ?? "" : "";
  return {
    t: Math.round(input.now),
    hp: round1(state.bodyHealth),
    bleeding,
    bleedingRate: bleedingRateOf(state),
    endurance: round2(state.endurance ?? 1),
    panic: round2(state.stress ?? 0),
    hasBandage: input.hasBandage,
    // nothing usable in the hands (worn to nothing, a gun, or bare hands): the plan's fights equip the best carried melee weapon first
    weaponBroken: usableWeapon(state) === null,
    hasSpareWeapon: input.hasSpareWeapon,
    indoors: !state.isOutside,
    room: state.roomName ?? "",
    z: state.z,
    onStairs: onStairsAt(state.z),
    x: round2(state.x),
    y: round2(state.y),
    busy,
    planKind: plan.kind,
    planStance: plan.stance,
    planTarget: plan.target,
    bodyOrder: order,
    fusedReason: fused,
    dmnHint: plan.dmnHint,
    heading,
    zombies,
    ...threats,
    shoveReady: !busy && (state.endurance ?? 1) > 0.1,
    sectors,
    nearestFence: fence,
  };
}
