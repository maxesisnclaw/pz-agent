import type { PlayerState } from "./bridge-types";
import type { Policy } from "./policy";
import { activeCurfew } from "./policy";
import { distance2d, inSafehouse, zombiesWithin } from "./world";
import { MAX_WALK_DISTANCE } from "./skills/context";

export type Intent =
  | { kind: "shelter_and_lock" }
  | { kind: "scavenge_nearby"; radius?: number; thenUnload?: boolean }
  | { kind: "scavenge_neighborhood"; radius?: number; maxBuildings?: number; thenUnload?: boolean }
  | { kind: "unload_to_base"; sourceContainerKey?: string }
  | { kind: "maintain_needs"; eat?: boolean; drink?: boolean; bandage?: boolean }
  | { kind: "read_book"; itemId?: number };

export type RejectReason = "curfew" | "zombie_near" | "no_safehouse" | "out_of_radius" | "radius_exceeds_policy" | "focus_not_scavenge" | "task_running" | "paused" | "not_in_game" | "logged_out" | "bridge_error" | "singleplayer_plan_only";

export type GuardVerdict = { ok: true } | { ok: false; reason: RejectReason; message: string };

/**
 * Guarded Intent ticket check: evaluated against the live /state at the moment L2's order arrives, not against the
 * picture L2 had when it decided. Escape and housekeeping intents (shelter, needs) are never refused for safety.
 */
export function evaluateIntent(intent: Intent, state: PlayerState, policy: Policy): GuardVerdict {
  const home = policy.safehouse;
  const curfew = activeCurfew(policy, state.timeOfDay);
  const atHome = inSafehouse(state, home);
  const nearby = zombiesWithin(state, policy.minZombieClearance);

  switch (intent.kind) {
    case "shelter_and_lock":
      return home ? { ok: true } : { ok: false, reason: "no_safehouse", message: "no safehouse is configured; set one with a policy update first" };
    case "maintain_needs":
      return { ok: true };
    case "unload_to_base":
      if (!home) return { ok: false, reason: "no_safehouse", message: "no safehouse is configured" };
      if (curfew && !atHome) return { ok: false, reason: "curfew", message: `curfew ${curfew.startHour}-${curfew.endHour} is active and the character is outside the safehouse` };
      if (!atHome && distance2d(state.x, state.y, home.x, home.y) > MAX_WALK_DISTANCE) {
        return { ok: false, reason: "out_of_radius", message: `${home.name} is more than ${MAX_WALK_DISTANCE} tiles away; the walk home would leave the loaded map` };
      }
      if (nearby.length > 0 && !atHome) return { ok: false, reason: "zombie_near", message: `${nearby.length} zombie(s) within ${policy.minZombieClearance} tiles and the character is not at the safehouse` };
      return { ok: true };
    case "read_book":
      if (curfew && !atHome) return { ok: false, reason: "curfew", message: `curfew ${curfew.startHour}-${curfew.endHour} is active; read at the safehouse` };
      if (nearby.length > 0) return { ok: false, reason: "zombie_near", message: `${nearby.length} zombie(s) within ${policy.minZombieClearance} tiles` };
      return { ok: true };
    case "scavenge_nearby":
    case "scavenge_neighborhood": {
      if (!home) return { ok: false, reason: "no_safehouse", message: "scavenging needs a safehouse to return to" };
      if (policy.focus !== "scavenge") return { ok: false, reason: "focus_not_scavenge", message: `the current focus is "${policy.focus}"; going out is not what is wanted right now` };
      if (curfew) return { ok: false, reason: "curfew", message: `curfew ${curfew.startHour}-${curfew.endHour} is active (game hour ${state.timeOfDay.toFixed(1)})` };
      if (nearby.length > 0) return { ok: false, reason: "zombie_near", message: `${nearby.length} zombie(s) within ${policy.minZombieClearance} tiles of the character` };
      if (intent.radius !== undefined && intent.radius > policy.scavengeRadius) {
        return { ok: false, reason: "radius_exceeds_policy", message: `requested radius ${intent.radius} exceeds policy scavengeRadius ${policy.scavengeRadius}` };
      }
      if (distance2d(state.x, state.y, home.x, home.y) > policy.scavengeRadius) {
        return { ok: false, reason: "out_of_radius", message: `the character is farther than scavengeRadius ${policy.scavengeRadius} from ${home.name}` };
      }
      return { ok: true };
    }
  }
}
