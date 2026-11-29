import type { PlayerState } from "./bridge-types";
import type { Policy } from "./policy";
import { inSafehouse, isWalledOff } from "./world";

/**
 * Conditional three-state stealth.
 *
 * 1. Safe, indoors, or open ground without a zombie in the medium band → the character walks upright (full speed, full
 *    vision).
 * 2. Outdoors with unalerted zombies at medium range, rested and with endurance left → crouch: the noise the character
 *    makes is what pulls a zombie out of the dark, so this is the only case where crouching buys anything.
 * 3. A zombie already hunting the character, a zombie inside the fight distance, fatigue, low endurance or a roof over
 *    the head → back to upright: a crouch-walking retreat is slower and burns the endurance the escape needs.
 *
 * The band is deliberately a band and not "any zombie": next to a zombie the crouch no longer helps, and far away it only
 * slows the errand down.
 */

/** Inside this distance a zombie is a fight, not something to sneak past. */
export const SNEAK_MIN_DISTANCE = 8;
/** Beyond this distance the character is not trying to stay quiet from that zombie any more. */
export const SNEAK_MAX_DISTANCE = 22;
/** From this fatigue on, crouch-walking costs more than the quiet is worth (fatigue is 0‒1, higher = more tired). */
export const SNEAK_MAX_FATIGUE = 0.5;
/** Below this endurance the character keeps the full walk speed so it can still run. */
export const SNEAK_MIN_ENDURANCE = 0.35;

export type SneakReason = "at_base" | "inside" | "hunted" | "tired" | "quiet_outside" | "open_ground";

export interface SneakDecision {
  sneaking: boolean;
  reason: SneakReason;
}

/** What the character should be doing with its crouch key right now. Pure: same state in, same answer out. */
export function sneakDecision(state: PlayerState, policy: Policy): SneakDecision {
  if (inSafehouse(state, policy.safehouse)) return { sneaking: false, reason: "at_base" };
  if (!state.isOutside) return { sneaking: false, reason: "inside" };

  const visible = state.nearestZombies.filter((zombie) => zombie.floor === state.z && !isWalledOff(zombie));
  if (visible.some((zombie) => zombie.targetsPlayer)) return { sneaking: false, reason: "hunted" };
  if (visible.some((zombie) => zombie.distance < SNEAK_MIN_DISTANCE)) return { sneaking: false, reason: "hunted" };
  if (state.fatigue > SNEAK_MAX_FATIGUE || state.endurance < SNEAK_MIN_ENDURANCE) return { sneaking: false, reason: "tired" };

  const medium = visible.some((zombie) => zombie.distance >= SNEAK_MIN_DISTANCE && zombie.distance <= SNEAK_MAX_DISTANCE);
  return medium ? { sneaking: true, reason: "quiet_outside" } : { sneaking: false, reason: "open_ground" };
}
