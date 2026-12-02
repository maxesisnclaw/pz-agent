/**
 * The main objective of this life: one line the character is working toward ("去消防局拿消防斧", "备齐武器、鞋子和背包"),
 * shown in the right-top card and in the `[现场]` block, and advanced by itself as the character walks, or rewritten by
 * the thinking layer through `submit_plan.macro_goal`.
 *
 * The rules here are pure: what the goal should be is decided from the character's state, the town's landmarks and what
 * this life already finished. Persistence is `EvolutionLedger`'s business (it owns `generations.json`).
 */

import type { PlayerState } from "./bridge-types";
import { compassFrom, nearbyLandmarks, type Landmark } from "./landmarks";

export interface MacroGoal {
  /** Stable id: `helicopter`, `basic_gear`, `clinic`, `fire`, `school`, … */
  id: string;
  /** At most 18 characters, plain Chinese, no engine words. */
  title: string;
  /** The place it is about (a landmark name), when it is about one. */
  landmark?: string | null;
  targetX?: number | null;
  targetY?: number | null;
  /** One short line of why, shown under the goal. */
  reason?: string;
  status: "active" | "done";
  setBy: "auto" | "l2" | "user";
  updatedAt: string;
}

/** The port the engine and the daemon use to read and write the one main objective of the current life. */
export interface MacroGoalPort {
  get(): MacroGoal | null;
  set(goal: MacroGoal | null): void;
  /** Ids of the objectives this life already closed; they are not proposed again until the next life. */
  completed(): string[];
  complete(id: string): void;
}

export const MAX_MACRO_TITLE = 18;
/** Close enough to count as "got there" (the character is on the doorstep of a landmark). */
export const MACRO_ARRIVE_TILES = 25;
/** A deep wound and a clinic this close is worth the walk before anything else. */
export const MACRO_CLINIC_TILES = 300;

/** The place each stage of the walk-to-town ladder is about, in the order a survivor wants them. */
export const MACRO_LADDER: ReadonlyArray<{ kind: string; title: string; reason: string }> = [
  { kind: "clinic", title: "去诊所找缝合针和药品", reason: "身上有没缝的深伤，诊所最可能有缝合针" },
  { kind: "fire", title: "去消防局拿消防斧", reason: "消防斧是最稳的近战武器，值一趟" },
  { kind: "school", title: "去学校找大背包", reason: "大书包能一次多背一倍的东西" },
  { kind: "police", title: "去警察局搜装备", reason: "警察局有防弹衣、警棍和弹药" },
  { kind: "supermarket", title: "去超市囤粮", reason: "超市有成排的罐头和水，够吃很多天" },
  { kind: "junkyard", title: "去废车场找工具", reason: "废车场有千斤顶、电池和车钥匙" },
  { kind: "hardware", title: "去五金店找工具", reason: "五金店有撬棍、锤子和发电机工具" },
];

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Shoes that are gone (nothing on the feet, or worn through) are bare feet to the engine on glass and rough ground. */
export function lackingBasicGear(state: PlayerState | null): string[] {
  if (!state) return [];
  const missing: string[] = [];
  if (state.shoesCondition === null || state.shoesCondition === undefined || state.shoesCondition <= 0) missing.push("完好鞋");
  if (!state.backBag) missing.push("背包");
  if (!state.equippedWeapon) missing.push("近战武器");
  return missing;
}

/** A deep wound that is not stitched yet (any body part). */
export function hasOpenDeepWound(state: PlayerState | null): boolean {
  if (!state) return false;
  return state.injuries.some((injury) => ((injury.deepWoundTime ?? 0) > 0 || injury.deepWounded === true) && injury.stitched !== true);
}

export interface MacroRecommendInput {
  state: PlayerState | null;
  landmarks: readonly Landmark[];
  /** Ids this life already closed. */
  completed: readonly string[];
  /** Real time for `updatedAt`; injected so the rules stay pure. */
  now?: () => string;
}

/**
 * What the main objective should be right now, or null when there is nothing to say (no state yet, no town loaded and
 * the basics are in hand). A helicopter overhead always wins: it is the one thing that must be answered immediately.
 */
export function recommendMacroGoal(input: MacroRecommendInput): MacroGoal | null {
  const { state, landmarks, completed } = input;
  const now = input.now ?? (() => new Date().toISOString());
  const base = { status: "active" as const, setBy: "auto" as const, updatedAt: now() };
  const sx = state?.x ?? 0;
  const sy = state?.y ?? 0;
  if (state?.helicopter?.active === true) {
    const dist = typeof state.helicopter.dist === "number" ? state.helicopter.dist : null;
    return {
      ...base,
      id: "helicopter",
      title: "躲避直升机",
      landmark: null,
      targetX: null,
      targetY: null,
      reason: dist === null ? "直升机在上空盘旋，关门守屋别露头" : `直升机在上空 ${Math.round(dist)} 格，关门守屋别露头`,
    };
  }
  if (!state) return null;
  const missing = lackingBasicGear(state);
  if (missing.length > 0) {
    return {
      ...base,
      id: "basic_gear",
      title: "备齐武器、鞋子和背包",
      landmark: null,
      targetX: null,
      targetY: null,
      reason: `身上还缺${missing.join("、")}`,
    };
  }
  const done = new Set(completed);
  const clinicDue = hasOpenDeepWound(state);
  for (const stage of MACRO_LADDER) {
    if (done.has(stage.kind)) continue;
    if (stage.kind === "clinic" && !clinicDue) continue;
    const candidates = landmarks.filter((landmark) => landmark.kind === stage.kind);
    if (candidates.length === 0) continue;
    const [nearest] = nearbyLandmarks(candidates, sx, sy, { maxDist: stage.kind === "clinic" ? MACRO_CLINIC_TILES : 400, limit: 1 });
    if (!nearest) continue;
    return {
      ...base,
      id: stage.kind,
      title: stage.title,
      landmark: nearest.landmark.name,
      targetX: round1(nearest.landmark.x),
      targetY: round1(nearest.landmark.y),
      reason: stage.reason,
    };
  }
  return null;
}

/** The distance and compass word from the character to the goal's target, or null without a target. */
export function macroBearing(goal: Pick<MacroGoal, "targetX" | "targetY"> | null, x: number, y: number): { direction: string; distance: number } | null {
  if (!goal || typeof goal.targetX !== "number" || typeof goal.targetY !== "number") return null;
  return {
    direction: compassFrom({ x, y }, { x: goal.targetX, y: goal.targetY }),
    distance: round1(Math.hypot(goal.targetX - x, goal.targetY - y)),
  };
}

/**
 * Whether the character has arrived at the goal's place: within {@link MACRO_ARRIVE_TILES} of a target, or of the
 * landmarks that carry the goal's name when it has no target coordinates.
 */
export function macroArrived(goal: MacroGoal, state: PlayerState, landmarks: readonly Landmark[] = []): boolean {
  if (typeof goal.targetX === "number" && typeof goal.targetY === "number") {
    return Math.hypot(goal.targetX - state.x, goal.targetY - state.y) <= MACRO_ARRIVE_TILES;
  }
  if (!goal.landmark) return false;
  return landmarks.some((landmark) => landmark.name === goal.landmark && Math.hypot(landmark.x - state.x, landmark.y - state.y) <= MACRO_ARRIVE_TILES);
}

/** The goal in the viewer's words: `消防局`-style title plus where it is from here (`西南 174 格`, or `关门守屋`). */
export interface MacroGoalView {
  title: string;
  distanceText: string | null;
  urgent?: boolean;
}

export function macroGoalView(goal: MacroGoal | null, state: PlayerState | null): MacroGoalView | null {
  if (!goal || goal.status !== "active") return null;
  if (goal.id === "helicopter") return { title: goal.title, distanceText: "关门守屋", urgent: true };
  const bearing = state ? macroBearing(goal, state.x, state.y) : null;
  return { title: goal.title, distanceText: bearing ? `${bearing.direction} ${Math.round(bearing.distance)} 格` : null };
}
