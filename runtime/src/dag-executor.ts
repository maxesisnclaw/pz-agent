/**
 * The thin executor: it walks one compiled plan and does exactly what the steps say, no more.
 *
 * No emergency decision is hard-coded here any more: what the body does about zombies, wounds, a broken weapon and idle time is the
 * answer of the 4 Hz script (`reflex-script/`: `reflex(snap, mem)` and `dmn(snap, mem)`, a sandboxed hot-swappable JS the model rewrites
 * after every death). While a step runs, the executor watches five live conditions every `pollMs` (bleeding, one zombie on the character,
 * two or more, a zombie that has spotted it, an unaware one nearby, endurance gone): the step's own branch decides — a later step is
 * jumped to at once, or the thinking layer is woken. Beside that watch, every tick `reflex()` is asked about the picture of that moment; a
 * non-null answer pre-empts the step the same way and wakes the thinking layer. From the wake to the next plan the body does what
 * `reflex()` — and, when it is silent, `dmn()` — answers each tick (`ReflexPilot.gap`). A new plan aborts whatever the body is doing and
 * takes over without a gap; a plan that has to think simply stops there.
 *
 * Walking and fighting are not done here at all (bridge 0.7.0): they are orders to the bridge's 60 Hz cerebellum, held by a
 * renewed lease (`body.ts`). The executor only picks the order, reads how it ended, and — because the cerebellum force-stops
 * whatever timed action the game is running while it holds a move input — gives the hand back (`/ctl/release`) before any step
 * that works through the game's own action queue (a door, a loot transfer, a menu entry, a craft, a bandage, sleep) and when a
 * plan is stopped.
 */

import { doorToast, equipToast, gainToasts, medicalToast, storeToast, type ToastKind } from "./action-toasts";
import { BridgeError } from "./bridge-client";
import type { ActionEnd, BridgeApi, CtlIntentRequest, DoorEntry, GameItem, InteractInvokeReply, InteractOption, NavVerb, PlayerState, RipClothingReply, WorldContainer } from "./bridge-types";
import { BodyLink, type BodyEnd, type BodyTiming, type RunOptions } from "./body";
import { AbortedError, silentLog, systemClock, type Clock, type LogFn } from "./infra";
import type { MapLedger } from "./map-ledger";
import {
  askTargetAction,
  implicitWhileFor,
  DAG_EVENTS,
  DIRECTION_WORDS,
  DIRECTIONS,
  DMN_LABELS,
  EVENT_LABELS,
  firstLabel,
  isAskTarget,
  isBodyAction,
  planView,
  resolveDmn,
  type ApproachTarget,
  type CompiledPlan,
  type DagAction,
  type DmnAction,
  type DagEvent,
  type DagNode,
  type PlanNodeState,
  type PlanProgress,
  type PlanView,
  type WhileThinkingAction,
} from "./plan-dag";
import type { Safehouse } from "./policy";
import { bestMeleeWeapon, meleeScore, usableWeapon } from "./skills/combat";
import { ReflexPilot, type BodyPrimitives, type ReflexDriver } from "./reflex-script/pilot";
import { ReflexRuntime } from "./reflex-script/runtime";
import type { PlanContext } from "./reflex-script/snapshot";
import type { ReflexAction, ReflexSnapshot } from "./reflex-script/types";
import { chooseFence } from "./terrain";
import { shortFn } from "./interact-view";
import { containerFreeWeight, isPrescriptionGlasses, isFluidContainer, isFloorContainer, isUsableBandage, isVehicleContainer } from "./items";
import { LiveMonitor, snapshotOf, type LiveEvent } from "./live-monitor";
import { bleedingParts, bodyPartName, inSafehouse, isShutOut, isWalledOff, medicalWork, untreatedWounds, zombiesWithin, type MedicalWork } from "./world";

export const DEFAULT_PLAN_POLL_MS = 250;

export interface PlanWake {
  plan: CompiledPlan;
  nodeId: string;
  nodeLabel: string;
  event: DagEvent;
  whileThinking: WhileThinkingAction;
  /** `result`: the step finished (ok/blocked); `live`: something happened while it was running. */
  source: "result" | "live";
  note: string;
  /** Set when the plan ended well and the body is doing its default-mode action while the next plan is written. */
  dmn?: DmnAction;
}

/** One finished plan step, as the daemon's anomaly watch sees it (the plan's own vocabulary). */
export interface PlanNodeEnd {
  plan: string;
  nodeId: string;
  label: string;
  /** 1-based position in the plan. */
  step: number;
  nodes: number;
  action: DagAction["type"];
  /** `ok` only when the step did what it was written for. */
  ok: boolean;
  event: DagEvent;
  note: string;
  source: "result" | "live";
}

export interface DagExecutorDeps {
  bridge: BridgeApi;
  /** Woken with everything it needs to re-plan: the step it stopped at, the event, and what the body is doing. */
  onAskL2: (wake: PlanWake) => void;
  clock?: Clock;
  log?: LogFn;
  pollMs?: number;
  onKill?: (kind: "solo" | "crowded") => void;
  onNote?: (text: string) => void;
  /** Every plan step that finished, for the daemon's unattended anomaly watch (`anomaly-watch.ts`); a throw here never breaks a plan. */
  onPlanNode?: (end: PlanNodeEnd) => void;
  /** One small thing the body just did, in the viewer's words (`+1 断线钳`, `关上大门`); shown at the bottom-left of the stream. */
  onToast?: (text: string, kind: ToastKind) => void;
  /** Whether the character stands in its registered safehouse (the tidy-home DMN only puts loot away there). */
  inSafehouse?: (state: PlayerState) => boolean;
  /** The registered safehouse (`go_home` walks there). */
  safehouse?: () => Safehouse | null;
  /** What this life has learned of the neighbourhood: entered, searched, locked (see `map-ledger.ts`). */
  ledger?: MapLedger;
  /** Lease timing of the cerebellum orders: 12 s lease renewed every 4 s, `/ctl/state` every 250 ms. Tests shorten it. */
  body?: Partial<BodyTiming>;
  /**
   * The 4 Hz script layer (`reflex-script/`): its `reflex()` / `dmn()` answers drive the body while the thinking layer writes the next plan and
   * watch over the running step. Left out, an in-memory runtime on the factory script is used.
   */
  reflex?: ReflexRuntime;
}

export interface DagExecutorStatus {
  plan: CompiledPlan | null;
  progress: PlanProgress | null;
  running: boolean;
  waiting: boolean;
}

interface ActionOutcome {
  ok: boolean;
  note: string;
  /** A `blocked` reason the model should see (`no_food`, `car_locked`, …); free text otherwise. */
  code?: string;
  /** The step ended with something other than ok/blocked (a fight that found a second zombie closing in). */
  event?: DagEvent;
  /** The step ran out of time while its action was still going: it is told as slow, never as a wall in the way. */
  timedOut?: boolean;
}

/**
 * The plan's own interactive dressing: the game menu entry that applies a bandage or tears a garment into rags (`interact` with
 * `onRipClothing` / a bandage function, or the `RipClothing` craft recipe) answers bleeding like a `bandage` step does. Matched on the
 * game function; the label is the model's own words, so it counts only when it STARTS with the verb (taking a bandage out of a
 * cupboard or looting a shirt is not a dressing).
 */
const DRESSING_FN = /RipClothing|RipSheets|ApplyBandage|Bandage/i;
const DRESSING_LABEL = /^\s*(包扎|撕|拆布|Apply Bandage|Bandage\b|Rip\b)/i;
export function isDressingStep(step: DagAction): boolean {
  if (step.type === "interact") return DRESSING_FN.test(step.fn) || (step.label !== undefined && DRESSING_LABEL.test(step.label));
  if (step.type === "craft") return /^Rip(Clothing|Sheets)/i.test(step.recipe) || (step.label !== undefined && DRESSING_LABEL.test(step.label));
  return false;
}

/**
 * What a finished `/action/bandage` really changed (bridge 0.7.3), in words the thinking layer can act on; null when nothing
 * did. A shard pulled, a soiled dressing swapped or a healed part's bandage taken off is a success just as much as a wound
 * dressed: the old rule saw only "fewer unbandaged wounds" and told the model 「伤口没有好转」 after every glass removal.
 */
export function describeMedical(before: MedicalWork, after: MedicalWork): string | null {
  const said: string[] = [];
  for (const part of before.glass) {
    if (after.glass.includes(part)) continue;
    said.push(`拔除了${bodyPartName(part)}的碎玻璃${after.dressed.includes(part) ? "，换好了干净绷带" : ""}`);
  }
  for (const part of before.dirty) {
    if (after.dirty.includes(part)) continue;
    said.push(`换掉了${bodyPartName(part)}的脏绷带`);
  }
  for (const part of before.healed) {
    if (after.healed.includes(part)) continue;
    said.push(`拆掉了${bodyPartName(part)}已经长好的旧绷带`);
  }
  if (after.wounds < before.wounds) said.push(`包好了 ${before.wounds - after.wounds} 处伤口`);
  else if (after.bleeding < before.bleeding) said.push(`止住了 ${before.bleeding - after.bleeding} 处出血`);
  return said.length > 0 ? said.join("，") : null;
}

const CARRIED = "inventory";
/** A dressing or a garment this close is taken when the character bleeds with nothing to dress with (the loot panel's own reach is about two tiles). */
const NEARBY_SUPPLY_RADIUS = 2;
/** How many garments are torn for one bandage step when the rags keep coming out dirty. */
const DRESSING_ATTEMPTS = 3;
/** A kite that answers two zombies is a short sprint first: how long the thinking layer's wake may be held back for that head start. */
const PAIR_HEAD_START_MS = 1_500;
/** DMN: how far a loot-more round puts the carried load before it stops taking things. */
const DMN_LOOT_WEIGHT_STOP = 0.7;
/** DMN tidy-home: loot is only put away from this load up, and only these categories of it. */
const DMN_STORE_FROM_RATIO = 0.55;
/** DMN watch walk: how far from where the idle spell began it goes before it turns back. */
const DMN_PACE_LEASH = 4;
/** DMN watch walk (bridge 0.7.2): the `/sectors` range asked for, the least clear distance of a direction worth a step, the nearest zombie (squares) that rules a direction out. */
const DMN_PACE_SECTOR_RANGE = 8;
const DMN_PACE_MIN_CLEAR = 2.5;
const DMN_PACE_ZOMBIE_NEAR = 4;
const DMN_DOOR_RADIUS = 6;
const DMN_CONTAINER_RADIUS = 5;
const DMN_SIT_CHUNK_MS = 1_000;
/** What ends the default-mode action: a zombie on the character, or a wound that was not bleeding when the model was told. */
const DMN_EMERGENCIES: ReadonlySet<LiveEvent> = new Set<LiveEvent>(["zombie_1", "zombie_2plus", "bleeding"]);
const APPLIANCE_TYPES = /fridge|freezer|stove|oven|microwave|washer|dryer|counter|sink/i;
/** Looting stops at this share of the carry limit: past it the character crawls, cannot climb and stops walking straight (12/8 kg live). */
export const LOOT_WEIGHT_STOP = 0.85;
/** Steps that can run for minutes and are cut at any moment: `hold_and_finish` does not apply to them once a zombie is on the character. */
const OPEN_ENDED_STEPS: ReadonlySet<string> = new Set(["wait", "sleep"]);
/** Equipping takes about a second: only done while the nearest zombie is farther than this. */
const SAFE_EQUIP_DISTANCE = 2.5;
/** A carried weapon replaces the one in the hands only when its blow is worth more than this many times as much (wear included). */
const WEAPON_SWAP_RATIO = 2;
/** What a navigation order may take before the run gives up on it (the bridge's own timeout is shorter; this is the backstop). */
const NAV_DEADLINE_MS = 90_000;
/** The longest one combat step is held (a fight that still has zombies after this is handed back to the thinking layer). */
const COMBAT_DEADLINE_MS = 45_000;
/** Home is "the spot the owner marked" when the character stands within this many tiles of it. */
const HOME_SPOT_RADIUS = 3;
const KITE_SPRINT_DISTANCE = 25;
/** The plan author's explicit orders for the thinking gap that are not reflexes: carried out once, ahead of the 4 Hz script's own answers. */
const EXPLICIT_WHILE: ReadonlySet<WhileThinkingAction> = new Set<WhileThinkingAction>(["close_nearest_door", "climb_escape_window", "stand_still"]);

/** The five idle-time words the model and the screen know, for what the script's `dmn()` answered. */
export function dmnLabelOf(action: ReflexAction | null): DmnAction {
  if (!action) return "stand_still";
  switch (action.type) {
    case "dmn_tidy":
      return "tidy_home";
    case "dmn_loot":
      return "loot_more";
    case "dmn_rest":
      return "sit_rest";
    case "navigate":
      return "cautious_drift";
    default:
      return "stand_still";
  }
}

/** What the script's answer is called in the note the thinking layer reads. */
function reflexWords(action: ReflexAction): string {
  switch (action.type) {
    case "bandage":
      return "止血";
    case "equip_spare":
      return "换备用武器";
    case "navigate":
      return "转向避开前面的怪";
    case "idle":
      return "原地待命";
    case "combat":
      return { peel_retreat: "拉开距离", clear_pocket: "清口袋", lure_to_fence: "引到护栏", hold_doorway: "守门口" }[action.stance];
    default:
      return action.type;
  }
}

/** The compass in turning order: a watch walk turns 135° (three steps of it) every round. */
const COMPASS_STEPS: readonly (typeof DIRECTIONS)[number][] = DIRECTIONS;

/** What the cerebellum's navigator says when it cannot get there, in plain words. */
const NAV_FAIL_WORDS: Record<string, string> = {
  no_entrance: "这栋屋子没有真正能进的门（门锁死、钉死或够不着，窗也翻不了）",
  unreachable: "过不去，中间隔着墙、锁着的门或矮护栏",
  no_building: "那栋建筑不在这里",
  no_room: "这栋建筑里没有那个房间",
  no_target: "没有可走到的目标",
  no_cell: "地图还没加载",
  goal_not_standable: "目标那一格站不下人（家具、墙或别的障碍）",
  player_unloaded: "脚下的地图还没加载",
  timeout: "走了很久还没走到",
  aborted_zombie: "旁边有僵尸太近，走路中止了",
  bleed_new: "走路时身上新添了伤、开始流血，已经停下，要先脱身止血",
  // bridge 0.7.3: nothing bit the character — this is the same body losing health on its own
  health_drop: "走路途中血量一直往下掉（没有新伤口）：多半是扎了碎玻璃、绷带脏了失效、生病或超重",
  blocked_by_zombies: "前面（或身边）有僵尸逼近，已经停下，没往尸群里走",
  stalled: "半路被卡在一个路点上过不去",
  stuck: "原地没挪动，前面多半被堵死了",
};
/** The reasons that reach the plan as a blocked reason the model can act on (the rest are `nav_<reason>`). */
const NAV_BLOCKED_CODES: ReadonlySet<string> = new Set(["no_entrance", "unreachable", "no_building", "no_room", "no_target", "goal_not_standable"]);
/** Why the hand was taken away from an order that was still running. */
const LOST_WORDS: Record<string, string> = {
  human_takeover: "主人动了键盘鼠标，把控制权接走了",
  paused: "游戏暂停了",
  dead: "人已经不在了",
  lease_expired: "身体的控制连接过期掉线了",
  replaced: "有别的指令抢走了控制权",
  faulted: "身体的控制组件出错退出了",
  release_requested: "有人把控制权收回去了",
  bridge_unreachable: "桥一直不回话",
  not_installed: "身体的控制组件还没装上",
  cerebellum_faulted: "身体的控制组件出错退出了",
};
/**
 * A bandage while thinking is only done with nothing standing this close (soak-v2-final gen 32: "dressed" with a hunter at 2.5 tiles, or
 * deferred four times in a row because a zombie stood at hand, and the character bled out). A dressing takes 4-5 s and a walker closes 4-5
 * tiles in that time, so the bleeding character is first pulled away to this distance (the bridge's peel_retreat for a bleeding character
 * ends at 7.5), and only then are all the wounds dressed.
 */
export const BANDAGE_SAFE_RADIUS = 7;
/** ...unless the hunters keep up through `BLEED_PEEL_ROUNDS` retreats: then nothing within bite reach is enough (a dressing at 3 tiles beats bleeding out). */
export const BANDAGE_REACH_RADIUS = 2.5;
/** A dressing under way is dropped (and the body backs off) the moment a standing zombie is this close: a bite lands there, and a dressing takes seconds. */
export const BANDAGE_ABORT_RADIUS = 2.4;
/** How long a window a step opened stays up after the step's own work is done, so a viewer can read it. */
export const PANEL_DWELL_MS = 2_000;
/** What one step may wait for a queued menu action or a craft to run out. */
const INTERACT_WAIT_MS = 30_000;
/**
 * A long native action (washing, a bath, a long read) that is still running when the base wait is over is not stuck, it is long:
 * it may run on up to this (live 2026-12-01: the wash at the basin was cut at 30 s, halfway through, and reported as a block).
 */
export const INTERACT_MAX_WAIT_MS = 90_000;
/** Past the base wait, a running action whose own progress was moving and then stood still this long is taken for stuck. */
export const ACTION_FROZEN_MS = 15_000;
/** A world target (a basin, a bed, a switch) farther than this from the character (tiles, centre of its tile) is walked up to first. */
export const INTERACT_REACH_TILES = 1.5;
/** How far `loot_nearby` / `store_loot` look for the box L2 named (the scan L2 reads is this wide), and how close counts as at the box. */
export const CONTAINER_REACH_RADIUS = 24;
export const CONTAINER_GRAB_TILES = 1.5;
/** How long the stove dial's report is waited for after the queue ran out, and how long a character is given to fall asleep after answering the bed's dialog. */
const OVEN_FEED_WAIT_MS = 4_000;
/** A television switched on by a step is kept low (the same level the old viewing skill used). */
const TV_VOLUME = 0.15;
const SLEEP_WAIT_MS = 45_000;
const CRAFT_WAIT_MS = 120_000;
/** The windows one step opened (by the bridge's `uiToken`): they are closed when the step ends, is cut, or the plan is replaced. */
interface NodeScope {
  tokens: Set<string>;
}
const httpCode = (error: unknown): string | null => (error instanceof BridgeError && error.kind === "http" ? error.code ?? "http_error" : null);
const notInGame = (error: unknown): boolean => error instanceof BridgeError && error.notInGame;

/**
 * The bridge's error codes are for the log, not for the thinking layer. Found live 2026-11-29: a blocked bandage step
 * woke L2 with nothing but "被挡住", so it kept trying cloth after cloth against the same missing_supplies; the reason
 * has to travel with the wake, in words a player would use.
 */
const CODE_WORDS: Record<string, string> = {
  missing_supplies: "身上没有能用的绷带",
  no_wounds: "身上没有要包的伤",
  no_food: "没有能吃的东西",
  no_safe_food: "手边没有能直接吃的东西",
  no_water: "没有干净的水",
  unreachable: "够不到",
  container_not_found: "那个柜子已经不在了",
  item_not_found: "那个东西不在了",
  object_not_found: "那个东西不在了",
  vehicle_locked: "车门锁着",
  locked: "锁着",
  no_bed: "没有床",
  no_power: "电视没电",
  no_curtain: "这扇门窗没有窗帘",
  invalid_placement: "那一格放不下（够不着、被挡住、有墙或太重）",
  not_safe: "这里不安全，睡不着",
  no_room: "那个箱子装不下了",
  not_a_bag: "那不是背包",
  not_a_weapon: "那不是武器",
  not_equippable: "那件东西穿不上",
  not_allowed: "游戏不让动这个箱子",
  no_target: "身边没有能下手的目标",
  window_barricaded: "这扇窗钉了木板",
  window_locked: "这扇窗锁着",
  not_a_window: "那是门不是窗",
  player_dead: "人已经不在了",
  no_safehouse: "还没登记安全屋",
  no_rippable_cloth: "身上和脚边都没有能撕的棉质衣物或床单（鞋、背包、帽子不撕；危急时会先脱身上的棉布衣服再撕）",
  not_rippable: "那件东西撕不了（只有棉布衣物和床单能撕成布条，穿着的会先脱下来）",
  cannot_rip: "游戏说现在撕不了这件",
  rip_refused: "游戏没接撕布条的动作",
  overweight: "背包已经接近负重上限，再拿会走不动",
  zombie_2plus: "第二只僵尸也贴上来了",
  option_changed: "那个菜单项已经变了",
  not_available: "现在做不了",
  unsupported_interactive_input: "这一项要靠鼠标键盘现场操作，不能直接点",
  target_not_found: "那个东西不在手边了",
  other_floor: "目标不在这一层",
  game_paused: "游戏暂停着",
  menu_busy: "菜单正被占用",
  interact_failed: "游戏执行这一项时出错了",
  recipe_not_found: "没有这个配方",
  recipe_unavailable: "这个配方还没学会",
  cannot_perform: "材料或工具不够",
  craft_refused: "游戏没接这个制作",
  action_cancelled: "游戏把这个动作取消了（被打断，或条件不满足被悄悄踢出队列）",
};
const codeWord = (code: string): string => CODE_WORDS[code] ?? code;
const codeWordOf = (outcome: ActionOutcome): string => (outcome.code ? codeWord(outcome.code) : outcome.note);

/** How the wait for a step's queued actions ended: the queue ran empty, the time ran out, or the engine itself ended one of them unfinished. */
type ActionWait = { status: "idle" } | { status: "timeout" } | { status: "cancelled"; outcome: ActionOutcome };
/** The actions queued after cursor `since` that the engine ended unfinished (nothing on a bridge that does not report them). */
const lostSince = (state: Pick<PlayerState, "recentActions">, since: number | undefined): ActionEnd[] =>
  since === undefined ? [] : (state.recentActions ?? []).filter((end) => end.seq > since && end.outcome !== "completed");
const cancelledOutcome = (lost: ActionEnd[]): ActionOutcome => ({
  ok: false,
  event: "blocked",
  code: "action_cancelled",
  note: lost.some((end) => end.outcome === "invalid") ? "游戏判定这个动作现在做不了（够不着、被挡住或条件变了），悄悄把它从队列里踢掉了" : "这个动作被打断或取消了，没有做完",
});

/** Whether a door / window is in the state a `door` step asked for. */
export function doorReached(op: Extract<DagAction, { type: "door" }>["op"], entry: Pick<DoorEntry, "open" | "locked" | "curtainOpen">): boolean {
  switch (op) {
    case "open":
      return entry.open === true;
    case "close":
      return entry.open !== true;
    case "lock":
      return entry.locked === true;
    case "unlock":
      return entry.locked !== true;
    case "curtain_close":
      return entry.curtainOpen !== true;
    case "curtain_open":
      return entry.curtainOpen === true;
  }
}
const DOOR_NO_EFFECT: Record<Extract<DagAction, { type: "door" }>["op"], string> = {
  open: "门没打开，可能上锁、被钉死或走不到门边",
  close: "门没关上，可能被东西卡住或走不到门边",
  lock: "门没锁上（要站在屋里才锁得上），或走不到门边",
  unlock: "锁没解开（可能需要钥匙），或走不到门边",
  curtain_close: "窗帘没拉上，可能走不到窗边",
  curtain_open: "窗帘没拉开，可能走不到窗边",
};

/** Things worth carrying out of a box the default-mode action opens: food and drink, dressings, weapons, clothes, bags. */
const worthTaking = (item: GameItem): boolean =>
  !item.food?.rotten && (item.food !== undefined || item.medical !== undefined || item.weapon !== undefined || item.clothing?.bodyLocation !== undefined || item.bag !== undefined || isFluidContainer(item));

/** Loot that can go back into a box without the character missing it: no food, drink, dressings, weapons, clothes, bags or lights. */
export const isSurplusLoot = (item: GameItem): boolean =>
  !item.equipped && !item.favorite && item.weight >= 0.3 && item.food === undefined && item.fluid === undefined && item.medical === undefined && item.weapon === undefined && item.clothing === undefined && item.bag === undefined && item.drainable === undefined && item.book === undefined;

/**
 * Bridge 0.7.4: shoes at condition 0 are bare feet to the engine (`IsoPlayer.updateFootInjuries`) — walking outdoors or over
 * broken glass keeps cutting them. Putting such a pair on is worse than keeping the slot; an older bridge sends no condition
 * and is never called worn out.
 */
const isWornOutShoes = (item: GameItem): boolean => /^shoe|boot/i.test(item.clothing?.bodyLocation ?? "") && (item.clothing?.condition ?? 1) <= 0;

/**
 * What the character is missing and has in the pack: a garment for a body slot nothing is worn on, a bag when it has none
 * (or a clearly bigger one than the one on its back). Items already tried are not tried again.
 */
export function pickWearable(state: Pick<PlayerState, "backBag">, items: GameItem[], tried: ReadonlySet<number>): GameItem | null {
  const worn = items.filter((item) => item.equipped);
  const slots = new Set(worn.map((item) => item.clothing?.bodyLocation).filter((slot): slot is string => typeof slot === "string"));
  const wornBag = worn.find((item) => item.bag?.canBeEquipped);
  // prescription glasses blur the picture of a character who is not short-sighted: never put on automatically
  const carried = items.filter((item) => !item.equipped && !tried.has(item.id) && !isPrescriptionGlasses(item));
  const garment = carried.find((item) => item.clothing?.bodyLocation && !slots.has(item.clothing.bodyLocation) && item.bag === undefined && !isWornOutShoes(item));
  if (garment) return garment;
  const bags = carried.filter((item) => item.bag?.canBeEquipped).sort((a, b) => (b.bag?.capacity ?? 0) - (a.bag?.capacity ?? 0));
  const best = bags[0];
  if (!best) return null;
  if (!state.backBag && !wornBag) return best;
  return (best.bag?.capacity ?? 0) >= (wornBag?.bag?.capacity ?? 0) + 4 ? best : null;
}

/** A step that ended with an error still has to say what happened, so the branch table can route it. */
const outcomeOf = (error: unknown): ActionOutcome => {
  const code = httpCode(error);
  if (code) return { ok: false, note: `游戏拒绝了这一步（${codeWord(code)}）`, code };
  return { ok: false, note: (error as Error).message };
};

export class DagExecutor {
  private readonly bridge: BridgeApi;
  private readonly clock: Clock;
  private readonly log: LogFn;
  private readonly pollMs: number;
  private readonly deps: DagExecutorDeps;
  /** The lease on the bridge's 60 Hz cerebellum: every walk and every fight goes through it. */
  private readonly body: BodyLink;

  private planValue: CompiledPlan | null = null;
  private states: Record<string, PlanNodeState> = {};
  private pointer = 0;
  private currentNodeId: string | null = null;
  private hitEvent: DagEvent | null = null;
  private thinking = false;
  private whileThinking: WhileThinkingAction | null = null;
  private triggerNote: string | null = null;
  /** Bumped by every load/stop: any loop or action holding an older number is stale and must fall silent. */
  private generation = 0;
  private loopPromise: Promise<void> | null = null;
  private restartAfterLoop = false;
  private nodeAbort: AbortController | null = null;
  private whileAbort: AbortController | null = null;
  private planWaiter: (() => void) | null = null;
  private lastWakeAt = 0;
  /** What is new since the last look: the only thing a running step is cut by (see `live-monitor.ts`). */
  private readonly monitor = new LiveMonitor();
  /** The default-mode action running right now (between a plan that ended well and the next one). */
  private dmnAction: DmnAction | null = null;
  /** Containers a DMN loot-more round already went through: not opened again this life. */
  private readonly dmnLooted = new Set<string>();
  /** Doors a DMN tidy round already tried to shut (a door that does not shut is not retried every round). */
  private readonly dmnDoorsTried = new Set<string>();
  /** Where this idle spell began (the watch walk stays near it) and how many watch-walk rounds it has done. */
  private dmnAnchor: { x: number; y: number; z: number } | null = null;
  private dmnPaceRound = 0;
  /** The 4 Hz script's pilot: snapshot, `reflex()` / `dmn()` and the driver that carries the answers out. */
  private readonly pilot: ReflexPilot;
  /** The last `/state` any look at the world read (the script's idle-time hint resolves against where the character stands). */
  private lastState: PlayerState | null = null;
  /** Garments / bags a DMN loot-more round already put on (or tried to): never retried. */
  private readonly dmnWearTried = new Set<number>();
  /** Every window token handed out by a step that has not been closed yet (the safety net for a plan that is replaced or stopped). */
  private readonly uiTokens = new Set<string>();

  constructor(deps: DagExecutorDeps) {
    this.deps = deps;
    this.bridge = deps.bridge;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? silentLog;
    this.pollMs = deps.pollMs ?? DEFAULT_PLAN_POLL_MS;
    this.body = new BodyLink(this.bridge, { timing: { pollMs: this.pollMs, ...deps.body }, clock: this.clock, log: this.log });
    this.pilot = new ReflexPilot({ bridge: this.bridge, clock: this.clock, log: this.log, runtime: deps.reflex ?? new ReflexRuntime({ log: this.log }), pollMs: this.pollMs, prims: this.reflexPrimitives() });
  }

  /** The 4 Hz script engine this executor runs (the daemon shows its status and hot-loads new versions into it). */
  get reflex(): ReflexRuntime {
    return this.pilot.runtime;
  }

  get currentPlan(): CompiledPlan | null {
    return this.planValue;
  }

  get isRunning(): boolean {
    return this.loopPromise !== null;
  }

  get isWaitingForPlan(): boolean {
    return this.thinking && this.planWaiter !== null;
  }

  get lastWake(): number {
    return this.lastWakeAt;
  }

  get planView(): PlanView | null {
    return this.planValue ? planView(this.planValue, this.progress() ?? {}) : null;
  }

  progress(): PlanProgress | null {
    if (!this.planValue) return null;
    return {
      currentNodeId: this.currentNodeId,
      states: { ...this.states },
      hitEvent: this.hitEvent,
      thinking: this.thinking,
      whileThinking: this.whileThinking,
      triggerNote: this.triggerNote,
      dmn: this.dmnAction,
    };
  }

  status(): DagExecutorStatus {
    return { plan: this.planValue, progress: this.progress(), running: this.loopPromise !== null, waiting: this.planWaiter !== null };
  }

  /** Take over with a fresh plan: whatever the body was doing is stopped, and the first step starts at once. */
  load(plan: CompiledPlan): void {
    this.generation += 1;
    this.pilot.rebase();
    this.nodeAbort?.abort();
    this.whileAbort?.abort();
    // The body keeps its hand across a plan swap when the new plan's first step walks or fights too (it replaces the order in
    // place); a step that works through the game's own action queue needs the hand back first (the cerebellum would force-stop it).
    const first = plan.nodes[0];
    if (!first || !isBodyAction(first.action)) void this.releaseBody("plan_replaced");
    void this.bridge.stop().catch(() => undefined);
    void this.closeAllUi();
    this.planValue = plan;
    this.states = Object.fromEntries(plan.nodes.map((node) => [node.id, "pending" as PlanNodeState]));
    this.pointer = 0;
    this.currentNodeId = null;
    this.hitEvent = null;
    this.thinking = false;
    this.whileThinking = null;
    this.triggerNote = null;
    this.dmnAction = null;
    this.releasePlanWaiter();
    // a new picture does not wipe what the thinking layer was just told: what stands now is the baseline, only what comes after is news
    this.monitor.rebase();
    this.log("plan_loaded", { title: plan.title, nodes: plan.nodes.length, reason: plan.reason });
    this.startLoop();
  }

  /**
   * Stand down (pause, death, logout, a new life). Nothing is walked afterwards until a plan arrives. Cheap and
   * idempotent: the engine calls it on every tick that cannot act (a menu, a dead character), and it must not send a
   * stop to the game each time when there was nothing to stop.
   */
  async stop(reason: string): Promise<void> {
    const hadWork = this.planValue !== null || this.loopPromise !== null || this.triggerNote !== null;
    this.generation += 1;
    this.nodeAbort?.abort();
    this.whileAbort?.abort();
    this.planValue = null;
    this.states = {};
    this.pointer = 0;
    this.currentNodeId = null;
    this.hitEvent = null;
    this.thinking = false;
    this.whileThinking = null;
    this.triggerNote = null;
    this.dmnAction = null;
    this.dmnLooted.clear();
    this.dmnDoorsTried.clear();
    this.releasePlanWaiter();
    this.monitor.rebase();
    this.pilot.rebase();
    this.lastState = null;
    this.restartAfterLoop = false;
    await this.releaseBody(`plan_stopped: ${reason}`);
    if (hadWork) await this.bridge.stop().catch(() => undefined);
    await this.closeAllUi();
    this.log("plan_stopped", { reason, hadWork });
  }

  // ---- the loop ---------------------------------------------------------------------------------------------------

  /**
   * One loop at a time. A plan that is loaded while the loop is still inside a step makes that loop end (its step throws
   * "superseded"), and `load` cannot start a second one while the first is still unwinding — found on the real machine
   * 2026-11-29: the new plan was accepted and then nothing ever ran it, the character stood in a zombie's reach until it died.
   * So a load that finds the loop alive asks for a restart, and the loop's own exit performs it.
   */
  private startLoop(): void {
    if (this.loopPromise) {
      this.restartAfterLoop = true;
      return;
    }
    this.restartAfterLoop = false;
    this.loopPromise = this.loop().finally(() => {
      this.loopPromise = null;
      if (this.restartAfterLoop && this.planValue) this.startLoop();
      this.restartAfterLoop = false;
    });
  }

  private async loop(): Promise<void> {
    try {
      while (this.planValue) {
        const plan = this.planValue;
        const generation = this.generation;
        const node = plan.nodes[this.pointer];
        if (!node) {
          this.finishPlan(plan);
          return;
        }
        this.currentNodeId = node.id;
        this.states[node.id] = "current";
        this.hitEvent = null;
        this.log("plan_node_start", { id: node.id, action: node.action.type });
        const outcome = await this.runNode(node, generation);
        if (generation !== this.generation || this.planValue !== plan) continue; // a new plan took over
        // A step that did NOT finish and hands the plan back to the thinking layer (blocked, cut by a live event) stays the
        // current step: it is the orange, waiting node the connector points at, never a green tick (a blocked "walk to the open
        // door" used to show ✓ with the 「被挡住」 note under it). A step that ran to its end (or only held its wake until it
        // was done) is done whatever comes next.
        const handedBack = isAskTarget(node.branches[outcome.event]);
        this.states[node.id] = handedBack && outcome.event !== "ok" && outcome.finished !== true ? "current" : "done";
        this.hitEvent = outcome.event;
        this.log("plan_node_done", { id: node.id, event: outcome.event, note: outcome.note, source: outcome.source });
        // the daemon's unattended anomaly watch sees every finished step (a plan that keeps dying on its first step is a
        // fact no single wake shows); a throw in the observer is logged, never carried into the plan loop
        try {
          this.deps.onPlanNode?.({
            plan: plan.title,
            nodeId: node.id,
            label: node.label,
            step: plan.nodes.indexOf(node) + 1,
            nodes: plan.nodes.length,
            action: node.action.type,
            ok: outcome.event === "ok",
            event: outcome.event,
            note: outcome.note,
            source: outcome.source,
          });
        } catch (error) {
          this.log("plan_observer_failed", { error: (error as Error).message });
        }
        const target = node.branches[outcome.event];
        if (isAskTarget(target)) {
          if (outcome.event === "ok" && plan.nodes.every((candidate) => candidate.action.type === "wait")) {
            // A plan that only waited has nothing to report. Waking the thinking layer here turns "sit and wait" into a
            // re-plan loop: found live 2026-11-29, 100+ identical 「坐着等」 plans at one paid model run every 7 s. The
            // engine's idle cadence (IDLE_WAKE_MS) picks the next plan up instead.
            this.log("plan_idle_quiet", { title: plan.title, nodes: plan.nodes.length });
            this.finishPlan(plan, { quiet: true });
            continue;
          }
          if (outcome.event === "ok" && plan.nodes[plan.nodes.length - 1] === node) {
            // The plan ended well: the thinking layer is woken with the picture of THIS moment, and the body keeps busy with the
            // plan's default-mode action for the 6–10 s the model needs. The next plan, whenever it comes, replaces it on the spot.
            await this.suspendDmn(node, plan);
            continue;
          }
          await this.suspend(node, outcome.event, outcome.whileOverride ?? askTargetAction(target) ?? implicitWhileFor(outcome.event, plan.defaultWhileThinking), outcome.source, outcome.note, outcome.noteOverride ?? null);
          continue;
        }
        this.jumpTo(plan, target);
      }
    } catch (error) {
      if (error instanceof AbortedError) return;
      this.log("plan_loop_failed", { error: (error as Error).message });
    }
  }


  private finishPlan(plan: CompiledPlan, options: { quiet?: boolean } = {}): void {
    if (!options.quiet) this.onNote(`「${plan.title}」走完了`);
    this.log("plan_finished", { title: plan.title, quiet: options.quiet ?? false });
    void this.releaseBody("plan_finished");
    this.planValue = null;
    this.currentNodeId = null;
    this.thinking = false;
    this.whileThinking = null;
    this.dmnAction = null;
    this.pointer = 0;
  }

  /** A branch that points at a later step: the steps in between are skipped, and the target starts immediately. */
  private jumpTo(plan: CompiledPlan, targetId: string): void {
    const index = plan.nodes.findIndex((node) => node.id === targetId);
    if (index < 0) {
      this.log("plan_edge_missing", { target: targetId });
      return;
    }
    // the steps strictly between the one just finished and the target are skipped, never the finished one
    for (let i = this.pointer + 1; i < index; i++) {
      const skipped = plan.nodes[i]!;
      if (skipped.id !== targetId) this.states[skipped.id] = "skipped";
    }
    this.states[targetId] = "current";
    this.pointer = index;
    this.currentNodeId = targetId;
  }

  /**
   * Wake the thinking layer and, in the same instant, hand the body to the 4 Hz script (`reflex-script/pilot.ts`): from here to the next
   * plan every tick `reflex()` — and `dmn()` when it is silent — answers what to do about the picture of that moment, and the body does it
   * through the same cerebellum orders and timed-action primitives as before (a peel, a pocket fight, a dressing, equipping the spare).
   * The plan's own while-thinking words stay what the model and the screen are told; the three that are an explicit order of the plan's
   * author rather than a reflex (shut the nearest door, climb out of the window, stand still) are carried out once, first.
   */
  private async suspend(node: DagNode, event: DagEvent, whileThinking: WhileThinkingAction, source: "result" | "live", detail: string | null = null, noteOverride: string | null = null): Promise<void> {
    const plan = this.planValue!;
    const generation = this.generation;
    const step = plan.nodes.indexOf(node) + 1;
    // Why the step ended travels with the wake: "被挡住" alone cannot be acted on. A live condition's own text is
    // about what is happening now and would only repeat the event label, so only a step's own result carries it.
    const reason = source === "result" && event !== "ok" && detail ? `（${detail}）` : "";
    const note = noteOverride ?? (event === "ok" ? `第 ${step} 步「${node.label}」做完了，等你安排下一步` : `第 ${step} 步「${node.label}」遇到“${EVENT_LABELS[event]}”${reason}`);
    // Two zombies on the character (soak r2: both deaths): the answer is a short sprint that buys distance first, and the
    // thinking layer is told once that has had a moment to take effect (or after 1.5 s), so the picture it reads is the one
    // after the sprint, not the one with both of them in arm's reach.
    if (event === "zombie_2plus" && whileThinking === "hold_and_finish") whileThinking = "kite_sprint";
    const pairSprint = event === "zombie_2plus" && (whileThinking === "kite_away" || whileThinking === "kite_sprint");
    if (pairSprint) whileThinking = "kite_sprint";
    this.thinking = true;
    this.dmnAction = null;
    this.whileThinking = whileThinking;
    this.triggerNote = note;
    this.lastWakeAt = this.clock.now();
    this.log("plan_wake_l2", { node: node.id, event, whileThinking, source, ...(pairSprint ? { headStart: true } : {}) });
    const wake: PlanWake = { plan, nodeId: node.id, nodeLabel: node.label, event, whileThinking, source, note };
    let woken = false;
    const wakeNow = (): void => {
      if (woken || generation !== this.generation) return;
      woken = true;
      this.deps.onAskL2(wake);
    };
    if (!pairSprint) wakeNow();
    const abort = new AbortController();
    this.whileAbort = abort;
    const over = (): boolean => generation !== this.generation || abort.signal.aborted;
    try {
      if (EXPLICIT_WHILE.has(whileThinking)) await this.runWhileThinking(whileThinking, abort.signal);
      const held: { driver: ReflexDriver | null } = { driver: null };
      const gap = this.pilot.gap({ over, signal: abort.signal, dmnHint: () => this.dmnHintFor(plan), onDriver: (made) => (held.driver = made) });
      if (pairSprint) {
        await Promise.race([held.driver!.firstSettled, this.clock.sleep(PAIR_HEAD_START_MS, abort.signal).catch(() => undefined)]);
        wakeNow();
      }
      await gap;
    } catch {
      // the script's wait failing changes nothing: the thinking layer is already on its way
    } finally {
      if (this.whileAbort === abort) this.whileAbort = null;
    }
    wakeNow();
    if (this.whileThinking === whileThinking) this.whileThinking = null;
    await this.waitForPlan(generation);
  }

  /** What the plan wrote as its idle-time preference, resolved for where the character stands (the script's `dmnHint`). */
  private dmnHintFor(plan: CompiledPlan): DmnAction {
    return resolveDmn(plan.dmn ?? null, this.lastState?.isOutside ?? false);
  }

  /**
   * The plan ended well: wake the thinking layer with the picture of this very moment (the wake reads the live snapshot and the
   * game picture when it runs) and keep the body busy with what the script's `dmn()` says for the 6–10 s the model needs. A new
   * plan ends it on the spot (`load` aborts it), never after it; a zombie on the character or fresh bleeding ends it too, and the
   * plan's while-thinking exit takes over with the latest picture reported again.
   */
  private async suspendDmn(node: DagNode, plan: CompiledPlan): Promise<void> {
    const generation = this.generation;
    let state: PlayerState | null = null;
    try {
      state = await this.bridge.state();
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
    }
    if (generation !== this.generation || this.planValue !== plan) return;
    if (state) this.lastState = state;
    const hint = resolveDmn(plan.dmn ?? null, state?.isOutside ?? false);
    // what the model and the screen are told the body does: the script's own answer for this moment (the hint when the picture is not there)
    let action: DmnAction = hint;
    if (state) {
      const first = await this.pilot.capture({ kind: "waiting_plan", stance: "", target: "", dmnHint: hint }, state).catch(() => null);
      if (generation !== this.generation || this.planValue !== plan) return;
      if (first) action = dmnLabelOf(this.pilot.runtime.tickDmn(first.snap).action);
    }
    const step = plan.nodes.indexOf(node) + 1;
    this.thinking = true;
    this.whileThinking = null;
    this.dmnAction = action;
    this.dmnAnchor = state ? { x: state.x, y: state.y, z: state.z } : null;
    this.dmnPaceRound = 0;
    this.triggerNote = `「${node.label}」做完了，${DMN_LABELS[action]} · 正在规划下一步`;
    this.lastWakeAt = this.clock.now();
    // What the thinking layer is about to be told is not news for the emergency watch below — except a zombie already on the
    // character: the body's idle time never goes on with one standing in reach.
    this.monitor.rebase(state ? { ...snapshotOf(state), pairIds: new Set(), touchIds: new Set() } : undefined);
    this.log("plan_wake_l2", { node: node.id, event: "ok", whileThinking: "stand_still", source: "result", dmn: action });
    this.log("plan_dmn_start", { action, title: plan.title, outside: state?.isOutside ?? null });
    this.deps.onAskL2({ plan, nodeId: node.id, nodeLabel: node.label, event: "ok", whileThinking: "stand_still", source: "result", note: `第 ${step} 步「${node.label}」做完了，等你安排下一步`, dmn: action });

    const abort = new AbortController();
    this.whileAbort = abort;
    const startedAt = this.clock.now();
    const gap = this.pilot.gap({
      over: () => generation !== this.generation || abort.signal.aborted,
      signal: abort.signal,
      dmnHint: () => hint,
      onDecision: (decided, from) => {
        if (from === "dmn" && generation === this.generation) this.dmnAction = dmnLabelOf(decided);
      },
    });
    let emergency: LiveEvent | undefined;
    try {
      while (!abort.signal.aborted && generation === this.generation) {
        emergency = (await this.watchLive(generation, abort.signal)).find((event) => DMN_EMERGENCIES.has(event));
        if (emergency) break;
        await this.clock.sleep(this.pollMs, abort.signal).catch(() => undefined);
      }
    } catch (error) {
      // a new plan (or a stop) aborted the watch: nothing left to do here. Anything else (the game ended) ends the loop.
      if (!(error instanceof AbortedError) || generation === this.generation) {
        abort.abort();
        await gap.catch(() => undefined);
        throw error;
      }
    } finally {
      if (this.whileAbort === abort) this.whileAbort = null;
    }
    abort.abort();
    if (generation !== this.generation) {
      this.log("plan_dmn_handover", { action, ms: this.clock.now() - startedAt });
      void gap.catch(() => undefined);
      return;
    }
    // an emergency: the body stops what it was doing and the plan's own exit runs, the model told again
    await this.bridge.stop().catch(() => undefined);
    await gap.catch(() => undefined);
    this.dmnAction = null;
    if (!emergency) return;
    this.log("plan_dmn_emergency", { action, event: emergency, ms: this.clock.now() - startedAt });
    // the node's own exit for that event (an implicit zombie_2plus / bleeding exit never inherits a stand-and-fight), not the bare default
    let whileAction = askTargetAction(node.branches[emergency]) ?? implicitWhileFor(emergency, plan.defaultWhileThinking);
    if (whileAction === "hold_and_finish") whileAction = emergency === "zombie_1" ? "shove_or_fight" : emergency === "zombie_2plus" ? "kite_away" : "stand_still";
    await this.suspend(node, emergency, whileAction, "live", null, `${DMN_LABELS[action]}时遇到“${EVENT_LABELS[emergency]}”，${firstLabel(whileAction)}，重新规划中`);
  }

  // ---- what the 4 Hz script's answers do to the body -----------------------------------------------------------------

  /** The primitives the script's pilot carries its answers out with: the same cerebellum orders and timed actions the plan steps use. */
  private reflexPrimitives(): BodyPrimitives {
    return {
      run: (action, source, signal) => this.runReflexAction(action, source, signal),
      haltQueue: async () => {
        await this.bridge.stop().catch(() => undefined);
      },
      standStill: async () => {
        await this.releaseBody("reflex_idle");
        await this.bridge.stop().catch(() => undefined);
      },
    };
  }

  /** One answer of the script, to its end. Resolves false when there was nothing to do (the pilot waits a beat before asking the same again). */
  private async runReflexAction(action: ReflexAction, source: "reflex" | "dmn", signal: AbortSignal): Promise<boolean> {
    switch (action.type) {
      case "combat":
        return this.reflexCombat(action, signal);
      case "navigate":
        return this.reflexNavigate(action, source, signal);
      case "bandage":
        return this.reflexBandage(signal);
      case "equip_spare":
        return this.equipSpare(signal);
      case "dmn_rest":
        await this.releaseBody("dmn_sit_rest");
        return this.dmnSitRest(signal);
      case "dmn_tidy": {
        await this.releaseBody("dmn_tidy_home");
        const state = await this.state(signal);
        return (await this.dmnTidyHome(state, signal)) || this.dmnPace(state, signal, { steps: [2, 3], lookMs: 1_200 });
      }
      case "dmn_loot": {
        await this.releaseBody("dmn_loot_more");
        const state = await this.state(signal);
        return (await this.dmnLootMore(state, signal)) || this.dmnPace(state, signal, { steps: [2, 3], lookMs: 1_200 });
      }
      case "idle":
        await this.releaseBody("reflex_idle");
        return true;
    }
  }

  /** A retreat is the cerebellum's own scored arc (or the compass direction the script chose); a fight is a pocket order, with the best carried weapon in the hands first. */
  private async reflexCombat(action: Extract<ReflexAction, { type: "combat" }>, signal: AbortSignal): Promise<boolean> {
    const order = await this.combatOrder({ type: "combat", stance: action.stance, ...(action.dir ? { direction: action.dir } : {}), ...(action.maxZombies !== undefined ? { maxZombies: action.maxZombies } : {}), ...(action.staminaFloor !== undefined ? { staminaFloor: action.staminaFloor } : {}), ...(action.stance === "peel_retreat" ? { distance: KITE_SPRINT_DISTANCE } : {}) });
    if ("blocked" in order) {
      this.log("reflex_combat_blocked", { stance: action.stance, code: order.blocked.code });
      return false;
    }
    if (action.stance === "peel_retreat") {
      const end = await this.drive(order.intent, signal, { deadlineMs: COMBAT_DEADLINE_MS });
      if (end.kind !== "fuse") await this.releaseBody("kite_done");
      return true;
    }
    await this.ensureWeapon(signal);
    const before = (await this.bridge.state().catch(() => null))?.zombieKills ?? 0;
    let end: BodyEnd;
    try {
      end = await this.drive(order.intent, signal, { calmMs: this.body.timing.calmMs, emptyMs: this.body.timing.emptyMs, idleMs: this.body.timing.idleMs, deadlineMs: COMBAT_DEADLINE_MS });
    } finally {
      await this.tallyKills(before);
    }
    if (end.kind !== "fuse") await this.releaseBody("while_fight_done");
    if (end.kind === "calm" && !end.sawZombies && action.stance === "clear_pocket") this.pilot.noteClearPocketCalm();
    return end.kind !== "calm" || end.sawZombies;
  }

  private async reflexNavigate(action: Extract<ReflexAction, { type: "navigate" }>, source: "reflex" | "dmn", signal: AbortSignal): Promise<boolean> {
    if (action.mode === "go_home") return (await this.goHome(signal)).ok;
    if (action.mode === "go_room") return (await this.goRoom({ type: "go_room", room: action.room! }, signal)).ok;
    const words = source === "dmn" ? { arrived: "向开阔处缓步走了一段", what: "戒备移动" } : { arrived: "避开前面的僵尸走了一段", what: "避让" };
    this.log("plan_dmn_action", { action: source === "dmn" ? "cautious_drift" : "reflex_head", direction: action.dir, dist: action.dist ?? 8 });
    const walked = await this.navigate("head", { dir: action.dir, dist: action.dist ?? 8 }, { run: action.run === true, timeoutMs: 20_000 }, signal, words);
    return walked.ok;
  }

  /** Dress every bleeding wound; a standing zombie inside bite reach drops the dressing (the script then decides again). */
  private async reflexBandage(signal: AbortSignal): Promise<boolean> {
    const result = await this.dressWounds(signal);
    this.pilot.invalidateBag();
    return result === "done" || result === "bite";
  }

  /** The best carried melee weapon other than the one in the hands goes into them (the script chose the moment). */
  private async equipSpare(signal: AbortSignal): Promise<boolean> {
    const inventory = await this.bridge.inventory().catch(() => null);
    const best = inventory ? bestMeleeWeapon(inventory.items.filter((item) => !item.equipped)) : null;
    this.pilot.invalidateBag();
    if (!best) return false;
    try {
      await this.releaseBody("equip_weapon");
      await this.bridge.equipWeapon(best.item.id);
      await this.waitIdle(signal, 15_000);
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      if (signal.aborted) throw error;
      this.log("plan_equip_failed", { item: best.item.id, code: httpCode(error) });
      return false;
    }
    this.log("plan_equip_verified", { item: best.item.id });
    this.toast(equipToast("换", best.item.name), "act");
    return true;
  }

  /** What the plan step is, in the words the script reads (`planKind` / `planStance` / `planTarget`). */
  private planContextOf(action: DagAction): PlanContext {
    switch (action.type) {
      case "combat":
        return { kind: "combat", stance: action.stance, target: "", dmnHint: "" };
      case "head":
        return { kind: "navigate", stance: "head", target: action.direction, dmnHint: "" };
      case "go_room":
        return { kind: "navigate", stance: "go_room", target: action.room, dmnHint: "" };
      case "enter_building":
        return { kind: "navigate", stance: "enter_building", target: action.buildingDefId, dmnHint: "" };
      case "go_home":
      case "move_to":
      case "approach":
        return { kind: "navigate", stance: action.type === "approach" ? "approach" : action.type === "go_home" ? "go_home" : "goto", target: "", dmnHint: "" };
      default:
        return { kind: "interact", stance: action.type, target: "", dmnHint: "" };
    }
  }

  /** The plan step already is what the script asked for: a dressing under a dressing step, a retreat under a retreat step. */
  private reflexAddressedBy(step: DagAction, action: ReflexAction, snap?: ReflexSnapshot): boolean {
    // a fight step puts the best carried weapon in the hands itself before it starts
    if (action.type === "equip_spare") return step.type === "combat";
    // the plan's own interactive dressing (the menu entry that applies a bandage / tears a garment into rags) is a dressing too
    if (action.type === "bandage") return step.type === "bandage" || isDressingStep(step);
    if (action.type === "combat") {
      // the same stance; a retreat step is the same answer when it names no direction of its own, or the very direction the script named
      if (step.type === "combat" && step.stance === action.stance && (step.stance !== "peel_retreat" || action.dir === undefined || step.direction === action.dir)) return true;
      if (action.stance === "peel_retreat") {
        // gen 14: the thinking layer's own rescue (a `head` with `run: true`) was cut one millisecond after it started by the script's
        // `peel_retreat`, five times in 50 s, and the thinking layer was woken for nothing each time. A run it wrote is the answer.
        if (step.type === "head" && step.run === true) return true;
        // trapped (the cerebellum's own fuse): the way out the thinking layer chose, a fight to break the ring, is not cut by the retreat that just failed
        if (step.type === "combat" && step.stance === "clear_pocket" && snap !== undefined && snap.fusedReason.startsWith("trapped")) return true;
      }
      return false;
    }
    return false;
  }

  /** The live event the thinking layer is told when the script pre-empts a step. */
  private eventForReflex(snap: ReflexSnapshot): DagEvent {
    if (snap.bleeding > 0) return "bleeding";
    if (snap.standingReachable >= 2) return "zombie_2plus";
    if (snap.zombiesReachable >= 1) return "zombie_1";
    if (snap.endurance < 0.25) return "low_endurance";
    return "blocked";
  }

  /** What the thinking layer sees on its screen for the body's immediate answer (the plan's own vocabulary). */
  private whileLabelForReflex(action: ReflexAction): WhileThinkingAction {
    if (action.type === "bandage") return "bandage_now";
    if (action.type === "combat") return action.stance === "peel_retreat" ? "kite_sprint" : "shove_or_fight";
    if (action.type === "navigate") return "kite_away";
    return "stand_still";
  }



  // ---- the default-mode action (DMN) ------------------------------------------------------------------------------




  /** Sits down and stays down until the round is aborted; the character stands up again on the way out. */
  private async dmnSitRest(signal: AbortSignal): Promise<boolean> {
    this.log("plan_dmn_action", { action: "sit_rest" });
    await this.bridge.sitRest(true).catch(() => undefined);
    try {
      for (;;) await this.clock.sleep(DMN_SIT_CHUNK_MS, signal);
    } finally {
      await this.bridge.sitRest(false).catch(() => undefined);
    }
  }


  /**
   * The heading of one watch-walk round, read off `/sectors` instead of turned blindly (bridge 0.7.2): from the compass order that turns
   * 135° every round, the first direction that is clear for at least `DMN_PACE_MIN_CLEAR` squares and has no zombie within
   * `DMN_PACE_ZOMBIE_NEAR` of the character. The step is the wanted one, never more than `clearDist − 1` (the goal stays a square
   * away from the wall or the window) and never under 1.2. Null = no such direction (a small bedroom: every way is a corner), or the
   * report did not come: the round is skipped instead of walking at a wall.
   */
  private async dmnPaceHeading(wanted: number): Promise<{ dir: (typeof DIRECTIONS)[number]; dist: number } | null> {
    const reply = await this.bridge.sectors(DMN_PACE_SECTOR_RANGE).catch(() => null);
    if (!reply) return null;
    for (let k = 0; k < COMPASS_STEPS.length; k++) {
      const dir = COMPASS_STEPS[(this.dmnPaceRound * 3 + k) % COMPASS_STEPS.length]!;
      const sector = reply.sectors.find((entry) => entry.dir === dir);
      if (!sector || sector.clearDist < DMN_PACE_MIN_CLEAR) continue;
      if (sector.zombies > 0 && (sector.nearestZombie ?? Infinity) <= DMN_PACE_ZOMBIE_NEAR) continue;
      return { dir, dist: Math.min(wanted, Math.max(1.2, sector.clearDist - 1.0)) };
    }
    return null;
  }

  /**
   * A small, slow watch walk for the idle seconds when nothing else is to be done: a few tiles out on a compass heading that turns
   * 135° every round (so the character faces a different way each time, like looking around) among the directions the sector report
   * calls clear (see `dmnPaceHeading`: no head-first walks into the corner of a small room), a short look, then back towards
   * where the idle time began — never a run, never far from that spot. A walk that fails (a wall in the way) is not
   * retried here: the next round simply picks the next heading.
   */
  private async dmnPace(state: PlayerState, signal: AbortSignal, options: { steps: [number, number]; lookMs: number }): Promise<boolean> {
    const anchor = (this.dmnAnchor ??= { x: state.x, y: state.y, z: state.z });
    if (anchor.z !== state.z) {
      anchor.x = state.x;
      anchor.y = state.y;
      anchor.z = state.z;
    }
    this.dmnPaceRound += 1;
    const fromAnchor = Math.hypot(state.x - anchor.x, state.y - anchor.y);
    const back = fromAnchor >= DMN_PACE_LEASH;
    if (!back) {
      const heading = await this.dmnPaceHeading(options.steps[this.dmnPaceRound % 2]!);
      if (!heading) {
        // every way from here is a wall within 2.5 squares: nothing to pace, the pilot asks again after its beat
        this.log("plan_dmn_action", { action: "pace_skip", round: this.dmnPaceRound, reason: "no_clear_sector" });
        return false;
      }
      this.log("plan_dmn_action", { action: "pace", round: this.dmnPaceRound, back, dir: heading.dir, dist: heading.dist });
      const walked = await this.navigate("head", { dir: heading.dir, dist: heading.dist }, { run: false, timeoutMs: 10_000 }, signal, { arrived: "绕着看了看", what: "四下看看" });
      if (walked.ok) await this.clock.sleep(options.lookMs, signal).catch(() => undefined);
      return walked.ok;
    }
    this.log("plan_dmn_action", { action: "pace", round: this.dmnPaceRound, back });
    const walked = await this.navigate("goto", { x: Math.floor(anchor.x), y: Math.floor(anchor.y) }, { run: false, arrivalRadius: 0.8, timeoutMs: 10_000 }, signal, { arrived: "走回了原地", what: "回到原地" });
    if (walked.ok) await this.clock.sleep(options.lookMs, signal).catch(() => undefined);
    return walked.ok;
  }

  /** Indoors: shut an open door or window next to the character; in the safehouse, put the surplus away. */
  private async dmnTidyHome(state: PlayerState, signal: AbortSignal): Promise<boolean> {
    if (state.isOutside) return false;
    const doors = (await this.bridge.doors(DMN_DOOR_RADIUS).catch(() => null))?.doors ?? [];
    const open = doors.filter((door) => door.open && !door.barricaded && door.distance >= 0.9 && !this.dmnDoorsTried.has(door.objectKey)).sort((a, b) => a.distance - b.distance)[0];
    if (open) {
      this.dmnDoorsTried.add(open.objectKey);
      this.log("plan_dmn_action", { action: "tidy_home", close: open.objectKey });
      try {
        await this.bridge.doorToggle({ objectKey: open.objectKey, op: "close", preferSide: open.insideSquare ? "inside" : "any" });
        await this.waitIdle(signal, 8_000);
        this.toast(doorToast("close"), "act");
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (signal.aborted) throw error;
      }
      return true;
    }
    if (!this.deps.inSafehouse?.(state) || (state.maxWeight > 0 ? state.inventoryWeight / state.maxWeight : 0) < DMN_STORE_FROM_RATIO) return false;
    const [inventory, containers] = await Promise.all([this.bridge.inventory().catch(() => null), this.bridge.containers(8).catch(() => null)]);
    if (!inventory || !containers) return false;
    const surplus = inventory.items.filter(isSurplusLoot).sort((a, b) => b.weight - a.weight).slice(0, 4);
    const box = containers.containers
      .filter((container) => !isVehicleContainer(container) && !isFloorContainer(container) && !APPLIANCE_TYPES.test(container.type) && containerFreeWeight(container) >= 0.5)
      .sort((a, b) => a.distance - b.distance)[0];
    if (surplus.length === 0 || !box) return false;
    let stored = 0;
    for (const item of surplus) {
      if (signal.aborted) throw new AbortedError();
      if (item.weight > containerFreeWeight(box)) continue;
      try {
        await this.bridge.transferItem({ itemId: item.id, from: item.container, to: box.containerKey });
        if (await this.waitIdle(signal, 8_000)) stored += 1;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        break;
      }
    }
    if (stored > 0) this.log("plan_dmn_action", { action: "tidy_home", stored, box: box.containerKey });
    this.toast(storeToast(stored), "act");
    return stored > 0;
  }

  /** Indoors: put on the garment or bag the character is missing, else go through the next box that has not been opened. */
  private async dmnLootMore(state: PlayerState, signal: AbortSignal): Promise<boolean> {
    if (state.isOutside || this.deps.inSafehouse?.(state)) return false;
    const inventory = await this.bridge.inventory().catch(() => null);
    const wear = inventory ? pickWearable(state, inventory.items, this.dmnWearTried) : null;
    if (wear) {
      this.dmnWearTried.add(wear.id);
      this.log("plan_dmn_action", { action: "loot_more", wear: wear.name });
      try {
        await this.bridge.wearItem(wear.id);
        await this.waitIdle(signal, 15_000);
        this.toast(equipToast(wear.bag ? "背" : "穿", wear.name), "act");
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (signal.aborted) throw error;
      }
      return true;
    }
    const ratio = state.maxWeight > 0 ? state.inventoryWeight / state.maxWeight : 0;
    if (ratio >= DMN_LOOT_WEIGHT_STOP) return false;
    const containers = (await this.bridge.containers(DMN_CONTAINER_RADIUS).catch(() => null))?.containers ?? [];
    const target = containers
      .filter((container) => !this.dmnLooted.has(container.containerKey) && !container.itemsPending && container.items.length > 0 && !isVehicleContainer(container) && !isFloorContainer(container))
      .sort((a, b) => a.distance - b.distance)[0];
    if (!target) return false;
    this.dmnLooted.add(target.containerKey);
    let taken = 0;
    const takenItems: GameItem[] = [];
    for (const item of target.items.filter(worthTaking).slice(0, 3)) {
      if (signal.aborted) throw new AbortedError();
      const now = await this.state(signal);
      if (now.maxWeight > 0 && (now.inventoryWeight + item.weight) / now.maxWeight > DMN_LOOT_WEIGHT_STOP) continue;
      try {
        await this.bridge.transferItem({ itemId: item.id, from: target.containerKey, to: CARRIED });
        if (await this.waitIdle(signal, 8_000)) {
          taken += 1;
          takenItems.push(item);
        }
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (httpCode(error) === "no_room") break;
      }
    }
    this.log("plan_dmn_action", { action: "loot_more", box: target.containerKey, taken });
    for (const line of gainToasts(takenItems)) this.toast(line, "gain");
    return true;
  }

  /**
   * Wait for the next plan. A plan that already arrived while the while-thinking action was running (or a stop) must not
   * be waited for again: the generation it belongs to is gone, so this resolves at once.
   */
  private waitForPlan(generation: number): Promise<void> {
    if (!this.planValue || this.generation !== generation) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.planWaiter = resolve;
    });
  }

  private releasePlanWaiter(): void {
    const waiter = this.planWaiter;
    this.planWaiter = null;
    waiter?.();
  }

  private assertCurrent(generation: number, signal?: AbortSignal): void {
    if (generation !== this.generation) throw new AbortedError("plan superseded");
    if (signal?.aborted) throw new AbortedError("action stopped");
  }

  // ---- one step ---------------------------------------------------------------------------------------------------

  /**
   * The 4 Hz script's safety watch over the running step: `reflex()` is asked about the picture of this moment, and a non-null answer
   * pre-empts the step exactly like a live event does (the running action is stopped, the thinking layer is woken, and the script's
   * answer is carried out at once by the waiting loop). A step that already is what the script asked for is left alone.
   */
  private async reflexGuard(node: DagNode, generation: number, signal: AbortSignal): Promise<{ event: DagEvent; note: string; whileLabel: WhileThinkingAction } | null> {
    const state = this.lastState;
    if (!state) return null;
    let found: Awaited<ReturnType<ReflexPilot["guard"]>>;
    try {
      found = await this.pilot.guard(this.planContextOf(node.action), state);
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
      return null;
    }
    this.assertCurrent(generation, signal);
    if (!found || this.reflexAddressedBy(node.action, found.action, found.snap)) return null;
    const event = this.eventForReflex(found.snap);
    return { event, whileLabel: this.whileLabelForReflex(found.action), note: `第 ${this.planValue!.nodes.indexOf(node) + 1} 步「${node.label}」遇到“${EVENT_LABELS[event]}”，反射先接管了身体（${reflexWords(found.action)}），停在原地等新安排` };
  }

  private async runNode(node: DagNode, generation: number): Promise<{ event: DagEvent; source: "result" | "live"; note: string; whileOverride?: WhileThinkingAction; finished?: boolean; noteOverride?: string }> {
    const abort = new AbortController();
    this.nodeAbort = abort;
    const signal = abort.signal;
    let whileOverride: WhileThinkingAction | null = null;
    let finished = false;
    let outcome: ActionOutcome = { ok: false, note: "not started" };
    let failure: unknown = null;
    const scope: NodeScope = { tokens: new Set<string>() };
    const actionPromise = this.runAction(node.action, signal, scope).then(
      (value) => {
        outcome = value;
      },
      (error) => {
        failure = error;
      },
    ).finally(() => {
      finished = true;
    });

    let held: LiveEvent | null = null;
    try {
      while (!finished) {
        this.assertCurrent(generation, signal);
        // What is new since the last look (see `live-monitor.ts`): the first one this step is not itself the answer to.
        const live = (await this.watchLive(generation, signal)).find((event) => !this.isAddressedBy(node.action, event, node.branches[event]));
        if (live) {
          const target = node.branches[live];
          let whileAction = askTargetAction(target);
          // `hold_and_finish` is for the last second of a bandage or a door. A step that can run for minutes (a 200 s sit,
          // a sleep, a TV programme) is never "nearly done": found live 2026-11-29 (soak-052-final), a plan that sat for 200 s
          // with spotted / zombie_1 both on hold_and_finish kept sitting for 65 s while the zombies came in and killed the
          // character. A zombie that has reached the character, or fresh bleeding, ends such a step like any other.
          if (whileAction === "hold_and_finish" && OPEN_ENDED_STEPS.has(node.action.type) && (live === "zombie_1" || live === "zombie_2plus" || live === "bleeding")) {
            whileAction = live === "zombie_1" ? "shove_or_fight" : live === "zombie_2plus" ? "kite_away" : "stand_still";
            whileOverride = whileAction;
          }
          if (whileAction === "hold_and_finish") {
            // the author wants this step finished first; the thinking layer is woken once it is
            held ??= live;
          } else {
            await this.interrupt(abort);
            return { event: live, source: "live", note: `执行中遇到“${EVENT_LABELS[live]}”，停在原地等新安排`, ...(whileOverride ? { whileOverride } : {}) };
          }
        }
        // The 4 Hz script's own watch over the step: a non-null answer pre-empts it the way a live event does.
        // A short step that `hold_and_finish` explicitly kept running (like a 200 ms wear) is only cut by fresh bleeding.
        const guarded = await this.reflexGuard(node, generation, signal);
        if (guarded && (held === null || guarded.event === "bleeding")) {
          await this.interrupt(abort);
          return { event: guarded.event, source: "live", note: guarded.note, noteOverride: guarded.note, whileOverride: guarded.whileLabel };
        }
        await Promise.race([actionPromise, this.clock.sleep(this.pollMs).catch(() => undefined)]);
        this.assertCurrent(generation, signal);
      }
      await actionPromise;
    } catch (error) {
      if (error instanceof AbortedError) throw error;
      if (generation !== this.generation) throw new AbortedError("plan superseded");
      failure = error;
    } finally {
      this.nodeAbort = null;
      abort.abort();
      // leaving the step (done, cut by an event, or the plan replaced): the windows THIS step opened go, nothing else
      await this.closeTokens(scope.tokens);
    }
    if (failure && notInGame(failure)) throw new AbortedError("the game session ended");
    if (held) return { event: held, source: "live", note: `“${EVENT_LABELS[held]}”发生在这一步后面，等我把手头做完`, finished: true };
    if (failure) {
      const failed = outcomeOf(failure);
      this.log("plan_action_failed", { id: node.id, type: node.action.type, code: failed.code, note: failed.note });
      return { event: "blocked", source: "result", note: failed.note };
    }
    // a slow step is told in its own words (`第 2 步「洗手」耗时太久先停手`), not under the label for a wall in the way
    if (outcome.timedOut) return { event: "blocked", source: "result", note: outcome.note, noteOverride: `第 ${(this.planValue?.nodes.indexOf(node) ?? 0) + 1} 步${outcome.note}` };
    return { event: outcome.event ?? (outcome.ok ? "ok" : "blocked"), source: "result", note: outcome.note };
  }

  /** Stop the running action now: 0-delay jump, or hand-over to the while-thinking action. */
  private async interrupt(abort: AbortController): Promise<void> {
    abort.abort();
    await this.bridge.stop().catch(() => undefined);
  }


  /** What is new since the last look, most urgent first (empty when nothing is). Every poll moves the baseline on: what was reported is old news. */
  private async watchLive(generation: number, signal: AbortSignal): Promise<LiveEvent[]> {
    let state: PlayerState;
    try {
      state = await this.bridge.state();
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
      return [];
    }
    this.assertCurrent(generation, signal);
    this.lastState = state;
    return this.monitor.step(snapshotOf(state));
  }

  // ---- the while-thinking actions ---------------------------------------------------------------------------------

  /**
   * The plan author's explicit orders for the thinking gap. Kiting, fighting and dressing are not in here any more: what the body
   * does about zombies and wounds while the model thinks is the 4 Hz script's answer (see `suspend`).
   */
  private async runWhileThinking(action: WhileThinkingAction, signal: AbortSignal): Promise<void> {
    this.log("plan_while_thinking", { action });
    switch (action) {
      case "close_nearest_door":
        await this.releaseBody("while_close_door");
        await this.closeNearestDoor(signal);
        return;
      case "climb_escape_window":
        await this.releaseBody("while_climb_window");
        await this.climbEscapeWindow(signal);
        return;
      case "stand_still":
        await this.releaseBody("while_stand_still");
        await this.bridge.stop().catch(() => undefined);
        await this.clock.sleep(400, signal).catch(() => undefined);
        return;
      default:
        return;
    }
  }



  /** Kills made since `before` (`/state.zombieKills`), told to the shift's tally: three or more of them in one fight is a crowded one. */
  private async tallyKills(before: number): Promise<number> {
    const now = (await this.bridge.state().catch(() => null))?.zombieKills ?? before;
    const kills = Math.max(0, now - before);
    for (let n = 0; n < kills; n++) this.deps.onKill?.(kills >= 3 ? "crowded" : "solo");
    if (kills > 0) this.log("plan_kill", { kills, crowded: kills >= 3 });
    return kills;
  }


  /**
   * Dresses every bleeding wound with what the character carries, one `/action/bandage` after the other until none is left bleeding
   * (it queues a dressing for each wound it has a bandage for; the wounds without one are torn rags for next). Returns `clean` when nothing
   * bled to begin with, `done` when the wounds are dressed, `bite` when a standing zombie came inside bite reach and the dressing was dropped,
   * `none` when there was nothing to dress with.
   */
  private async dressWounds(signal: AbortSignal): Promise<"clean" | "done" | "bite" | "none"> {
    await this.releaseBody("while_bandage");
    let any = false;
    for (let round = 0; round < 3; round++) {
      const state = await this.state(signal);
      if (bleedingParts(state).length === 0) return any ? "done" : "clean";
      if (this.standingInReach(state, BANDAGE_ABORT_RADIUS)) return "bite";
      let dressed = false;
      for (let attempt = 0; attempt < 2 && !dressed; attempt++) {
        try {
          await this.bridge.bandage({ emergency: true });
          dressed = true;
        } catch (error) {
          if (notInGame(error)) throw new AbortedError();
          if (httpCode(error) !== "missing_supplies" || attempt > 0) break;
          // a spare garment in the pack can be torn in a second; failing that, still bleeding with nothing to dress with, the least
          // valuable garment on the body is taken off and torn (found live 2026-12-01 14:16: a neck wound bled out seconds later with
          // socks and clothes on, `plan_bandage_now_none` - staying dressed is not worth the life)
          let ripped = await this.ripClothing(undefined, signal, { allowEquipped: false }).catch(() => null);
          if (!ripped?.ok && bleedingParts(await this.state(signal)).length > 0) ripped = await this.ripClothing(undefined, signal, { allowEquipped: true }).catch(() => null);
          if (!ripped?.ok) break;
        }
      }
      if (!dressed) {
        this.log("plan_bandage_now_none", {});
        return any ? "done" : "none";
      }
      const waited = await this.waitDressing(signal, 8_000).catch(() => "done" as const);
      if (waited === "bite") {
        this.log("plan_bandage_now_interrupted", {});
        return "bite";
      }
      any = true;
    }
    this.log("plan_bandage_now_done", {});
    return "done";
  }




  /**
   * Bridge 0.7.4: with a standing zombie in the room — same floor, same building, no wall and no shut door between — a
   * station-keeping step (looting a cupboard, reading, the washing machine, a bed) is refused before it starts, instead of
   * standing next to the box with the character's back to it. The rule: within 6 tiles, or hunting the character within 7.
   * Null = nothing in the way.
   */
  private deskWorkBlocked(state: PlayerState): { event: DagEvent; note: string } | null {
    if (state.isOutside) return null;
    const near = zombiesWithin(state, 7).filter((zombie) => zombie.knockedDown !== true && zombie.sameBuilding !== false && !isShutOut(state, zombie));
    const inTheWay = near.filter((zombie) => zombie.distance <= 6 || (zombie.targetsPlayer === true && zombie.distance <= 7));
    if (inTheWay.length === 0) return null;
    const nearest = Math.min(...inTheWay.map((zombie) => zombie.distance));
    const hunting = inTheWay.some((zombie) => zombie.targetsPlayer === true);
    return {
      event: hunting ? "zombie_1" : "spotted",
      note: `屋里 ${nearest.toFixed(1)} 格内还有 ${inTheWay.length} 只站着的僵尸（同栋、没隔墙），先清干净或拉开再翻东西/站桩`,
    };
  }

  /** {@link deskWorkBlocked} against the latest `/state`; null when there is nothing in the way or no state at all. */
  private async deskWorkGuard(): Promise<ActionOutcome | null> {
    const state = await this.bridge.state().catch(() => null);
    if (!state) return null;
    const blocked = this.deskWorkBlocked(state);
    if (!blocked) return null;
    this.log("plan_desk_work_blocked", { event: blocked.event, note: blocked.note });
    return { ok: false, event: blocked.event, code: "zombie_in_the_room", note: blocked.note };
  }

  /**
   * A standing zombie that can come at the character from within `radius`: one that hunts it (or is closer than 3.5 tiles whatever it is doing),
   * is not on the ground and is not shut out behind a wall or a shut door. (`meleeReachable` is not the test: it only says a blow at the zombie's
   * square would land, which is inside the weapon's 1.25 tiles - a hunter 6 tiles off is the one a dressing has to be done away from.)
   */
  private standingInReach(state: PlayerState, radius: number): boolean {
    return zombiesWithin(state, radius).some((zombie) => zombie.knockedDown !== true && !isShutOut(state, zombie) && (zombie.targetsPlayer === true || zombie.distance < 3.5));
  }

  /** `waitIdle` for a dressing in the thinking gap: ends early, the queued action stopped, when a standing zombie comes within bite reach. */
  private async waitDressing(signal: AbortSignal, timeoutMs: number): Promise<"done" | "timeout" | "bite"> {
    const deadline = this.clock.now() + timeoutMs;
    let idle = 0;
    for (;;) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.bridge.state();
      if (this.standingInReach(state, BANDAGE_ABORT_RADIUS)) {
        await this.bridge.stop().catch(() => undefined);
        return "bite";
      }
      const busy = state.currentActions.length > 0 || state.activeMove.status === "moving";
      idle = busy ? 0 : idle + 1;
      if (idle >= 2) return "done";
      if (this.clock.now() >= deadline) return "timeout";
      await this.clock.sleep(this.pollMs, signal);
    }
  }

  private async closeNearestDoor(signal: AbortSignal): Promise<void> {
    const doors = (await this.bridge.doors(10).catch(() => null))?.doors ?? [];
    const open = doors.filter((door) => door.type !== "window" && door.open && !door.barricaded).sort((a, b) => a.distance - b.distance)[0];
    if (!open || signal.aborted) {
      await this.bridge.stop().catch(() => undefined);
      return;
    }
    await this.bridge.doorToggle({ objectKey: open.objectKey, op: "close", preferSide: open.insideSquare ? "inside" : "any" }).catch(() => undefined);
  }

  private async climbEscapeWindow(signal: AbortSignal): Promise<void> {
    const doors = (await this.bridge.doors(10).catch(() => null))?.doors ?? [];
    const window = doors
      .filter((door) => door.type === "window" && door.climbable !== false && !door.barricaded)
      .sort((a, b) => a.distance - b.distance)[0];
    if (!window || signal.aborted) {
      await this.bridge.stop().catch(() => undefined);
      return;
    }
    await this.bridge.climbWindow(window.objectKey).catch(() => undefined);
  }

  // ---- the actions ------------------------------------------------------------------------------------------------

  private async runAction(action: DagAction, signal: AbortSignal, scope: NodeScope): Promise<ActionOutcome> {
    // The cerebellum force-stops whatever timed action the game is running while it holds a move input: a step that works through
    // the game's own queue (a door, a transfer, a menu entry, a craft, a bandage, sleep) gets the hand back first.
    if (!isBodyAction(action)) await this.releaseBody("timed_action_step");
    switch (action.type) {
      case "move_to":
        return this.moveTo(action, signal);
      case "enter_building":
        return this.enterBuilding(action, signal);
      case "go_room":
        return this.goRoom(action, signal);
      case "go_home":
        return this.goHome(signal);
      case "approach":
        return this.approach(action, signal);
      case "head":
        return this.head(action, signal);
      case "combat":
        return this.combat(action, signal);
      case "door":
        return this.door(action, signal);
      case "climb_window":
        return this.climbWindow(action.key, signal, action.into);
      case "loot_nearby": {
        // bridge 0.7.4: never start going through a box with a standing zombie in the same room behind us
        const blocked = await this.deskWorkGuard();
        return blocked ?? this.lootNearby(action, signal);
      }
      case "store_loot":
        return this.storeLoot(action, signal);
      case "bandage":
        return this.bandage(signal);
      case "sleep":
        return this.sleep(action.bedKey, signal);
      case "wait":
        return this.wait(action, signal);
      case "interact": {
        // bridge 0.7.4: a station-keeping menu entry (a cupboard, a book, a washing machine) is refused with a standing zombie
        // in the same room; a dressing, a door and a quick wear / equip are not that (the first two have their own rules, and a
        // wear is over in under two seconds with the step's own zombie branch on it)
        if (!isDressingStep(action) && !/^(toggleDoor|OpenDoor|CloseDoor|ISOpenCloseDoor)|Wear|Equip/i.test(action.fn)) {
          const blocked = await this.deskWorkGuard();
          if (blocked) return blocked;
        }
        return this.interact(action, signal, scope);
      }
      case "craft":
        return this.craft(action, signal);
    }
  }

  /** Closes the windows of these tokens (and only these). Best effort: a window that is already gone is not an error. */
  private async closeTokens(tokens: Set<string>): Promise<void> {
    // a token that was already closed (the plan was replaced, then the step unwinds) is not closed twice
    const mine = [...tokens].filter((token) => this.uiTokens.has(token));
    tokens.clear();
    for (const token of mine) this.uiTokens.delete(token);
    await Promise.all(mine.map((token) => this.bridge.interactCloseUi(token).then((reply) => this.log("plan_ui_closed", { token, closed: reply.closed.map((window) => window.className) }), () => undefined)));
  }

  private async closeAllUi(): Promise<void> {
    await this.closeTokens(new Set(this.uiTokens));
  }

  /**
   * One entry of the game's own right-click menu. The window it opens (a clothing panel, a crafting window, a stove dial) stays
   * up for as long as the step runs, which is the point of watching it; a panel that opened without any action to wait for is
   * kept up for a couple of seconds so it can be read. The window goes when the step ends (see `runNode`), never before.
   */
  private async interact(action: Extract<DagAction, { type: "interact" }>, signal: AbortSignal, scope: NodeScope): Promise<ActionOutcome> {
    try {
      // a basin, a bed, a switch: walk up to it on the same side first (the 60 Hz navigator pushes the door open and stands in front),
      // instead of letting the game's own walk-to reach for it through a door frame. A walk that fails is the answer, no click is sent.
      if (action.target.kind === "world") {
        const near = await this.approachWorldTarget(action.target, action.label || "目标", signal);
        if (near) return near;
      }
      let path = action.path;
      let reply: InteractInvokeReply | null = null;
      const since = await this.actionCursor();
      for (let attempt = 0; attempt < 2 && !reply; attempt++) {
        try {
          reply = await this.bridge.interactInvoke({
            target: action.target,
            path,
            expectFn: action.fn,
            // what an entry that waits for a dialog, a text, a square or the stove dial is handed (bridge 0.6.1)
            ...(action.confirm ? { confirm: true } : {}),
            ...(action.inputText ? { inputText: action.inputText } : {}),
            ...(action.placeAt ? { placeAt: action.placeAt } : {}),
            ...(action.oven ? { oven: action.oven } : {}),
          });
        } catch (error) {
          if (notInGame(error)) throw new AbortedError();
          const code = httpCode(error);
          if (code === "not_available") {
            const reason = typeof (error as BridgeError).detail?.reason === "string" ? ` ：${(error as BridgeError).detail!.reason}` : "";
            return { ok: false, note: `现在做不了「${action.label ?? action.fn}」${reason}`, code };
          }
          if (code !== "option_changed" || attempt > 0) return outcomeOf(error);
          // the menu is not the one that was listed (an item moved, a box came into reach): find the same entry again by what it does
          const found = await this.findOption(action, signal);
          if (!found) return { ok: false, note: `菜单里已经没有「${action.label ?? action.fn}」了`, code: "option_changed" };
          this.log("plan_interact_relocated", { fn: action.fn, from: path, to: found.path });
          path = found.path;
        }
      }
      if (!reply) return { ok: false, note: "游戏没接这一步", code: "interact_failed" };
      if (reply.uiToken) {
        scope.tokens.add(reply.uiToken);
        this.uiTokens.add(reply.uiToken);
      }
      this.log("plan_interact_sent", { fn: reply.fn, class: reply.class, queue: reply.queue.length, windows: reply.openedUi.map((window) => window.className), uiToken: reply.uiToken });
      if (signal.aborted) throw new AbortedError();
      const shownName = action.label || reply.label || "这一项";
      if (!reply.instant) {
        // the answering of the bed's dialog is judged by the character being asleep, not by how the queue ended
        const wait = await this.waitActionOutcome(since, signal, INTERACT_WAIT_MS, INTERACT_MAX_WAIT_MS);
        // a timeout is a slow action, not a wall: the words never say the way was blocked
        if (wait.status === "timeout") return { ok: false, note: `「${shownName}」耗时太久先停手`, code: "interact_stalled", timedOut: true };
        if (wait.status === "cancelled" && !reply.fed?.includes("confirm")) return wait.outcome;
      }
      // the stove dial is built after the walk to the stove and filled in the moment it exists: what it did is read back
      let ovenNote = "";
      if (reply.ovenFeedPending && reply.uiToken) {
        const fed = await this.readOvenFeed(reply.uiToken, signal);
        if (fed?.err === "no_power") return { ok: false, note: `「${shownName}」：没通电，开不了`, code: "no_power" };
        if (fed) ovenNote = fed.pressed === true ? (fed.activatedAfter === true ? "，灶已经开着" : "，灶已经关掉") : "，只看了看面板";
      }
      // the television's device panel is only the dial: the set is switched on at a low volume so there is something to watch
      let tvNote = "";
      if (shortFn(action.fn) === "openTvPanel" && action.target.kind === "world") tvNote = await this.powerTvAt(action.target.x, action.target.y, signal);
      // a display / work panel is read for a moment even when it opened without any action behind it
      if (reply.class === "panel" || reply.openedUi.length > 0) await this.clock.sleep(PANEL_DWELL_MS, signal);
      // answering the bed's dialog only starts the walk and the lie-down: the step is done when the character is asleep
      if (reply.fed?.includes("confirm")) {
        const asleep = await this.waitAsleep(signal, SLEEP_WAIT_MS);
        if (!asleep) return { ok: false, note: `「${shownName}」之后一直没睡着`, code: "sleep_stalled" };
        this.toast("上床睡觉", "act");
        return { ok: true, note: `做了「${shownName}」，睡着了` };
      }
      this.toast(action.label ?? null, "act");
      return { ok: true, note: `做了「${shownName}」${ovenNote}${tvNote}` };
    } finally {
      // cut or replaced while the call was in flight: the windows it opened must not outlive the step
      if (signal.aborted) await this.closeTokens(scope.tokens);
    }
  }

  /**
   * A world target farther than {@link INTERACT_REACH_TILES} (or on another floor) is walked up to by the cerebellum's `approach`
   * and the hand is given back before the menu entry is clicked. Null = the character is there; an outcome = the walk did not work.
   */
  private async approachWorldTarget(target: { kind: "world"; x: number; y: number; z?: number }, name: string, signal: AbortSignal): Promise<ActionOutcome | null> {
    const state = await this.state(signal);
    const otherFloor = target.z !== undefined && Math.round(target.z) !== state.z;
    if (!otherFloor && Math.hypot(state.x - (target.x + 0.5), state.y - (target.y + 0.5)) <= INTERACT_REACH_TILES) return null;
    const result = await this.navigate("approach", { x: target.x, y: target.y, ...(otherFloor ? { z: Math.round(target.z!) } : {}) }, { standoff: 1.0 }, signal, { arrived: "走到了跟前", what: `走到「${name}」跟前` });
    await this.releaseBody("interact_approach");
    if (!result.ok) return { ok: false, note: result.note, code: result.code, event: result.event };
    this.log("plan_interact_approached", { x: target.x, y: target.y, z: target.z ?? null });
    return null;
  }

  /** Switches the television on that stands on this square (through the bridge's own TV action, volume low); the words say what happened. */
  private async powerTvAt(x: number, y: number, signal: AbortSignal): Promise<string> {
    const tvs = (await this.bridge.tvs(6).catch(() => null))?.tvs ?? [];
    if (signal.aborted) throw new AbortedError();
    const tv = tvs.find((entry) => Math.floor(entry.x) === x && Math.floor(entry.y) === y) ?? tvs.sort((a, b) => a.distance - b.distance)[0];
    if (!tv) return "";
    if (!tv.powered) return "，电视没通电";
    if (tv.on) return "，电视已经开着";
    try {
      await this.bridge.tv({ objectKey: tv.objectKey, power: true, volume: TV_VOLUME });
      await this.waitIdle(signal, 8_000);
      return "，电视打开了";
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      return `，电视没打开（${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}）`;
    }
  }

  /** What the stove dial did when it opened (bridge `ui_status`): polled for a few seconds, null when it never reported. */
  private async readOvenFeed(token: string, signal: AbortSignal): Promise<{ pressed?: boolean; activatedAfter?: boolean; err?: string } | null> {
    const deadline = this.clock.now() + OVEN_FEED_WAIT_MS;
    for (;;) {
      const status = await this.bridge.interactUiStatus(token).catch((error: unknown) => {
        if (notInGame(error)) throw new AbortedError();
        return null;
      });
      if (signal.aborted) throw new AbortedError();
      if (status?.found && status.feed) return status.feed as { pressed?: boolean; activatedAfter?: boolean; err?: string };
      if (this.clock.now() >= deadline) return null;
      await this.clock.sleep(this.pollMs, signal);
    }
  }

  /** Polls until the character is asleep (or the time runs out). */
  private async waitAsleep(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    const deadline = this.clock.now() + timeoutMs;
    for (;;) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.bridge.state();
      if (state.isAsleep) return true;
      if (this.clock.now() >= deadline) return false;
      await this.clock.sleep(this.pollMs, signal);
    }
  }

  /** The entry that runs `action.fn` in the menu as it is now: the one with the same label if several, else the first available. */
  private async findOption(action: Extract<DagAction, { type: "interact" }>, signal: AbortSignal): Promise<InteractOption | null> {
    const listed = await this.bridge.interactOptions({ target: action.target, maxDepth: 6, includeUnavailable: true }).catch((error: unknown) => {
      if (notInGame(error)) throw new AbortedError();
      return null;
    });
    if (signal.aborted) throw new AbortedError();
    if (!listed) return null;
    const matches: InteractOption[] = [];
    const walk = (options: InteractOption[]): void => {
      for (const option of options) {
        if (option.fn === action.fn) matches.push(option);
        walk(option.children);
      }
    };
    walk(listed.options);
    return matches.find((option) => action.label !== undefined && option.label === action.label && option.available) ?? matches.find((option) => option.available) ?? null;
  }

  /** One B42 craft recipe, queued the way the handcraft window does, then waited out. */
  private async craft(action: Extract<DagAction, { type: "craft" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const shownName = action.label ?? "这件东西";
    const packBefore = await this.packSignature();
    const since = await this.actionCursor();
    let reply;
    try {
      reply = await this.bridge.craftStart(action.recipe, action.keyItemId);
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      return outcomeOf(error);
    }
    if (!reply.accepted) return { ok: false, note: `游戏没接「制作${shownName}」`, code: "craft_refused" };
    if (signal.aborted) throw new AbortedError();
    const wait = await this.waitActionOutcome(since, signal, CRAFT_WAIT_MS);
    if (wait.status === "cancelled") return wait.outcome;
    if (wait.status === "timeout") return { ok: false, note: `制作${shownName}一直没做完`, code: "craft_stalled" };
    // a craft consumes or yields items: a pack that is exactly as it was (same items, same count) means nothing was made
    const packAfter = await this.packSignature();
    if (packBefore !== null && packAfter !== null && packBefore === packAfter) return { ok: false, event: "blocked", note: `「制作${shownName}」的动作做完了，可背包里什么都没变，没做成`, code: "craft_no_effect" };
    this.toast(action.label ? `制作${action.label}` : null, "act");
    return { ok: true, note: `做完了「制作${shownName}」` };
  }

  /** The pack as a comparable string (every item id, sorted); null when it cannot be read. */
  private async packSignature(): Promise<string | null> {
    const inventory = await this.bridge.inventory().catch(() => null);
    return inventory ? inventory.items.map((entry) => entry.id).sort((a, b) => a - b).join(",") : null;
  }

  private async state(signal: AbortSignal): Promise<PlayerState> {
    const state = await this.bridge.state();
    if (signal.aborted) throw new AbortedError();
    return state;
  }

  /** Whether the pack holds this item right now (read back from the game); null when the pack cannot be read. */
  private async carries(itemId: number): Promise<boolean | null> {
    const inventory = await this.bridge.inventory().catch(() => null);
    return inventory ? inventory.items.some((entry) => entry.id === itemId) : null;
  }

  /** Waits until the game's action queue is empty and no walk is running (two consecutive idle polls). */
  private async waitIdle(signal: AbortSignal, timeoutMs = 15_000): Promise<boolean> {
    const deadline = this.clock.now() + timeoutMs;
    let idle = 0;
    for (;;) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.bridge.state();
      const busy = state.currentActions.length > 0 || state.activeMove.status === "moving";
      idle = busy ? 0 : idle + 1;
      if (idle >= 2) return true;
      if (this.clock.now() >= deadline) return false;
      await this.clock.sleep(this.pollMs, signal);
    }
  }

  /** Where the game's action queue stands before a step queues something (`/state.actionSeq`); undefined on a bridge older than 0.6.2. */
  private async actionCursor(): Promise<number | undefined> {
    return (await this.bridge.state().catch(() => null))?.actionSeq;
  }

  /**
   * Waits until what a step queued has left the game's queue, and reads the ENGINE's verdict on it (`/state.recentActions`,
   * bridge 0.6.2: `perform()` ran, or `stop()` ran, or the action left the queue unfinished) instead of trusting an empty queue:
   * a queue also empties when `isValid()` kicks the action out silently, when a wall or a reach is in the way, when the character
   * is hit. Any action since `sinceSeq` that ended `cancelled` / `invalid` (the step's own abort never gets here) is an honest
   * `blocked / action_cancelled`. Without a cursor (an older bridge) this is `waitIdle` and the caller's own read-back decides.
   */
  private async waitActionOutcome(sinceSeq: number | undefined, signal: AbortSignal, timeoutMs = 15_000, maxMs = timeoutMs): Promise<ActionWait> {
    // `maxMs` > `timeoutMs`: past the base wait an action that is still running normally (not cancelled, not frozen) is given up to `maxMs`
    const start = this.clock.now();
    const deadline = start + timeoutMs;
    const hardDeadline = start + Math.max(timeoutMs, maxMs);
    let idle = 0;
    let progressKey = "";
    let progressAt = start;
    let progressMoved = false;
    for (;;) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.bridge.state();
      if (signal.aborted) throw new AbortedError();
      const lost = lostSince(state, sinceSeq);
      if (lost.length > 0) {
        this.log("plan_action_cancelled", { actions: lost.map((end) => `${end.type}:${end.outcome}`) });
        return { status: "cancelled", outcome: cancelledOutcome(lost) };
      }
      const busy = state.currentActions.length > 0 || state.activeMove.status === "moving";
      idle = busy ? 0 : idle + 1;
      if (idle >= 2) return { status: "idle" };
      const now = this.clock.now();
      if (hardDeadline > deadline) {
        const key = state.currentActions.map((current) => `${current.type}:${typeof current.progress === "number" ? Math.round(current.progress * 100) : "-"}`).join("|");
        if (key !== progressKey) {
          if (progressKey !== "") progressMoved = true;
          progressKey = key;
          progressAt = now;
        }
      }
      if (now >= deadline) {
        // still running at the base wait: a long action runs on, unless it had been advancing and stopped, or the hard limit is here
        const extendable = hardDeadline > deadline && now < hardDeadline;
        const running = extendable && state.currentActions.length > 0 && !(progressMoved && now - progressAt >= ACTION_FROZEN_MS);
        // the queue just emptied (the second look that confirms it is still to come): the action is ending, not stuck
        const ending = extendable && idle > 0;
        if (!running && !ending) return { status: "timeout" };
      }
      await this.clock.sleep(this.pollMs, signal);
    }
  }

  // ---- orders to the 60 Hz cerebellum -----------------------------------------------------------------------------
  //
  // Everything that walks or fights is one order to the bridge's cerebellum (`body.ts` holds the lease): the semantic navigation
  // verbs (edge-semantic A*: locked doors are walls, low fences are not hopped, doors are pushed open) and the four combat
  // stances. Nothing in this file moves the character step by step, polls its position or retries a blind walk any more.

  /** One order, run until it ends. A bridge that refuses it (a faulted component, no player yet) is an outcome, not a crash. */
  private async drive(intent: CtlIntentRequest, signal: AbortSignal, options: RunOptions = {}): Promise<BodyEnd> {
    try {
      return await this.body.run(intent, signal, options);
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
      const code = httpCode(error);
      if (code) return { kind: "lost", reason: code, state: null };
      throw error;
    }
  }

  /** The hand goes back to the game when a step will not use it any more; cheap when it is not ours. */
  private async releaseBody(reason: string): Promise<void> {
    await this.body.release(reason);
  }

  /** A navigation order, to its end, in the outcome a plan step understands. */
  private async navigate(stance: NavVerb, anchor: Record<string, unknown>, params: Record<string, unknown>, signal: AbortSignal, words: { arrived: string; what: string }): Promise<ActionOutcome & { end: BodyEnd }> {
    const end = await this.drive({ kind: "navigate", stance, anchor, params }, signal, { deadlineMs: NAV_DEADLINE_MS });
    return { ...this.navOutcome(end, words), end };
  }

  private navOutcome(end: BodyEnd, words: { arrived: string; what: string }): ActionOutcome {
    switch (end.kind) {
      case "arrived": {
        const tail = end.reason === "blocked_short" ? "（前面被挡住，只走到了半路）" : "";
        return { ok: true, note: `${words.arrived}${tail}` };
      }
      case "failed": {
        // the walk was stopped by the cerebellum's own guard (bridge 0.7.0): they are the plan's own events, not a broken route
        if (end.reason === "bleed_new") return { ok: false, event: "bleeding", code: "nav_bleed_new", note: `${words.what}走到半路身上新添了伤、开始流血，已经停下（没有顶着流血接着走）：先脱身再止血` };
        // bridge 0.7.3: the same body losing health with no new wound is NOT a bite; reported as its own reason so the
        // thinking layer looks at glass, a soiled dressing, illness or an overload instead of hunting for a wound
        if (end.reason === "health_drop") {
          this.log("plan_nav_health_drop", { what: words.what });
          return { ok: false, event: "blocked", code: "nav_health_drop", note: `${words.what}走到半路血量一直在下降（不是新流血、也没有被咬）：先停下看看是不是扎了碎玻璃、绷带脏了失效、生病或超重，别当成伤口处理` };
        }
        if (end.reason === "blocked_by_zombies") {
          const near = end.state.pocket?.live ?? end.state.pocket?.standing ?? 2;
          return { ok: false, event: near >= 2 ? "zombie_2plus" : "zombie_1", code: "nav_blocked_by_zombies", note: `${words.what}走到半路前面（或身边）有 ${near >= 2 ? "两只以上" : "一只"}僵尸逼近，已经停下（没往里闯）：换个方向，或先拉开、关门` };
        }
        const text = NAV_FAIL_WORDS[end.reason] ?? "走路没成";
        return { ok: false, event: "blocked", code: NAV_BLOCKED_CODES.has(end.reason) ? end.reason : `nav_${end.reason}`, note: `${words.what}没走成：${text}` };
      }
      case "fuse":
        return this.fuseOutcome(end);
      case "lost":
        return { ok: false, event: "blocked", code: end.reason, note: `${words.what}被中断：${LOST_WORDS[end.reason] ?? "身体的控制权没了"}` };
      case "not_adopted":
        return { ok: false, event: "blocked", code: "not_adopted", note: `${words.what}没开始：身体没接这一单（游戏暂停了，或还没进局）` };
      case "timeout":
        return { ok: false, event: "blocked", code: "nav_timeout", note: `${words.what}走了很久还没走到` };
      case "calm":
      case "peeled":
        return { ok: true, note: words.arrived };
    }
  }

  /** The cerebellum's fuse as the plan's own event: the thinking layer is woken at once with the tactic still to pick. */
  private fuseOutcome(end: Extract<BodyEnd, { kind: "fuse" }>): ActionOutcome {
    switch (end.fuse) {
      case "stamina":
        return { ok: false, event: "low_endurance", code: "fuse_stamina", note: "耐力见底了，身体已经开始脱战，快换战术（拉开、进屋关门或歇口气）" };
      case "bleeding":
        return { ok: false, event: "bleeding", code: "fuse_bleeding", note: "又添了新伤口在流血，身体已经开始脱战，先脱身再包扎" };
      case "crowd":
        return { ok: false, event: "zombie_2plus", code: "fuse_crowd", note: `围上来的僵尸太多（${end.reason.replace(/^too_many:?/, "") || "多"} 只贴脸），身体已经开始脱战，别硬接` };
      case "blocked":
        return { ok: false, event: "blocked", code: "fuse_blocked", note: "被围在原地退不开了，身体在拼着推开，快换办法" };
      case "stalled":
        return { ok: false, event: "blocked", code: "fuse_no_progress", note: "打了十几秒，一只也没倒、也没扣掉多少血（僵尸血厚扣不动，或被反复打晕在原地），身体已经停手脱战，别在原地空耗耐力：换武器、换位置，或拉开走人" };
      case "trapped":
        return { ok: false, event: "blocked", code: "fuse_trapped", note: "在屋里被僵尸堵住、3 秒没挪动几步，身体已经改成近身推开清缺口，别再让它绕圈；换办法（打倒挡路的、翻窗、关门挡）" };
    }
  }

  /** Where a thing the plan names stands, from the bridge's own lists. */
  private async resolveApproach(target: ApproachTarget, state: PlayerState): Promise<{ x: number; y: number; z?: number } | { blocked: ActionOutcome }> {
    const gone = (what: string, code = "object_not_found"): { blocked: ActionOutcome } => ({ blocked: { ok: false, event: "blocked", code, note: `现场找不到${what}` } });
    const withX = target.x !== undefined && target.y !== undefined;
    // a target of another floor of the same building is fine: the cerebellum's navigator takes the stairs (bridge 0.7.0 3D A*)
    const floor = target.z !== undefined && Math.round(target.z) !== state.z ? { z: Math.round(target.z) } : {};
    if (target.kind === "point" || (withX && !target.key)) return { x: target.x!, y: target.y!, ...floor };
    const key = target.key!;
    switch (target.kind) {
      case "container": {
        const found = (await this.bridge.containers(24, { includeFloor: true, includeVehicles: true }).catch(() => null))?.containers.find((container) => container.containerKey === key);
        return found ? { x: found.x, y: found.y, ...(found.z !== state.z ? { z: found.z } : {}) } : gone(`${key} 这个容器`, "container_not_found");
      }
      case "door": {
        const found = (await this.bridge.doors(24).catch(() => null))?.doors.find((door) => door.objectKey === key);
        return found ? { x: found.x, y: found.y } : gone(`${key} 这扇门窗`);
      }
      case "bed": {
        const found = (await this.bridge.beds(24, null).catch(() => null))?.beds.find((bed) => bed.objectKey === key);
        return found ? { x: found.x, y: found.y } : gone(`${key} 这张床`, "no_bed");
      }
      case "fixture": {
        const fixtures = (await this.bridge.nearbyFixtures(12).catch(() => null))?.fixtures ?? [];
        const found = fixtures.find((fixture) => fixture.kind === key || fixture.name === key) ?? fixtures.find((fixture) => `${fixture.x},${fixture.y}` === key.replace(/\s+/g, ""));
        return found ? { x: found.x, y: found.y } : gone(`“${key}”这个设施`);
      }
    }
  }

  private async approach(action: Extract<DagAction, { type: "approach" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    const spot = await this.resolveApproach(action.target, state);
    if ("blocked" in spot) return spot.blocked;
    const result = await this.navigate("approach", { x: spot.x, y: spot.y, ...(spot.z !== undefined ? { z: spot.z } : {}) }, { standoff: 1.0 }, signal, { arrived: "走到了跟前", what: "走过去" });
    return { ok: result.ok, note: result.note, code: result.code, event: result.event };
  }

  private async enterBuilding(action: Extract<DagAction, { type: "enter_building" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    if (!state.isOutside && state.buildingDefId === action.buildingDefId) {
      this.deps.ledger?.visit(action.buildingDefId);
      return { ok: true, note: "人已经在那栋屋里了" };
    }
    const result = await this.navigate("enter_building", { buildingDefId: action.buildingDefId }, { allowWindow: action.allowWindow === true, timeoutMs: 60_000 }, signal, { arrived: "走进了屋里", what: "进屋" });
    if (result.end.kind === "arrived") this.deps.ledger?.visit(action.buildingDefId, { x: state.x, y: state.y });
    else if (result.end.kind === "failed" && result.end.reason === "no_entrance") {
      this.deps.ledger?.markLocked(action.buildingDefId);
      return { ...result, note: `${NAV_FAIL_WORDS.no_entrance}；在地图账本里记成“全锁”，别再来第二次` };
    }
    return { ok: result.ok, note: result.note, code: result.code, event: result.event };
  }

  private async goRoom(action: Extract<DagAction, { type: "go_room" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    if (!action.buildingDefId && (state.isOutside || !state.buildingDefId)) {
      return { ok: false, event: "blocked", code: "no_room", note: "人在室外，go_room 要写 buildingDefId（或先 enter_building 进屋）" };
    }
    const anchor: Record<string, unknown> = { roomName: action.room, ...(action.buildingDefId ? { buildingDefId: action.buildingDefId } : {}) };
    const result = await this.navigate("go_room", anchor, { timeoutMs: 60_000 }, signal, { arrived: `走到了 ${action.room}`, what: `去 ${action.room}` });
    return { ok: result.ok, note: result.note, code: result.code, event: result.event };
  }

  /** Home by the cerebellum: into the safehouse building (a locked-out door gets one try through a window), then to the spot the owner marked. */
  private async goHome(signal: AbortSignal): Promise<ActionOutcome> {
    const home = this.deps.safehouse?.() ?? null;
    if (!home) return { ok: false, event: "blocked", code: "no_safehouse", note: "还没登记安全屋" };
    let state = await this.state(signal);
    const inBuilding = (): boolean => !state.isOutside && (home.buildingDefId ? state.buildingDefId === home.buildingDefId : inSafehouse(state, home));
    if (home.buildingDefId && !inBuilding()) {
      let entered = await this.navigate("enter_building", { buildingDefId: home.buildingDefId }, { timeoutMs: 60_000 }, signal, { arrived: "进了安全屋", what: "回安全屋" });
      if (entered.end.kind === "failed" && entered.end.reason === "no_entrance") {
        entered = await this.navigate("enter_building", { buildingDefId: home.buildingDefId }, { allowWindow: true, timeoutMs: 60_000 }, signal, { arrived: "翻窗进了安全屋", what: "回安全屋" });
      }
      if (!entered.ok) return { ok: false, note: entered.note, code: entered.code, event: entered.event };
      state = await this.state(signal);
    }
    if (Math.hypot(home.x - state.x, home.y - state.y) > HOME_SPOT_RADIUS) {
      const walked = await this.navigate("goto", { x: Math.floor(home.x), y: Math.floor(home.y), ...(Number.isFinite(home.z) && home.z !== state.z ? { z: home.z } : {}) }, { arrivalRadius: 1.5, timeoutMs: 45_000 }, signal, { arrived: "回到安全屋了", what: "回安全屋" });
      return { ok: walked.ok, note: walked.note, code: walked.code, event: walked.event };
    }
    return { ok: true, note: "回到安全屋了" };
  }

  private async head(action: Extract<DagAction, { type: "head" }>, signal: AbortSignal): Promise<ActionOutcome> {
    // a run the thinking layer wrote is an escape: the cerebellum's own walk guards (a standing zombie within 2.2 tiles, fresh bleeding) are exactly
    // what it runs from, and ended gen 14's rescue the instant it was adopted (`nav_interrupted_threat ... nearest 0.69`)
    const params: Record<string, unknown> = { run: action.run === true, timeoutMs: 45_000, ...(action.run === true ? { threatGuard: false, bleedGuard: false } : {}) };
    const result = await this.navigate("head", { dir: action.direction, dist: action.distance ?? 6 }, params, signal, { arrived: `向${DIRECTION_WORDS[action.direction]}走了一段`, what: `向${DIRECTION_WORDS[action.direction]}走` });
    return { ok: result.ok, note: result.note, code: result.code, event: result.event };
  }

  private async moveTo(action: Extract<DagAction, { type: "move_to" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    const sneakBefore = state.sneaking;
    if (action.sneak === true && state.sneaking !== true) await this.bridge.sneak(true).catch(() => undefined);
    try {
      const params: Record<string, unknown> = { run: action.run === true, timeoutMs: 60_000, ...(action.arrivalRadius !== undefined ? { arrivalRadius: action.arrivalRadius } : {}) };
      const anchor = { x: Math.floor(action.x), y: Math.floor(action.y), ...(action.z !== undefined && Math.round(action.z) !== state.z ? { z: Math.round(action.z) } : {}) };
      const result = await this.navigate("goto", anchor, params, signal, { arrived: `走到了 ${action.x},${action.y}`, what: "走过去" });
      return { ok: result.ok, note: result.note, code: result.code, event: result.event };
    } finally {
      if (action.sneak === true && sneakBefore === false) await this.bridge.sneak(false).catch(() => undefined);
    }
  }

  /**
   * The best carried melee weapon goes into the hands first — when none is usable, or when what is carried is more than twice as good
   * as a worn one (a rake worn to a stick) — but only while nothing is within arm's reach (equipping takes a second).
   */
  private async ensureWeapon(signal: AbortSignal): Promise<void> {
    let state = await this.state(signal);
    const closest = Math.min(Number.POSITIVE_INFINITY, ...state.nearestZombies.filter((zombie) => zombie.floor === state.z && !isWalledOff(zombie)).map((zombie) => zombie.distance));
    if (closest < SAFE_EQUIP_DISTANCE) return;
    const inventory = await this.bridge.inventory().catch(() => null);
    const best = inventory ? bestMeleeWeapon(inventory.items) : null;
    if (!best) return;
    const held = usableWeapon(state) ? meleeScore(state.equippedWeapon!) : 0;
    const wanted = (): boolean => !usableWeapon(state) || (best.item.id !== state.equippedWeapon?.id && best.score > held * WEAPON_SWAP_RATIO);
    for (let attempt = 0; attempt < 2 && wanted(); attempt++) {
      try {
        await this.releaseBody("equip_weapon");
        await this.bridge.equipWeapon(best.item.id);
        await this.waitIdle(signal, 15_000);
        state = await this.state(signal);
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        this.log("plan_equip_failed", { item: best.item.id, code: httpCode(error) });
        return;
      }
    }
    this.log(usableWeapon(state) ? "plan_equip_verified" : "plan_equip_unverified", { item: best.item.id, name: state.equippedWeapon?.name ?? null });
    if (state.equippedWeapon?.id === best.item.id) this.toast(equipToast("换", best.item.name), "act");
  }

  /** The cerebellum order of one combat step: the stance's anchor and parameters come from the bridge's own reports of the ground. */
  private async combatOrder(action: Extract<DagAction, { type: "combat" }>): Promise<{ intent: CtlIntentRequest } | { blocked: ActionOutcome }> {
    const params: Record<string, unknown> = {
      ...(action.maxZombies !== undefined ? { maxEngaged: action.maxZombies } : {}),
      ...(action.staminaFloor !== undefined ? { staminaFloor: action.staminaFloor } : {}),
    };
    switch (action.stance) {
      case "clear_pocket":
        return { intent: { kind: "combat", stance: "clear_pocket", params } };
      case "lure_to_fence": {
        const fence = chooseFence(await this.bridge.fences(20).catch(() => null), action.fence);
        if (!fence) return { blocked: { ok: false, event: "blocked", code: "no_fence", note: "周围没有能借的矮护栏或可翻窗，改 clear_pocket 或 peel_retreat" } };
        return { intent: { kind: "combat", stance: "lure_to_fence", anchor: { x: fence.x, y: fence.y, side: fence.side, stand: fence.suggestedStand }, params } };
      }
      case "hold_doorway": {
        const doors = (await this.bridge.doors(15).catch(() => null))?.doors ?? [];
        const door = action.doorKey ? doors.find((entry) => entry.objectKey === action.doorKey) : doors.filter((entry) => entry.type !== "window" && entry.insideSquare).sort((a, b) => a.distance - b.distance)[0];
        if (!door) return { blocked: { ok: false, event: "blocked", code: "no_door", note: action.doorKey ? `现场没有 ${action.doorKey} 这扇门` : "附近没有能守的门口" } };
        const square = door.insideSquare ?? { x: door.x, y: door.y };
        return { intent: { kind: "combat", stance: "hold_doorway", anchor: { x: square.x, y: square.y }, params } };
      }
      case "peel_retreat":
        return { intent: { kind: "combat", stance: "peel_retreat", params: { ...params, ...(action.direction ? { dir: action.direction } : {}), ...(action.distance !== undefined ? { distance: action.distance } : {}) } } };
    }
  }

  /**
   * A fight (or a retreat) handed to the cerebellum: it raises the weapon on the nearest standing zombie, steps and swings in the
   * gaps, presses down the fallen and backs off along a scored arc. The step ends when nothing is left standing or fallen
   * around for a moment, when a retreat is clear, or when a fuse blows — and the plan's own branch answers the fuse.
   */
  private async combat(action: Extract<DagAction, { type: "combat" }>, signal: AbortSignal): Promise<ActionOutcome> {
    return this.combatRun(action, signal);
  }

  private async combatRun(action: Extract<DagAction, { type: "combat" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const order = await this.combatOrder(action);
    if ("blocked" in order) return order.blocked;
    if (action.stance !== "peel_retreat") await this.ensureWeapon(signal);
    const killsBefore = (await this.state(signal)).zombieKills ?? 0;
    let end: BodyEnd;
    let kills = 0;
    try {
      end = await this.drive(order.intent, signal, action.stance === "peel_retreat" ? { deadlineMs: COMBAT_DEADLINE_MS } : { calmMs: this.body.timing.calmMs, emptyMs: this.body.timing.emptyMs, idleMs: this.body.timing.idleMs, deadlineMs: COMBAT_DEADLINE_MS });
    } finally {
      // a fight that is cut short (a new plan, a stop) still counts what it killed
      kills = await this.tallyKills(killsBefore);
    }
    const doneKills = kills > 0 ? `打倒 ${kills} 只，` : "";
    switch (end.kind) {
      case "calm":
        await this.releaseBody("fight_done");
        // the bridge leaves zombies behind a wall or a shut door out of the pocket: a fight order with only those left is finished,
        // not a standoff to wait out (soak-v2: 45 s holding a weapon at a wall)
        if (!end.sawZombies && end.walled > 0) return { ok: true, code: "no_reachable_threat", note: `${doneKills}没有能打到的僵尸（${end.walled} 只隔着墙或关着的门，够不着，也过不来）` };
        if (!end.sawZombies) return { ok: false, event: "blocked", code: "no_target", note: "附近没有能打的僵尸" };
        if (end.idle) return { ok: true, code: "no_reachable_threat", note: `${doneKills}剩下的僵尸站着不动、没追过来，先不理它们` };
        return { ok: true, note: `${doneKills}周围清干净了${end.walled > 0 ? `（另有 ${end.walled} 只隔着墙或门，够不着）` : ""}` };
      case "peeled":
        return { ok: true, note: "已经脱离，周围没有追上来的了" };
      case "timeout":
        await this.releaseBody("fight_deadline");
        return { ok: kills > 0, event: kills > 0 ? undefined : "blocked", code: kills > 0 ? undefined : "no_kill", note: kills > 0 ? `${doneKills}打了很久，还没清完` : "打了很久一只也没倒" };
      case "fuse": {
        const outcome = this.fuseOutcome(end);
        return { ...outcome, note: `${doneKills}${outcome.note}` };
      }
      case "lost":
        return { ok: false, event: "blocked", code: end.reason, note: `${doneKills}战斗被中断：${LOST_WORDS[end.reason] ?? "身体的控制权没了"}` };
      case "not_adopted":
        return { ok: false, event: "blocked", code: "not_adopted", note: "身体没接这一单（游戏暂停了，或还没进局）" };
      default:
        return { ok: false, event: "blocked", code: "combat_failed", note: "战斗没有打起来" };
    }
  }

  private async door(action: Extract<DagAction, { type: "door" }>, signal: AbortSignal): Promise<ActionOutcome> {
    let op: "open" | "close" | "lock" | "unlock" | "curtain_toggle" =
      action.op === "curtain_close" || action.op === "curtain_open" ? "curtain_toggle" : action.op;
    if (op === "curtain_toggle") {
      const doors = (await this.bridge.doors(12).catch(() => null))?.doors ?? [];
      const entry = doors.find((door) => door.objectKey === action.key);
      if (!entry) return { ok: false, note: `现场没有 ${action.key} 这扇门窗`, code: "object_not_found" };
      if (!entry.hasCurtain) return { ok: false, note: `${action.key} 没有窗帘`, code: "no_curtain" };
      const wantsClosed = action.op === "curtain_close";
      if (entry.curtainOpen !== wantsClosed) return { ok: true, note: wantsClosed ? "窗帘本来就拉着" : "窗帘本来就开着" };
    }
    const since = await this.actionCursor();
    await this.bridge.doorToggle({ objectKey: action.key, op, preferSide: action.preferSide ?? (op === "lock" ? "inside" : "any") });
    const wait = await this.waitActionOutcome(since, signal);
    if (wait.status === "cancelled") return wait.outcome;
    if (wait.status === "timeout") return { ok: false, note: "门窗动作一直没做完" };
    // The engine says the queued actions ran; the door is still read back and has to be in the state that was asked for (the game
    // drops a lock from the street, a door stuck shut, … with a clean `perform` too).
    let entry: DoorEntry | undefined;
    for (let look = 0; look < 3; look++) {
      entry = (await this.bridge.doors(12).catch(() => null))?.doors.find((candidate) => candidate.objectKey === action.key);
      if (entry && doorReached(action.op, entry)) {
        this.toast(doorToast(action.op), "act");
        return { ok: true, note: `${action.key} 的${action.op}做完了` };
      }
      if (look < 2) await this.clock.sleep(this.pollMs, signal);
    }
    return { ok: false, event: "blocked", code: "door_no_effect", note: entry ? DOOR_NO_EFFECT[action.op] : `${action.key} 这扇门窗现场里读不到了，不知道动作成没成` };
  }

  private async climbWindow(key: string, signal: AbortSignal, into?: "inside" | "outside"): Promise<ActionOutcome> {
    const before = await this.state(signal);
    // the plan was written for where the character stood when the model looked; it may have walked in (or out) since: already on
    // the wanted side means there is nothing to climb, and climbing would only carry it back (found live 2026-11-30 18:49)
    if (into !== undefined && before.isOutside === (into === "outside")) return { ok: true, note: into === "inside" ? "已经在屋内了" : "已经在屋外了" };
    // Which side of the window the character stands on: the walk up to the window changes the coordinates too, so a changed
    // position alone is not a climb. Only the other side of the window (or the other side of the wall, or another floor) is.
    const opening = (await this.bridge.doors(20).catch(() => null))?.doors.find((candidate) => candidate.objectKey === key);
    // bridge 0.7.4: a smashed window whose glass is still in the frame is no way through — climbing it cuts the body open.
    // The game's own RemoveGlass interaction clears it; until then the step is refused instead of climbed.
    if (opening?.smashed === true && opening.glassRemoved !== true) {
      return { ok: false, event: "blocked", code: "window_glass_in_frame", note: "这扇窗玻璃砸碎了但还留在框上，翻过去会被割伤：先把碎玻璃清掉（RemoveGlass）再翻窗" };
    }
    const sideOf = (state: Pick<PlayerState, "x" | "y">): number | null => (opening ? ((opening.north ? state.y - opening.y : state.x - opening.x) >= 0 ? 1 : -1) : null);
    const sideBefore = sideOf(before);
    const crossed = (after: PlayerState): boolean => after.z !== before.z || after.isOutside !== before.isOutside || (sideBefore !== null && sideOf(after) !== sideBefore);
    const since = await this.actionCursor();
    await this.bridge.climbWindow(key);
    const deadline = this.clock.now() + 15_000;
    let idlePolls = 0;
    while (this.clock.now() < deadline) {
      if (signal.aborted) throw new AbortedError();
      await this.clock.sleep(this.pollMs, signal);
      const after = await this.bridge.state();
      // the position is the proof of a climb (the climb itself is an animation that may never show in the queue) and wins over everything
      if (crossed(after)) {
        this.toast("翻过窗户", "act");
        return { ok: true, note: `翻过了 ${key}` };
      }
      // the engine ended the walk, the opening or the climb unfinished: the window was not crossed and will not be
      const lost = lostSince(after, since);
      if (lost.length > 0) {
        this.log("plan_action_cancelled", { actions: lost.map((end) => `${end.type}:${end.outcome}`) });
        return cancelledOutcome(lost);
      }
      idlePolls = after.currentActions.length === 0 && after.activeMove.status !== "moving" ? idlePolls + 1 : 0;
      // the actions are over and the character is still on the same side: a closed, stuck or blocked window, not a climb
      if (idlePolls >= 2 && this.clock.now() > deadline - 12_000) return { ok: false, event: "blocked", code: "climb_no_effect", note: "没翻过去（窗户可能关着、上锁或被挡住了）" };
    }
    return { ok: false, event: "blocked", note: `翻 ${key} 之后位置没变`, code: "climb_stalled" };
  }

  /**
   * A box farther than {@link CONTAINER_GRAB_TILES} (or on another floor) is walked up to by the cerebellum's `approach` and the
   * hand is given back before the transfer starts. Null = the character is there; an outcome = the walk did not work.
   */
  private async walkUpToContainer(target: WorldContainer, signal: AbortSignal): Promise<ActionOutcome | null> {
    const state = await this.state(signal);
    const otherFloor = Math.round(state.z) !== target.z;
    if (!otherFloor && target.distance <= CONTAINER_GRAB_TILES) return null;
    const result = await this.navigate("approach", { x: target.x, y: target.y, ...(otherFloor ? { z: target.z } : {}) }, { standoff: 1.0 }, signal, { arrived: "走到了跟前", what: "走到箱子跟前" });
    await this.releaseBody("container_approach");
    if (!result.ok) return { ok: false, note: result.note, code: result.code, event: result.event };
    this.log("plan_container_approached", { key: target.containerKey, x: target.x, y: target.y, z: target.z });
    return null;
  }

  private async lootNearby(action: Extract<DagAction, { type: "loot_nearby" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const containers = (await this.bridge.containers(CONTAINER_REACH_RADIUS, { includeFloor: true, includeVehicles: true, includeCorpses: true })).containers;
    const target = action.containerKey
      ? containers.find((container) => container.containerKey === action.containerKey)
      : containers.filter((container) => container.items.length > 0).sort((a, b) => a.distance - b.distance)[0];
    if (!target) return { ok: false, note: action.containerKey ? `附近 ${CONTAINER_REACH_RADIUS} 格内找不到 ${action.containerKey} 这个箱子（可能已被搬走、关在别的屋里或被别人拿空）` : "附近没有能翻的箱子", code: "container_not_found" };
    const walked = await this.walkUpToContainer(target, signal);
    if (walked) return walked;
    const loadRatio = (state: PlayerState): number => (state.maxWeight > 0 ? state.inventoryWeight / state.maxWeight : 0);
    const before = await this.state(signal);
    if (loadRatio(before) >= LOOT_WEIGHT_STOP) {
      return { ok: false, note: `负重已经 ${Math.round(loadRatio(before) * 100)}%，不再往身上拿，先回基地把东西放进箱子`, code: "overweight" };
    }
    const wanted = action.take ?? target.items.filter((item) => !item.food?.rotten).map((item) => item.id);
    const limit = action.maxItems ?? 3;
    let taken = 0;
    let cancelled = 0;
    const notes: string[] = [];
    // what really went into the pack, by name: the three or four small lines the stream shows at the bottom-left
    const gained: GameItem[] = [];
    for (const itemId of wanted.slice(0, limit)) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.state(signal);
      const weight = target.items.find((item) => item.id === itemId)?.weight ?? 0;
      if (loadRatio(state) >= LOOT_WEIGHT_STOP) {
        notes.push(`负重到 ${Math.round(loadRatio(state) * 100)}% 了，停手`);
        break;
      }
      if (state.maxWeight > 0 && state.inventoryWeight + weight > state.maxWeight) {
        notes.push(`${itemId} 太重（${weight} 公斤），再拿会超过负重上限`);
        continue;
      }
      try {
        const since = await this.actionCursor();
        await this.bridge.transferItem({ itemId, from: target.containerKey, to: CARRIED });
        const wait = await this.waitActionOutcome(since, signal, 8_000);
        // the engine's own verdict first (a wall or a reach in the way cancels the transfer silently), the pack read back second
        if (wait.status === "cancelled") {
          cancelled += 1;
          notes.push(`${itemId} 没进到背包（游戏把这次拿取取消了：隔着墙、够不着或被打断）`);
        } else if (wait.status === "timeout") notes.push(`${itemId} 拿取超时`);
        else if ((await this.carries(itemId)) === true) {
          taken += 1;
          const item = target.items.find((candidate) => candidate.id === itemId);
          if (item) gained.push(item);
        } else notes.push(`${itemId} 没进到背包（隔着墙或够不着，游戏把这次拿取取消了）`);
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        notes.push(`${itemId}: ${code ?? (error as Error).message}`);
        if (code === "no_room") break;
      }
    }
    const note = taken > 0 ? `从 ${target.containerKey} 拿了 ${taken} 件${notes.length ? `（${notes.join("；")}）` : ""}` : `一件也没拿到：${notes.join("；") || "箱子是空的"}`;
    // the map ledger learns what this box still holds: a house whose boxes are all empty is 已搜空 and is not walked into again
    if (before.buildingDefId && !before.isOutside) this.deps.ledger?.recordLoot(before.buildingDefId, { containerKey: target.containerKey, taken, left: Math.max(0, target.items.filter((item) => !item.food?.rotten).length - taken) });
    for (const line of gainToasts(gained)) this.toast(line, "gain");
    const overweight = taken === 0 && notes.some((entry) => entry.includes("负重") || entry.includes("太重"));
    return { ok: taken > 0, note, code: taken > 0 ? undefined : overweight ? "overweight" : cancelled > 0 ? "action_cancelled" : "nothing_taken" };
  }

  private async storeLoot(action: Extract<DagAction, { type: "store_loot" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const containers = (await this.bridge.containers(CONTAINER_REACH_RADIUS)).containers.filter((container) => !/^(vehicle|veh):/.test(container.containerKey));
    const target: WorldContainer | undefined = action.containerKey
      ? containers.find((container) => container.containerKey === action.containerKey)
      : containers.sort((a, b) => a.distance - b.distance)[0];
    if (!target) return { ok: false, note: action.containerKey ? `附近 ${CONTAINER_REACH_RADIUS} 格内找不到 ${action.containerKey} 这个箱子` : "近处没有可用的收纳箱", code: "container_not_found" };
    const walked = await this.walkUpToContainer(target, signal);
    if (walked) return walked;
    const inventory = await this.bridge.inventory();
    const movable = inventory.items.filter((item) => !item.equipped && !item.favorite).slice(0, 20);
    if (movable.length === 0) return { ok: true, note: "身上没有要放下的东西" };
    let stored = 0;
    let missed = 0;
    let cancelled = 0;
    for (const item of movable) {
      if (signal.aborted) throw new AbortedError();
      try {
        const since = await this.actionCursor();
        await this.bridge.transferItem({ itemId: item.id, from: CARRIED, to: target.containerKey });
        const wait = await this.waitActionOutcome(since, signal, 8_000);
        if (wait.status === "cancelled") cancelled += 1;
        // counted only when the engine finished the transfer AND the item has really left the pack
        if (wait.status === "idle" && (await this.carries(item.id)) === false) stored += 1;
        else if (++missed >= 3 && stored === 0) break;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        if (code === "no_room" || code === "not_allowed") break;
        this.log("plan_store_failed", { item: item.id, code });
      }
    }
    this.toast(storeToast(stored), "act");
    return { ok: stored > 0, note: stored > 0 ? `把 ${stored} 件东西放进了 ${target.containerKey}` : cancelled > 0 ? `游戏把放进 ${target.containerKey} 的动作取消了（够不着、隔着墙或被打断）` : `一件也没放进去（${target.containerKey} 满了或打不开）`, code: stored > 0 ? undefined : cancelled > 0 ? "action_cancelled" : "nothing_stored" };
  }

  private async bandage(signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    // first aid only (eating, drinking and the rest are the game's own menu entries now): nothing to dress is not an error
    // the thinking layer's own treatment is the FULL one (bridge 0.7.3): the unbandaged wounds, the glass still in a part, a
    // dressing gone dirty or dead, and a bandage left over a part that has healed. Nothing to do is still not an error.
    const before = medicalWork(state);
    const bandage = before.wounds > 0 || before.glass.length > 0 || before.dirty.length > 0 || before.healed.length > 0;
    const notes: string[] = [];
    let done = 0;
    // The treatment counts only when the engine finished it AND the body really changed (a shard gone, a dirty dressing
    // swapped, a healed part's bandage off, a wound dressed): an emptied action queue is also what a cancelled action looks like.
    let cancelled = false;
    const dress = async (): Promise<void> => {
      const since = await this.actionCursor();
      await this.bridge.bandage({ emergency: false });
      // the full treatment is several actions per part (unbind, get the glass out, dress again): one part can take 18 s and two
      // feet 36 s, so the base wait is 20 s and a queue that is still moving may run to 45 s (live 12/02 17:21: a shard pull was
      // reported as 「包扎超时」 after 15 s while the game was still working through it)
      const wait = await this.waitActionOutcome(since, signal, 20_000, 45_000);
      if (wait.status === "cancelled") {
        cancelled = true;
        notes.push("包扎被游戏取消了（被打断，或没包成）");
      } else if (wait.status === "timeout") notes.push("包扎超时");
      else {
        const after = await this.bridge.state().catch(() => null);
        const eased = after === null ? null : describeMedical(before, medicalWork(after));
        if (eased !== null) {
          done += 1;
          notes.push(eased);
          this.toast(medicalToast(eased), "act");
        } else notes.push("包扎的动作做完了，可伤情没有好转（玻璃还在、脏绷带没换，或伤口没包上）");
      }
    };
    if (bandage) {
      try {
        await dress();
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (httpCode(error) === "missing_supplies") {
          // no dressing on the character: get one. A carried spare cotton garment or sheet is torn into rags; failing that a
          // dressing or a garment lying within two tiles (a wardrobe, a corpse at the feet) is taken and torn; failing that
          // the character takes off the least important thing it wears and tears that (soak r3: two characters bled to death
          // wearing cotton shirts with a corpse in clothes at their feet)
          for (let attempt = 0; attempt < DRESSING_ATTEMPTS; attempt++) {
            const ripped = await this.dressingSupply(signal);
            if (!ripped.ok) {
              notes.push(`包扎：${codeWordOf(ripped)}`);
              break;
            }
            notes.push(ripped.note);
            try {
              await dress();
              break;
            } catch (again) {
              if (notInGame(again)) throw new AbortedError();
              // every rag came out dirty (a bloody garment): a dirty rag is no dressing, so the next garment is torn
              if (httpCode(again) === "missing_supplies" && attempt + 1 < DRESSING_ATTEMPTS) {
                notes.push("撕出来的布条全是脏的，换一件再撕");
                continue;
              }
              notes.push(`包扎：${httpCode(again) ? codeWord(httpCode(again)!) : (again as Error).message}`);
              break;
            }
          }
        } else notes.push(`包扎：${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}`);
      }
    }
    if (!bandage) {
      const dressedDeep = state.injuries.some((injury) => injury.bandaged === true && (injury.deepWounded === true || (injury.deepWoundTime ?? 0) > 0) && injury.stitched !== true);
      return { ok: true, note: dressedDeep ? "伤口已包着干净绷带，无需重复包扎（未缝合深伤请少走动静养或找缝合针缝合）" : "身上没有要包的伤" };
    }
    return { ok: done > 0, note: done > 0 ? notes.join("；") : `什么也没做成：${notes.join("；")}`, code: done > 0 ? undefined : cancelled ? "action_cancelled" : "needs_failed" };
  }

  /**
   * Where a dressing comes from when the character has none and is bleeding, in the order that costs the least time:
   * a spare garment or sheet in the bags (torn at once); a dressing or a garment within two tiles (a wardrobe, a corpse
   * at the feet) taken and torn; at last the least important thing the character wears, taken off and torn.
   */
  private async dressingSupply(signal: AbortSignal): Promise<ActionOutcome> {
    const carried = await this.ripClothing(undefined, signal, { allowEquipped: false });
    if (carried.ok || carried.code !== "no_rippable_cloth") return carried;
    const nearby = await this.nearbyDressing(signal);
    if (nearby?.ok) return nearby;
    const worn = await this.ripClothing(undefined, signal, { allowEquipped: true });
    if (worn.ok) return worn;
    return nearby && nearby.code !== "nothing_nearby" ? nearby : worn;
  }

  /** A clean dressing or a garment that is not too dirty to tear into clean rags, within two tiles: take it into the bags and use it. */
  private async nearbyDressing(signal: AbortSignal): Promise<ActionOutcome | null> {
    const found = await this.bridge.containers(NEARBY_SUPPLY_RADIUS, { includeCorpses: true, includeFloor: true }).catch((error: unknown) => {
      if (notInGame(error)) throw new AbortedError();
      return null;
    });
    if (!found) return null;
    const filth = (item: GameItem): number => (item.clothing?.dirtiness ?? 0) + (item.clothing?.bloodLevel ?? 0);
    const picks: Array<{ from: string; item: GameItem; dressing: boolean; cost: number }> = [];
    for (const container of found.containers) {
      if (/^(vehicle|veh):/.test(container.containerKey) || container.distance > NEARBY_SUPPLY_RADIUS + 0.5) continue;
      for (const item of container.items ?? []) {
        if (item.favorite) continue;
        if (isUsableBandage(item)) picks.push({ from: container.containerKey, item, dressing: true, cost: container.distance });
        // a corpse's clothes are all "worn" (rippableWorn): taking them out of the body's container is an ordinary transfer
        else if ((item.rippable ?? item.rippableWorn) !== undefined && filth(item) < 70) picks.push({ from: container.containerKey, item, dressing: false, cost: 10 + container.distance + filth(item) / 10 - (item.rippable === "RipSheets" ? 5 : 0) });
      }
    }
    picks.sort((a, b) => a.cost - b.cost);
    const pick = picks[0];
    if (!pick) return { ok: false, note: "两格内没有现成的敷料或能撕的布", code: "nothing_nearby" };
    try {
      await this.bridge.transferItem({ itemId: pick.item.id, from: pick.from, to: CARRIED });
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      return { ok: false, note: `拿不到 ${pick.item.name}：${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}`, code: httpCode(error) ?? "transfer_failed" };
    }
    if (!(await this.waitIdle(signal, 15_000))) return { ok: false, note: `拿 ${pick.item.name} 一直没拿到手`, code: "transfer_stalled" };
    this.log("plan_dressing_taken", { item: pick.item.id, name: pick.item.name, from: pick.from, dressing: pick.dressing });
    if (pick.dressing) return { ok: true, note: `从脚边拿了 ${pick.item.name}` };
    const ripped = await this.ripClothing(pick.item.id, signal, { allowEquipped: false });
    return ripped.ok ? { ok: true, note: `从脚边拿了 ${pick.item.name}，${ripped.note}` } : ripped;
  }

  /**
   * Tears one cotton garment or sheet into `Base.RippedSheets` through the game's own craft recipe. Without an item id the
   * bridge picks the one least worth keeping (a sheet, then a spare for an already-filled slot). The recipe wants the garment
   * off the body, so one that is worn (an explicit id, or the best candidate when nothing carried is loose) is taken off first
   * with the game's own take-off action and then torn.
   */
  private async ripClothing(itemId: number | undefined, signal: AbortSignal, options: { allowEquipped?: boolean } = {}): Promise<ActionOutcome> {
    const allowEquipped = options.allowEquipped ?? true;
    const ask = async (id: number | undefined): Promise<RipClothingReply> => this.bridge.ripClothing({ ...(id !== undefined ? { itemId: id } : {}), ...(allowEquipped ? { allowEquipped: true } : {}) });
    let reply: RipClothingReply;
    let tookOff: string | null = null;
    try {
      reply = await ask(itemId);
      if (reply.step === "unequip") {
        if (reply.accepted === false) return { ok: false, note: `脱不下 ${reply.itemName}`, code: "unequip_refused" };
        tookOff = reply.itemName;
        this.log("plan_rip_unequip", { item: reply.itemId, name: reply.itemName });
        if (!(await this.waitIdle(signal, 15_000))) return { ok: false, note: `脱 ${reply.itemName} 一直没脱完`, code: "unequip_stalled" };
        reply = await ask(reply.itemId);
      }
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      const code = httpCode(error);
      if (code) return { ok: false, note: `撕不了：${codeWord(code)}`, code };
      throw error;
    }
    if (reply.accepted === false) return { ok: false, note: "游戏没接撕布条的动作", code: "rip_refused" };
    const idle = await this.waitIdle(signal, 30_000);
    if (!idle) return { ok: false, note: "撕布条一直没做完" };
    const inventory = await this.bridge.inventory().catch(() => null);
    const rags = inventory ? inventory.items.filter((entry) => entry.medical?.canBandage === true && !/Dirty/i.test(entry.fullType)).length : null;
    this.toast("撕出碎布条", "act");
    return { ok: true, note: `${tookOff ? `脱下 ${tookOff} 后` : ""}把 ${reply.itemName} 撕成了碎布条${rags !== null ? `（身上现有 ${rags} 条能当绷带的布）` : ""}` };
  }
  private async sleep(bedKey: string | undefined, signal: AbortSignal): Promise<ActionOutcome> {
    let state = await this.state(signal);
    if (state.isAsleep) return { ok: true, note: "本来就睡着" };
    const beds = (await this.bridge.beds(16, state.buildingDefId ?? null).catch(() => null))?.beds ?? [];
    const bed = bedKey ? beds.find((entry) => entry.objectKey === bedKey) : beds.filter((entry) => entry.inside).sort((a, b) => a.distance - b.distance)[0] ?? beds.sort((a, b) => a.distance - b.distance)[0];
    if (!bed) return { ok: false, note: bedKey ? `现场没有 ${bedKey} 这张床` : "附近没有床", code: "no_bed" };
    this.toast("上床睡觉", "act");
    await this.bridge.sleep(bed.objectKey);
    const deadline = this.clock.now() + 30_000;
    while (this.clock.now() < deadline) {
      if (signal.aborted) throw new AbortedError();
      await this.clock.sleep(this.pollMs, signal);
      state = await this.bridge.state();
      if (state.isAsleep) return { ok: true, note: `在 ${bed.objectKey} 睡着了` };
    }
    return { ok: false, note: "躺下之后一直没睡着", code: "sleep_stalled" };
  }

  private async wait(action: Extract<DagAction, { type: "wait" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const seconds = action.seconds ?? 3;
    if (action.sit) await this.bridge.sitRest(true).catch(() => undefined);
    try {
      await this.clock.sleep(Math.round(seconds * 1000), signal);
    } finally {
      if (action.sit) await this.bridge.sitRest(false).catch(() => undefined);
    }
    return { ok: true, note: `等了 ${seconds} 秒` };
  }

  /**
   * An event the step itself is dealing with is not news: a fight step is *supposed* to have a zombie on it, a bandage
   * step to be run by a bleeding character, and a run / door / window step is the answer to the zombies themselves.
   */
  private isAddressedBy(action: DagAction, event: DagEvent, target?: string): boolean {
    // A step that IS the answer to a zombie (run, shut the door, climb out) is not cut by that zombie. Found live
    // 2026-11-29 (soak-052-final): a `flee` step was ended 1-8 ms after it started by the very `spotted` / `zombie_2plus` it
    // was written for, and a door step in a "get inside and shut it" plan was cut the same way, so those plans ran nothing
    // while the thinking layer needed 4-9 s per round and the character died in the gap.
    // Only when the plan left the event on the default hand-over; a branch that jumps to a later step is the author's call.
    if ((action.type === "door" || action.type === "climb_window" || action.type === "go_home" || (action.type === "head" && action.run === true) || (action.type === "combat" && action.stance === "peel_retreat")) && (target === undefined || isAskTarget(target))) {
      return event === "zombie_1" || event === "zombie_2plus" || event === "spotted" || event === "zombie_unaware" || event === "bleeding";
    }
    // A fight step is *supposed* to have zombies on it (or walking at it), and the cerebellum copes with a pocket of up to
    // `maxEngaged` itself: those are not news, they are the job. A crowd that is too big, an empty stamina bar or fresh bleeding
    // reach the plan as the cerebellum's own fuse (the step ends with that event), so the plan's branch still decides.
    if (action.type === "combat" && action.stance !== "peel_retreat") return event === "zombie_1" || event === "zombie_2plus" || event === "spotted" || event === "zombie_unaware";
    // A dressing (the `bandage` step, or the plan's own interactive apply-bandage / tear-garment) is not cut by a zombie that has only
    // been noticed: `spotted` / `zombie_unaware` fire for anything inside 9 tiles (found live 2026-12-01 14:16:44: a formal bandage with the
    // nearest zombie 8.4 tiles off was cut 1.2 s in by a far `spotted` and the character bled out). A zombie on the character
    // (`zombie_1` / `zombie_2plus`) still cuts it, and so does any standing one that has come inside `BANDAGE_ABORT_RADIUS`.
    // Only when the plan left the event on the default hand-over; a branch that jumps to a later step is the author's call.
    if (action.type === "bandage" || isDressingStep(action)) {
      if (event === "bleeding" && action.type === "bandage") return true;
      if ((event === "spotted" || event === "zombie_unaware") && (target === undefined || isAskTarget(target))) return !(this.lastState && this.standingInReach(this.lastState, BANDAGE_ABORT_RADIUS));
    }
    return false;
  }

  /** The step currently walking, for the feed and tests. */
  get currentNodeIdValue(): string | null {
    return this.currentNodeId;
  }

  private onNote(text: string): void {
    this.log("plan_note", { text });
    this.deps.onNote?.(text);
  }

  /** One small action, as the bottom-left of the stream shows it; a missing listener is silence, never a thrown step. */
  private toast(text: string | null | undefined, kind: ToastKind = "act"): void {
    if (!text) return;
    try {
      this.deps.onToast?.(text, kind);
    } catch (error) {
      this.log("toast_failed", { error: (error as Error).message });
    }
  }
}

/** Exported for the tests and for `broadcast`: every event a plan can name, in one place. */
export { DAG_EVENTS };
