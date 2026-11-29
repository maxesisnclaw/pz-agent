import { BridgeError } from "../bridge-client";
import type { AttackReply, GameItem, PlayerState, ZombieSighting } from "../bridge-types";
import { zombiesWithin } from "../world";
import { checkAborted, waitForActionsIdle, walkTo, type SkillContext, type SkillResult } from "./context";

/**
 * fight — kill the one or two zombies that are already on top of the character instead of walking home with them
 * following. This is the only place the engine ever goes toward a zombie, so every boundary lives here and is re-checked
 * on every swing:
 *
 * - 1–2 zombies on the character's own floor inside `ENGAGE_RADIUS`, and no third one inside `DANGER_RADIUS`;
 * - endurance at least `MIN_ENDURANCE`, fatigue under `MAX_FATIGUE`, body health above `MIN_BODY_HEALTH`;
 * - a carried melee weapon that is not nearly broken is equipped first; without one the character shoves, knocks down
 *   and stomps (the same path the mouse uses, `setDoShove` + `pressedAttack`, which turns a prone target at 0.6 tiles
 *   into `AttackStomp`).
 *
 * The instant a third zombie arrives or endurance drops, the fight ends and the caller sends the character home.
 */

export const ENGAGE_RADIUS = 3;
export const DANGER_RADIUS = 12;
export const MIN_ENDURANCE = 0.4;
export const MAX_FATIGUE = 0.6;
export const MIN_BODY_HEALTH = 45;
export const MAX_CLOSE = 2;
export const MAX_FIGHT_MS = 25_000;
/** `SwipeStatePlayer.MaxStompDistance`: a knocked-down target closer than this is stomped, farther it is a whiff. */
export const STOMP_RANGE = 0.6;
/** Reach assumed when the bridge does not report `meleeReach` (older bridge): bare hands, `Base.BareHands` MaxRange 1.1. */
export const SWING_RANGE_FALLBACK = 1.1;
/** How many times one fight walks back in after a swing that could not reach (hit list empty / too far to stomp). */
const MAX_APPROACHES = 3;
/**
 * Where a swing actually lands: the game's own melee reach (`getMaxRange() * getRangeMod()`, reported as
 * `/state.meleeReach`) minus a margin for the target's body offset. Walking stops inside this, because a swing from
 * farther has no target in the game's hit list — the whiff that got the character bitten in the 2026-11-29 live run,
 * where the loop swung from 1.6 tiles against `Base.BareHands`' 1.1-tile reach.
 */
export function swingRange(state: Pick<PlayerState, "meleeReach">): number {
  return Math.max(0.5, (state.meleeReach ?? SWING_RANGE_FALLBACK) - 0.2);
}
/**
 * `attack_refused` mostly means the character is still in hit-stun from the zombie's blow: it clears in a moment, so the
 * swing is retried twice within 350 ms in total instead of handing the whole fight to L2 (found live 2026-11-29). The
 * bridge retries the press itself now (0.5.1), so this only covers a hit-stun that outlasts its 4 s window.
 */
const ATTACK_RETRIES = 2;
const ATTACK_RETRY_BUDGET_MS = 350;
const ATTACK_RETRY_STEP_MS = 175;

export interface CombatPlan {
  engage: boolean;
  /** Why not, when `engage` is false. */
  reason: "multiplayer" | "no_threat" | "too_many" | "third_zombie_near" | "endurance" | "fatigue" | "hurt" | null;
  /** Zombies on the character's floor inside the engage radius. */
  close: ZombieSighting[];
  /** Zombies that matter within the danger radius (the third one is what makes this a retreat). */
  near: ZombieSighting[];
}

const onFloor = (state: Pick<PlayerState, "z" | "nearestZombies">, radius: number): ZombieSighting[] => zombiesWithin(state, radius);

/**
 * A zombie a swing could reach at all. The bridge answers that itself now (`meleeReachable`: the game's own
 * `isMeleeAttackRange`, line of sight clear of a closed door, no closed window or wall between the squares, bridge 0.5.1);
 * for an older bridge a zombie outside the character's building is not reachable, which is the same rule it had before.
 */
const reachableInMelee = (state: Pick<PlayerState, "isOutside">, zombie: ZombieSighting): boolean =>
  zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false);

export function assessCombat(state: PlayerState, options: { multiplayerOnly?: boolean } = {}): CombatPlan {
  const close = onFloor(state, ENGAGE_RADIUS).filter((zombie) => reachableInMelee(state, zombie));
  const near = onFloor(state, DANGER_RADIUS).filter((zombie) => reachableInMelee(state, zombie));
  const plan = (engage: boolean, reason: CombatPlan["reason"]): CombatPlan => ({ engage, reason, close, near });
  if (state.multiplayer !== false) return plan(false, "multiplayer");
  if (options.multiplayerOnly) return plan(false, "multiplayer");
  if (close.length === 0) return plan(false, "no_threat");
  if (close.length > MAX_CLOSE) return plan(false, "too_many");
  if (near.length > MAX_CLOSE) return plan(false, "third_zombie_near");
  if ((state.endurance ?? 0) < MIN_ENDURANCE) return plan(false, "endurance");
  if ((state.fatigue ?? 0) > MAX_FATIGUE) return plan(false, "fatigue");
  if (state.bodyHealth <= MIN_BODY_HEALTH) return plan(false, "hurt");
  return plan(true, null);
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
    if (!weapon || weapon.ranged) continue;
    const condition = weapon.condition ?? 0;
    const conditionMax = weapon.conditionMax ?? 0;
    if (condition <= 1 || conditionMax <= 0) continue;
    const damage = Math.max(weapon.maxDamage ?? 0, weapon.minDamage ?? 0);
    if (damage <= 0) continue;
    const durability = Math.max(0, Math.min(1, condition / conditionMax));
    const score = Math.round(damage * (0.3 + 0.7 * durability) * 100) / 100;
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

export async function fightNearby(ctx: SkillContext): Promise<SkillResult> {
  let state = await ctx.refresh();
  let plan = assessCombat(state);
  if (!plan.engage) {
    return { status: "aborted", summary: `not fighting: ${plan.reason}`, detail: { reason: plan.reason, close: plan.close.length, near: plan.near.length } };
  }

  // A bandage or a walk left running would keep the swing from landing at all (found live 2026-11-29: the character
  // was mid-bandage when the zombie reached it, and every swing was refused). Clear the queue before the first swing.
  if (state.currentActions.length > 0 || state.activeMove.status === "moving") {
    ctx.log("combat_cleared_actions", {
      actions: state.currentActions.map((action) => action.type),
      move: state.activeMove.status,
    });
    await ctx.bridge.stop().catch(() => undefined);
    state = await ctx.refresh();
    plan = assessCombat(state);
    if (!plan.engage) {
      return { status: "aborted", summary: `not fighting: ${plan.reason}`, detail: { reason: plan.reason, close: plan.close.length, near: plan.near.length } };
    }
  }

  const equipped = usableWeapon(state);
  let weaponName = equipped?.name ?? "bare hands";
  if (!equipped) {
    const inventory = await ctx.bridge.inventory().catch(() => null);
    const best = inventory ? bestMeleeWeapon(inventory.items) : null;
    if (best) {
      ctx.report(`equipping ${best.item.name}`);
      try {
        await ctx.bridge.equipWeapon(best.item.id);
        await waitForActionsIdle(ctx, 20_000);
        const after = await ctx.refresh();
        const nowEquipped = usableWeapon(after);
        if (nowEquipped) weaponName = nowEquipped.name;
        ctx.log("combat_equipped", { itemId: best.item.id, name: best.item.name, score: best.score, inHands: nowEquipped?.name ?? null });
      } catch (error) {
        if (!(error instanceof BridgeError)) throw error;
        ctx.log("combat_equip_failed", { itemId: best.item.id, code: error.code, message: error.message });
      }
    }
  }

  const startedAt = ctx.clock.now();
  let kills = 0;
  let solo = 0;
  let crowded = 0;
  let reason: string | null = null;
  let swings = 0;
  let stalledSwings = 0;
  let approaches = 0;
  let lastTargetId: number | null = null;
  let lastTargetDist = Number.POSITIVE_INFINITY;

  while (ctx.clock.now() - startedAt < MAX_FIGHT_MS) {
    checkAborted(ctx);
    state = await ctx.refresh();
    plan = assessCombat(state);
    if (!plan.engage) {
      reason = plan.reason ?? "no_threat";
      break;
    }
    const target = plan.close[0]!;
    const armed = usableWeapon(state) !== null;
    const reach = swingRange(state);
    const prone = target.knockedDown === true;
    ctx.report(`fighting a zombie at ${target.distance.toFixed(1)} tiles`);
    // A swing only has a target inside the game's own reach, and a knocked-down one only inside the stomp distance:
    // stepping in first is what turns "swung at it and got bitten instead" into a hit.
    if (target.distance > reach || (prone && target.distance >= STOMP_RANGE)) {
      if (approaches >= MAX_APPROACHES) {
        reason = "out_of_reach";
        break;
      }
      approaches += 1;
      const walked = await walkTo(ctx, { x: target.x, y: target.y, z: state.z }, {
        clearance: 0,
        timeoutMs: 6_000,
        arrivalRadius: Math.max(0.3, reach - 0.25),
      });
      ctx.log("combat_approach", {
        targetId: target.id ?? null,
        distance: target.distance,
        reach,
        prone,
        status: walked.move.status,
        arrived: walked.arrived,
      });
      continue;
    }
    const mode = prone ? "stomp" : armed ? "melee" : "shove";
    let reply: AttackReply | null = null;
    let refusal: BridgeError | null = null;
    let waitBudget = ATTACK_RETRY_BUDGET_MS;
    let slippedOutOfReach = false;
    for (let attempt = 0; attempt <= ATTACK_RETRIES && reply === null; attempt++) {
      try {
        reply = await ctx.bridge.attack({ targetId: target.id, mode });
      } catch (error) {
        if (!(error instanceof BridgeError) || error.kind !== "http") throw error;
        // the game's own detail is what tells a hit-stun refusal from a swing blocked by a door
        ctx.log("combat_attack_refused", { code: error.code, message: error.message, detail: error.detail ?? null, mode, attempt: attempt + 1 });
        if (error.code === "target_out_of_reach" || error.code === "too_far_to_stomp") {
          // the zombie moved out of the swing between the reading and the press: step in again, do not swing at air
          refusal = error;
          slippedOutOfReach = true;
          break;
        }
        if (error.code !== "attack_refused") {
          return {
            status: "failed",
            summary: `the game refused the attack: ${error.code ?? error.message}`,
            detail: { reason: error.code ?? "attack_failed", weapon: weaponName, kills, solo, crowded, detail: error.detail ?? null },
          };
        }
        refusal = error;
        if (attempt < ATTACK_RETRIES && waitBudget > 0) {
          const wait = Math.min(ATTACK_RETRY_STEP_MS, waitBudget);
          waitBudget -= wait;
          await ctx.clock.sleep(wait, ctx.signal);
        }
      }
    }
    if (!reply) {
      if (slippedOutOfReach && approaches < MAX_APPROACHES) {
        approaches += 1;
        continue;
      }
      return {
        status: "escalate",
        summary: `the game refused the attack: ${refusal?.code ?? "attack_refused"}`,
        detail: { reason: refusal?.code ?? "attack_refused", weapon: weaponName, kills, solo, crowded, attempts: ATTACK_RETRIES + 1, detail: refusal?.detail ?? null },
      };
    }
    swings += 1;
    if (reply.kills > 0) {
      kills += reply.kills;
      stalledSwings = 0;
      // was the character swarmed when the kill landed? that is the difference the shift report shows
      const swarmed = plan.near.length >= 3;
      if (swarmed) crowded += reply.kills;
      else solo += reply.kills;
      ctx.kill?.(swarmed ? "crowded" : "solo");
      ctx.log("combat_kill", { targetId: reply.targetId, mode: reply.mode, swarmed, near: plan.near.length, zombieKills: reply.zombieKills });
    } else if (reply.mode === "none") {
      return { status: "failed", summary: "the swing did nothing (no weapon ready, no shove)", detail: { reason: "attack_refused", weapon: weaponName, kills } };
    } else {
      // repeated shoves/swings that never knock down or move the target mean a closed door or fence sits between them
      const targetId = target.id ?? null;
      const sameTarget = targetId !== null && lastTargetId === targetId;
      const unchanged = sameTarget && !reply.targetKnockedDown && Math.abs(reply.distance - lastTargetDist) < 0.25;
      stalledSwings = unchanged ? stalledSwings + 1 : 0;
      lastTargetId = targetId;
      lastTargetDist = reply.distance;
      if (stalledSwings >= 3) {
        return {
          status: "failed",
          summary: `swung ${swings} time(s) without hitting (likely blocked by a door or wall)`,
          detail: { reason: "blocked_by_obstacle", kills, solo, crowded, swings, weapon: weaponName },
        };
      }
    }
    await ctx.clock.sleep(ctx.pollMs, ctx.signal);
  }

  const summary =
    kills > 0
      ? `killed ${kills} zombie(s) with ${weaponName} in ${swings} swing(s)`
      : `swung ${swings} time(s) at a zombie with ${weaponName}, nothing died`;
  if (reason && reason !== "no_threat") {
    return { status: "aborted", summary: `${summary}; broke off (${reason})`, detail: { reason, kills, solo, crowded, swings, weapon: weaponName } };
  }
  return {
    status: kills > 0 ? "done" : "failed",
    summary,
    detail: { reason: kills > 0 ? undefined : "no_kill", kills, solo, crowded, swings, weapon: weaponName },
  };
}
