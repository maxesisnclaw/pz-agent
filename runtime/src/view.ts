import type { BuildingEntry, InjuryEntry, PlayerState } from "./bridge-types";
import { TASK_NAMES } from "./briefs";
import type { ExploredBuildings } from "./explored";
import type { EngineStatus } from "./l1-engine";
import { FOCUS_LABELS, type Policy, type StrategyField } from "./policy";
import { CARRY_LIMIT_RATIO } from "./opportunistic";
import { plainWords } from "./plain";
import type { TaskKind } from "./skills/context";
import { bodyPartName, distance2d, gameDayOf, inSafehouse, round, weightRatio } from "./world";

/** What the owner sees in the header: one of three states (plus "not in game" while the client is on a menu). */
export type RunState = "active" | "paused" | "logged_out" | "offline";

export const RUN_STATE_LABELS: Record<RunState, string> = {
  active: "代管中",
  paused: "已暂停（手动接管）",
  logged_out: "已安全退服",
  offline: "未在游戏中",
};

const ROOM_NAMES: Record<string, string> = {
  kitchen: "厨房",
  bedroom: "卧室",
  livingroom: "客厅",
  bathroom: "浴室",
  hall: "走廊",
  garage: "车库",
  basement: "地下室",
  closet: "衣帽间",
  laundry: "洗衣房",
  diningroom: "餐厅",
  storage: "储藏室",
  office: "办公室",
  shed: "棚屋",
};

const COMPASS = ["东", "东南", "南", "西南", "西", "西北", "北", "东北"] as const;

/** Compass word for the direction from `from` to `to` (screen coordinates: +x east, +y south). */
export function compassWord(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const angle = Math.atan2(to.y - from.y, to.x - from.x); // 0 = east, +90° = south
  const index = Math.round(((angle * 180) / Math.PI + 360) / 45) % 8;
  return COMPASS[index]!;
}

/** A room name already said by the safehouse's own name ("客厅安全屋" + "客厅") is not said twice. */
const repeats = (home: string, room: string): boolean => home.includes(room) || room.includes(home);

/** Area name for the header: the safehouse or a room name, never bare coordinates. */
export function regionLabel(state: PlayerState | null, policy: Policy): string {
  if (!state) return "未知";
  const room = state.roomName ? (ROOM_NAMES[state.roomName.toLowerCase()] ?? state.roomName) : null;
  const home = policy.safehouse;
  if (home && inSafehouse(state, home)) return room && !repeats(home.name, room) ? `${home.name}（${room}）` : home.name;
  if (!state.isOutside && room) return `室内（${room}）`;
  if (!state.isOutside) return "室内";
  if (!home) return "室外";
  const away = Math.round(distance2d(state.x, state.y, home.x, home.y));
  return away <= 3 ? `${home.name}门口` : `${home.name}${compassWord(home, state)}侧 ${away} 米外`;
}

export function injuryLines(injuries: InjuryEntry[]): string[] {
  const lines: string[] = [];
  for (const injury of injuries) {
    const kinds = [
      injury.bleeding ? "出血" : null,
      injury.bitten ? "被咬" : null,
      injury.deepWounded ? "深伤" : null,
      injury.cut ? "割伤" : null,
      injury.scratched ? "擦伤" : null,
      injury.burnt ? "烧伤" : null,
      // bridge 0.7.3: a shard the character can feel but the wound alone never showed, and a fracture with or without its splint
      injury.haveGlass ? "嵌着碎玻璃" : null,
      injury.fractured ? (injury.splint ? "骨折（已打夹板）" : "骨折（没打夹板）") : null,
      injury.infected ? "感染" : null,
    ].filter((kind): kind is string => kind !== null);
    if (kinds.length === 0) continue;
    // the dressing word is about a wound being covered; one that has gone bad says so in plain words
    const dressing = injury.bandaged !== true ? "（未包扎）" : injury.bandageDirty === true || (injury.bandageLife ?? 1) <= 0 ? "（绷带该换了）" : "（已包扎）";
    lines.push(`${bodyPartName(injury.part)}${kinds.join("、")}${dressing}`);
  }
  return lines;
}

const clockOf = (gameTime: string): string => /\d{2}:\d{2}$/.exec(gameTime)?.[0] ?? "--:--";
const percent = (value: number): number => Math.max(0, Math.min(100, Math.round(value * 100)));

export interface CharacterView {
  name: string | null;
  runState: RunState;
  runStateLabel: string;
  gameDay: number | null;
  clock: string | null;
  region: string;
  /** 0..100 each. Satiety and hydration are `1 - hunger` / `1 - thirst`. */
  health: number | null;
  satiety: number | null;
  hydration: number | null;
  weight: { current: number; max: number; ratio: number; returnLine: number; over: boolean } | null;
  injuries: string[];
  action: string;
  safehouseSet: boolean;
  focus: string;
}

export function runStateOf(status: Pick<EngineStatus, "paused" | "loggedOut" | "online">): RunState {
  if (status.paused) return "paused";
  if (status.loggedOut) return "logged_out";
  return status.online ? "active" : "offline";
}

export function currentActionLabel(task: EngineStatus["task"]): string {
  return task ? (TASK_NAMES[task.kind as TaskKind] ?? "忙着别的事") : "空闲";
}

export function buildCharacterView(status: EngineStatus, state: PlayerState | null, policy: Policy): CharacterView {
  const runState = runStateOf(status);
  return {
    name: state?.name ?? null,
    runState,
    runStateLabel: RUN_STATE_LABELS[runState],
    gameDay: state ? gameDayOf(state) : null,
    clock: state ? clockOf(state.gameTime) : null,
    region: regionLabel(state, policy),
    health: state ? percent(state.health) : null,
    satiety: state ? percent(1 - state.hunger) : null,
    hydration: state ? percent(1 - state.thirst) : null,
    weight: state ? { current: round(state.inventoryWeight, 1), max: state.maxWeight, ratio: round(weightRatio(state), 3), returnLine: CARRY_LIMIT_RATIO, over: weightRatio(state) > CARRY_LIMIT_RATIO } : null,
    injuries: state ? injuryLines(state.injuries) : [],
    action: currentActionLabel(status.task),
    safehouseSet: policy.safehouse !== null,
    focus: FOCUS_LABELS[policy.focus],
  };
}

export interface RadarBuilding {
  id: number;
  x: number;
  y: number;
  /** `cleared` = "已搜空", anything else still to search ("待搜"). */
  status: "unvisited" | "cleared" | "skipped_danger" | "locked_all";
  zombies: number;
}

export interface RadarModel {
  player: { x: number; y: number; z: number } | null;
  safehouse: { name: string; x: number; y: number; radius: number } | null;
  scavengeRadius: number;
  zombies: Array<{ x: number; y: number; distance: number; hunting: boolean; visible: boolean | null; sameBuilding: boolean | null }>;
  buildings: RadarBuilding[];
  /** Nearest zombie that matters (walled-off ones do not count) and how many are in the character's own building. */
  nearestThreat: { distance: number; indoors: number } | null;
}

export function buildRadar(state: PlayerState | null, policy: Policy, buildings: BuildingEntry[], explored: ExploredBuildings): RadarModel {
  const zombies = (state?.nearestZombies ?? []).filter((zombie) => zombie.floor === state?.z).map((zombie) => ({ x: round(zombie.x, 1), y: round(zombie.y, 1), distance: round(zombie.distance, 1), hunting: zombie.targetsPlayer, visible: zombie.visible ?? null, sameBuilding: zombie.sameBuilding ?? null }));
  const relevant = zombies.filter((zombie) => !(zombie.visible === false && zombie.sameBuilding === false && !zombie.hunting));
  const nearest = [...relevant].sort((a, b) => a.distance - b.distance)[0];
  const home = policy.safehouse;
  return {
    player: state ? { x: round(state.x, 1), y: round(state.y, 1), z: state.z } : null,
    safehouse: home ? { name: home.name, x: home.x, y: home.y, radius: home.radius } : null,
    scavengeRadius: policy.scavengeRadius,
    zombies,
    buildings: buildings
      .filter((building) => building.residential)
      .map((building) => ({ id: building.defId, x: building.centerX, y: building.centerY, status: explored.statusOf(building.defId), zombies: building.zombiesInside + building.zombiesAround6 })),
    nearestThreat: nearest ? { distance: nearest.distance, indoors: relevant.filter((zombie) => zombie.sameBuilding === true).length } : null,
  };
}

/** The shared strategy blackboard as the owner's page needs it. */
export function strategyView(policy: Policy) {
  // The stored change note is the model's own wording: code names (`scavenge`, `L2`, task names) must not reach the page.
  const pick = <K extends StrategyField>(field: K) => {
    const meta = policy.changeMeta[field];
    return {
      value: policy[field],
      locked: policy.locks[field],
      meta: meta ? { ...meta, reason: meta.reason ? plainWords(meta.reason) : meta.reason, verb: meta.verb ? plainWords(meta.verb) : meta.verb } : meta,
    };
  };
  return {
    version: policy.version,
    safehouse: policy.safehouse ? { name: policy.safehouse.name, radius: policy.safehouse.radius } : null,
    focus: pick("focus"),
    scavengeRadius: pick("scavengeRadius"),
    wishlist: pick("wishlist"),
    curfew: pick("curfew"),
    tvSchedule: pick("tvSchedule"),
    noSmashGlass: pick("noSmashGlass"),
    locks: policy.locks,
  };
}
