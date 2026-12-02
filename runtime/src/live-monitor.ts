/**
 * The live-condition watch of a running plan, as a pure edge detector.
 *
 * One `LiveSnapshot` is the picture of one instant (who is on the character, who chases it, which wounds bleed, whether the
 * breath is gone). `LiveMonitor.step(next)` compares it with the baseline it holds and returns only what is NEW since that
 * baseline; the baseline then becomes `next`. A condition that was already true is never news: a zombie that has been chasing
 * for a minute, a wound that has bled for a minute, an endurance that has been low for a minute cannot cut a plan again, and a
 * freshly loaded plan starts from `rebase()` so the picture it was written for is its baseline. A new zombie, a zombie that
 * closes in to arm's reach, a new wound — those are edges and fire on the very next poll.
 */

import type { PlayerState, ZombieSighting } from "./bridge-types";
import { bleedingParts, isShutOut, zombiesWithin } from "./world";

/** Close enough to touch: a swing lands, a shove lands, a bite lands. */
export const TOUCH_RADIUS = 2;
/** Close enough to notice and be noticed. */
export const SIGHT_RADIUS = 9;
/**
 * A second zombie this close while the first is still on its feet is a crowd: the plan's `zombie_2plus` branch decides.
 * 2.2 was too late (soak r2, generations 1 and 2 both died to two zombies that were already on the character with 6–8
 * wounds open: the second one stopped inside two tiles and grabbed before the retreat started); the retreat now starts
 * while the second one is still about four tiles out.
 */
export const PAIR_RADIUS = 3.9;
export const LOW_ENDURANCE = 0.3;

/** The conditions a running plan is cut by, most urgent first (that is the order `step` returns them in). */
export const LIVE_EVENTS = ["zombie_2plus", "zombie_1", "bleeding", "spotted", "zombie_unaware", "low_endurance"] as const;
export type LiveEvent = (typeof LIVE_EVENTS)[number];

export interface LiveSnapshot {
  /** Standing zombies inside `PAIR_RADIUS` the character's melee can reach. */
  pairIds: ReadonlySet<number>;
  /** Zombies inside `TOUCH_RADIUS` the character's melee can reach. */
  touchIds: ReadonlySet<number>;
  /** Zombies inside `SIGHT_RADIUS` that have the character as their target. */
  chasingIds: ReadonlySet<number>;
  /** Zombies inside `SIGHT_RADIUS`. */
  seenIds: ReadonlySet<number>;
  bleedingParts: ReadonlySet<string>;
  lowEndurance: boolean;
  /** bridge 0.7.5: the lone helicopter is in the sky over the character right now. */
  helicopterActive: boolean;
}

export const emptySnapshot = (): LiveSnapshot => ({ pairIds: new Set(), touchIds: new Set(), chasingIds: new Set(), seenIds: new Set(), bleedingParts: new Set(), lowEndurance: false, helicopterActive: false });

/** The picture of this instant. A zombie the bridge gave no id (an old bridge) is told apart by its place in the list. */
export function snapshotOf(state: PlayerState): LiveSnapshot {
  const key = new Map<ZombieSighting, number>();
  state.nearestZombies.forEach((zombie, index) => key.set(zombie, zombie.id ?? -(index + 1)));
  const ids = (group: ZombieSighting[]): Set<number> => new Set(group.map((zombie) => key.get(zombie)!));
  const reachable = (zombie: ZombieSighting): boolean => zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false);
  // outside the wall with no line to the character: neither seen nor chasing, whatever it does against the wall (soak-v2: a zombie
  // pounding at the front door kept the thinking gap's retreat going)
  const seen = zombiesWithin(state, SIGHT_RADIUS).filter((zombie) => !isShutOut(state, zombie));
  return {
    // a zombie already on the ground is the fight's own business; the second one on its feet is the crowd
    pairIds: ids(zombiesWithin(state, PAIR_RADIUS).filter((zombie) => reachable(zombie) && zombie.knockedDown !== true)),
    touchIds: ids(zombiesWithin(state, TOUCH_RADIUS).filter(reachable)),
    chasingIds: ids(seen.filter((zombie) => zombie.targetsPlayer)),
    seenIds: ids(seen),
    bleedingParts: new Set(bleedingParts(state).map((injury) => injury.part)),
    lowEndurance: (state.endurance ?? 1) < LOW_ENDURANCE,
    helicopterActive: state.helicopter?.active === true,
  };
}

const gained = <T>(before: ReadonlySet<T>, now: ReadonlySet<T>): boolean => {
  for (const value of now) if (!before.has(value)) return true;
  return false;
};

/** What `next` has that `before` did not, most urgent first. Pure. */
export function edges(before: LiveSnapshot, next: LiveSnapshot): LiveEvent[] {
  const out: LiveEvent[] = [];
  // two or more on the character: it was fewer than two, or somebody new stepped into the pair
  if (next.pairIds.size >= 2 && gained(before.pairIds, next.pairIds)) out.push("zombie_2plus");
  if (next.touchIds.size === 1 && gained(before.touchIds, next.touchIds)) out.push("zombie_1");
  if (gained(before.bleedingParts, next.bleedingParts)) out.push("bleeding");
  if (gained(before.chasingIds, next.chasingIds)) out.push("spotted");
  // somebody new in view while nobody is after the character
  if (next.chasingIds.size === 0 && gained(before.seenIds, next.seenIds)) out.push("zombie_unaware");
  if (!before.lowEndurance && next.lowEndurance) out.push("low_endurance");
  return out;
}

/**
 * The helicopter arriving is its own alarm, not a plan condition: no branch inside a running plan answers it, it is news
 * for the thinking layer (and for the screen) the moment it appears. True only on the edge.
 */
export function helicopterEdge(before: LiveSnapshot, next: LiveSnapshot): boolean {
  return !before.helicopterActive && next.helicopterActive;
}

export class LiveMonitor {
  private baseline: LiveSnapshot | null = null;

  /**
   * Take `snapshot` as the baseline: everything in it is old news. Without one, the next `step` is taken as the baseline
   * instead (a plan that has just been loaded has not looked around yet).
   */
  rebase(snapshot?: LiveSnapshot): void {
    this.baseline = snapshot ?? null;
  }

  /** The edges between the baseline and `next`, which becomes the new baseline. Empty when there was no baseline yet. */
  step(next: LiveSnapshot): LiveEvent[] {
    const before = this.baseline;
    this.baseline = next;
    return before ? edges(before, next) : [];
  }
}
