import type { GameItem, PlayerState } from "../bridge-types";

/**
 * Weapon choice for the fight the cerebellum runs (bridge 0.7.0). The fight itself — reach, timing, shoving, stomping,
 * retreating — is the bridge's 60 Hz stance (`combat/clear_pocket`, ordered from `dag-executor.ts`); what stays on this side is
 * only which carried melee weapon goes into the hands before it starts.
 */

/** What a melee weapon's blow is worth right now: its best damage, less what wear has taken (a fire axe at 5 % is a stick). */
export function meleeScore(weapon: { maxDamage?: number; minDamage?: number; condition?: number; conditionMax?: number }): number {
  const damage = Math.max(weapon.maxDamage ?? 0, weapon.minDamage ?? 0);
  const conditionMax = weapon.conditionMax ?? 0;
  if (damage <= 0 || conditionMax <= 0) return 0;
  const durability = Math.max(0, Math.min(1, (weapon.condition ?? 0) / conditionMax));
  return Math.round(damage * (0.3 + 0.7 * durability) * 100) / 100;
}

export interface ScoredWeapon {
  item: GameItem;
  score: number;
}

/**
 * The best carried melee weapon: damage weighted by how much condition is left, so a fire axe at 5% is not chosen over
 * a crowbar at 90%. Firearms are never picked, and a weapon at 1 condition or less (about to break) is not either.
 */
export function bestMeleeWeapon(items: GameItem[]): ScoredWeapon | null {
  let best: ScoredWeapon | null = null;
  for (const item of items) {
    const weapon = item.weapon;
    if (!weapon || weapon.ranged || (weapon.condition ?? 0) <= 1) continue;
    const score = meleeScore(weapon);
    if (score <= 0) continue;
    if (!best || score > best.score) best = { item, score };
  }
  return best;
}

/** A weapon that can be swung right now: in the hands, not ranged, not nearly broken. */
export function usableWeapon(state: PlayerState): { id: number; name: string } | null {
  const weapon = state.equippedWeapon;
  if (!weapon || weapon.ranged) return null;
  if ((weapon.condition ?? 0) <= 1) return null;
  return { id: weapon.id, name: weapon.name };
}
