/**
 * The thin executor: it walks one compiled plan and does exactly what the steps say, no more.
 *
 * There is no reflex living here that could pre-empt the plan. While a step runs, the executor watches five live
 * conditions every `pollMs` (bleeding, one zombie on the character, two or more, a zombie that has spotted it, an
 * unaware one nearby, endurance gone). When one of them happens the step's own branch decides: a later step is jumped
 * to at once (the running action is stopped first), or the thinking layer is woken and — in the same instant — the body
 * does the while-thinking action written into the branch (`kite_away`, `shove_or_fight`, `close_nearest_door`, …). A new
 * plan aborts whatever the body is doing and takes over without a gap; a plan that has to think simply stops there.
 */

import { BridgeError } from "./bridge-client";
import type { ActiveMove, BridgeApi, DoorEntry, EquippedWeapon, GameItem, InteractInvokeReply, InteractOption, PlayerState, RipClothingReply, WorldContainer, ZombieSighting } from "./bridge-types";
import { AbortedError, silentLog, systemClock, type Clock, type LogFn } from "./infra";
import {
  askTargetAction,
  implicitWhileFor,
  DAG_EVENTS,
  DMN_LABELS,
  EVENT_LABELS,
  firstLabel,
  isAskTarget,
  planView,
  resolveDmn,
  WHILE_THINKING_LABELS,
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
import { bestMeleeWeapon, STOMP_RANGE, swingRange, usableWeapon } from "./skills/combat";
import { shortFn } from "./interact-view";
import { containerFreeWeight, isFluidContainer, isFloorContainer, isUsableBandage, isVehicleContainer } from "./items";
import { bleedingParts, isWalledOff, untreatedWounds, zombiesWithin } from "./world";

export const DEFAULT_PLAN_POLL_MS = 250;
/** Close enough to touch: a swing lands, a shove lands, a bite lands. */
export const TOUCH_RADIUS = 2;
/** Close enough to notice and be noticed. */
export const SIGHT_RADIUS = 9;
export const LOW_ENDURANCE = 0.3;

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

export interface PlanTail {
  plan: CompiledPlan;
  nodeId: string;
  nodeLabel: string;
  note: string;
}

export interface DagExecutorDeps {
  bridge: BridgeApi;
  /** Woken with everything it needs to re-plan: the step it stopped at, the event, and what the body is doing. */
  onAskL2: (wake: PlanWake) => void;
  /**
   * The plan has reached its last step: the thinking layer is asked for the next plan now, while that step is still
   * being done, and a plan that arrives in time is queued behind it (`queueAfter`) instead of cutting the step short.
   */
  onTail?: (tail: PlanTail) => void;
  clock?: Clock;
  log?: LogFn;
  pollMs?: number;
  onKill?: (kind: "solo" | "crowded") => void;
  onNote?: (text: string) => void;
  /** Whether the character stands in its registered safehouse (the tidy-home DMN only puts loot away there). */
  inSafehouse?: (state: PlayerState) => boolean;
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
}

const CARRIED = "inventory";
/** A dressing or a garment this close is taken when the character bleeds with nothing to dress with (the loot panel's own reach is about two tiles). */
const NEARBY_SUPPLY_RADIUS = 2;
/** How many garments are torn for one bandage step when the rags keep coming out dirty. */
const DRESSING_ATTEMPTS = 3;
/**
 * A second zombie this close while the first is still on its feet is a crowd: the plan's `zombie_2plus` branch decides.
 * 2.2 was too late (soak r2, generations 1 and 2 both died to two zombies that were already on the character with 6–8
 * wounds open: the second one stopped inside two tiles and grabbed before the retreat started); the retreat now starts
 * while the second one is still about four tiles out.
 */
export const PAIR_RADIUS = 3.9;
/** A kite that answers two zombies is a short sprint first: how long the thinking layer's wake may be held back for that head start. */
const PAIR_HEAD_START_MS = 1_500;
/** DMN: how far a loot-more round puts the carried load before it stops taking things. */
const DMN_LOOT_WEIGHT_STOP = 0.7;
/** DMN tidy-home: loot is only put away from this load up, and only these categories of it. */
const DMN_STORE_FROM_RATIO = 0.55;
/** DMN: nearest zombie farther than this is not worth drifting away from. */
const DMN_DRIFT_ZOMBIE_RANGE = 14;
const DMN_DOOR_RADIUS = 6;
const DMN_CONTAINER_RADIUS = 5;
const DMN_SIT_CHUNK_MS = 1_000;
/** A DMN round that found nothing to do stands still this long before looking again. */
const DMN_IDLE_MS = 1_200;
/** What ends the default-mode action: a zombie on the character, or a wound that was not bleeding when the model was told. */
const DMN_EMERGENCIES: ReadonlySet<DagEvent> = new Set<DagEvent>(["zombie_1", "zombie_2plus", "bleeding"]);
const APPLIANCE_TYPES = /fridge|freezer|stove|oven|microwave|washer|dryer|counter|sink/i;
/** Looting stops at this share of the carry limit: past it the character crawls, cannot climb and stops walking straight (12/8 kg live). */
export const LOOT_WEIGHT_STOP = 0.85;
/** Back-to-back kites while the thinking layer is still answering and something is still after the character. */
const KITE_ROUNDS = 4;
/** How long a tail wake stands in for the end-of-plan wake before the end of the plan asks again. */
const TAIL_WAKE_GRACE_MS = 45_000;
/** The zombie conditions: a plan's jump on one of them marks those zombies handled. */
const ZOMBIE_LIVE_EVENTS: ReadonlySet<DagEvent> = new Set<DagEvent>(["zombie_1", "zombie_2plus", "spotted", "zombie_unaware"]);
/** First steps that are themselves the answer to a zombie on the character / bleeding: a zombie already touching is not news to them. */
const FIRST_STEPS_THAT_ANSWER: ReadonlySet<string> = new Set(["fight_nearest", "flee", "bandage", "door", "climb_window"]);
/** After a zombie event sent the plan to a later step, another zombie event may not do it again inside this time. */
const LIVE_JUMP_DWELL_MS = 1_500;
/** Steps that can run for minutes and are cut at any moment: `hold_and_finish` does not apply to them once a zombie is on the character. */
const OPEN_ENDED_STEPS: ReadonlySet<string> = new Set(["wait", "sleep"]);
/** A swing at a zombie closer than this is a shove first: no room for a weapon arc, and a shove is what interrupts a lunge. */
const SHOVE_FIRST_RANGE = 0.8;
/** Equipping takes about a second: only done while the nearest zombie is farther than this. */
const SAFE_EQUIP_DISTANCE = 2.5;
/** A zombie that is closing in on its own is waited for at the spot, not walked into: how far out, and for how long. */
const HOLD_RANGE = 1.6;
const HOLD_MAX_MS = 1_800;
const FIGHT_POLL_MS = 80;
/** Swings one fight step may make (a plan can ask for fewer); the model rarely asked for more than 6 and was cut mid-kill. */
export const DEFAULT_MAX_SWINGS = 16;
/** Extra blows allowed past the budget to finish a zombie that is already on the ground. */
const FINISH_GRACE_SWINGS = 6;
const FIGHT_DEADLINE_MS = 40_000;
/** A weapon whose best blow is under this does not knock a zombie down (butter knife, pocket knife, kitchen knife). */
export const WEAK_WEAPON_DAMAGE = 0.8;
/** A weapon whose blow worn down to less than this (of the damage it has when new) is a stick, not a weapon. */
export const WEAK_EFFECTIVE_DAMAGE = 0.6;
/** Shoves in a row that did not drop the zombie before a weak small blade is swung at it. */
const SHOVES_BEFORE_WEAPON = 4;
/** How far a shove reaches: bare hands (1.1) less the body offset the swing range already takes off. */
const SHOVE_REACH = 0.9;
/** Shoves in a row that did not drop the zombie before a weak weapon that is not worth stabbing with is given up on. */
export const WEAK_SHOVE_LIMIT = 8;
/** A weak one-handed blade is stabbed with once the shoves failed, but only while wear has left it at least this much of its blow. */
export const STAB_MIN_EFFECTIVE_DAMAGE = 0.3;
/** What a weapon's blow is worth right now: its best damage, less what wear has taken (the same weighting `bestMeleeWeapon` scores with). */
export function effectiveDamage(weapon: { maxDamage?: number; minDamage?: number; condition?: number; conditionMax?: number }): number {
  const damage = Math.max(weapon.maxDamage ?? 0, weapon.minDamage ?? 0);
  const max = weapon.conditionMax ?? 0;
  const durability = max > 0 ? Math.max(0, Math.min(1, (weapon.condition ?? 0) / max)) : 1;
  return damage * (0.3 + 0.7 * durability);
}
/** Bare hands, a nearly broken weapon, a blade too short to knock a zombie back, or a worn farm tool whose blow wear has all but taken. */
export function isWeakWeapon(state: Pick<PlayerState, "equippedWeapon">): boolean {
  const weapon = state.equippedWeapon;
  if (!weapon || weapon.ranged || (weapon.condition ?? 0) <= 1) return true;
  if ((weapon.maxDamage ?? 0) < WEAK_WEAPON_DAMAGE) return true;
  return effectiveDamage(weapon) < WEAK_EFFECTIVE_DAMAGE;
}
/** A weapon that is weak by `isWeakWeapon` and still worth swinging once the shoves failed: a small one-handed blade. Never a two-handed tool (a rake, a hoe): its blows do not even push back. */
export function worthStabbing(state: Pick<PlayerState, "equippedWeapon">): boolean {
  const weapon = state.equippedWeapon;
  if (!weapon || weapon.ranged || (weapon.condition ?? 0) <= 1 || weapon.twoHanded === true) return false;
  return effectiveDamage(weapon) >= STAB_MIN_EFFECTIVE_DAMAGE;
}
/** Walks in toward a zombie that is out of reach (or a prone one too far to stomp) before a fight step gives up; a landed blow resets it. */
const MAX_APPROACHES = 6;
/** A bandage while thinking is only done with nothing standing within this reach of the character (a bite lands inside it). */
export const BANDAGE_SAFE_RADIUS = 2.5;
/** How long a window a step opened stays up after the step's own work is done, so a viewer can read it. */
export const PANEL_DWELL_MS = 2_000;
/** What one step may wait for a queued menu action or a craft to run out. */
const INTERACT_WAIT_MS = 30_000;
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
  weak_weapon: "手上的家伙太弱，连推好几下都没把僵尸放倒：换武器、拉开或关门",
  target_out_of_reach: "差一点距离，打不到",
  too_far_to_stomp: "离得太远，踩不到",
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
};
const codeWord = (code: string): string => CODE_WORDS[code] ?? code;
const codeWordOf = (outcome: ActionOutcome): string => (outcome.code ? codeWord(outcome.code) : outcome.note);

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

/** What the bridge's move status means, in plain Chinese. */
const MOVE_WORDS: Record<string, string> = {
  arrived: "走到了",
  failed: "没走到目标",
  aborted_stuck: "走路卡住了",
  aborted_zombie: "旁边有僵尸太近，走路中止了",
  moving: "还在走",
  idle: "没在走",
};

/**
 * A walk's end in words the thinking layer can act on. The bridge's own reason stays in the text, followed by what is
 * known about why: a pack over the body's limit, a target tile that is furniture, a path that just ends short.
 */
export function describeMove(move: ActiveMove): string {
  // The bridge's own `status` / `reason` are English engine words: they go to the log, never into text the model echoes to the
  // screen (the route box once showed "failed（pathfinding ended 2.8 tiles short of the target）" to the viewers).
  const base = MOVE_WORDS[move.status] ?? "走路没成";
  const diagnosis = move.diagnosis;
  const hints: string[] = [];
  if (diagnosis?.overweight) hints.push(`负重已超上限（${Math.round((diagnosis.weightRatio ?? 1) * 100)}%），人几乎走不动，先把东西放进箱子`);
  if (move.status === "aborted_stuck" && !diagnosis?.overweight) hints.push("原地没挪动，前面多半是关着的门、家具拐角或围栏；换个落脚点，或先开门/翻窗");
  if (move.status === "failed" && (move.distanceRemaining ?? 0) >= 1.5) {
    hints.push(`前面被墙、锁门或围栏挡住了，离目标还差 ${Math.round((move.distanceRemaining ?? 0) * 10) / 10} 米；换个目标点，别再走同一条线`);
  }
  if ((move.status === "failed" || move.status === "aborted_stuck") && diagnosis?.targetTileFree === false) hints.push("目标那一格本身是家具或障碍，改走到它旁边的空地");
  if (move.status === "failed" && diagnosis?.targetTileLoaded === false) hints.push("目标那格还没加载，太远了");
  return hints.length > 0 ? `${base}；${hints.join("；")}` : base;
}

/** Things worth carrying out of a box the default-mode action opens: food and drink, dressings, weapons, clothes, bags. */
const worthTaking = (item: GameItem): boolean =>
  !item.food?.rotten && (item.food !== undefined || item.medical !== undefined || item.weapon !== undefined || item.clothing?.bodyLocation !== undefined || item.bag !== undefined || isFluidContainer(item));

/** Loot that can go back into a box without the character missing it: no food, drink, dressings, weapons, clothes, bags or lights. */
export const isSurplusLoot = (item: GameItem): boolean =>
  !item.equipped && !item.favorite && item.weight >= 0.3 && item.food === undefined && item.fluid === undefined && item.medical === undefined && item.weapon === undefined && item.clothing === undefined && item.bag === undefined && item.drainable === undefined && item.book === undefined;

/**
 * What the character is missing and has in the pack: a garment for a body slot nothing is worn on, a bag when it has none
 * (or a clearly bigger one than the one on its back). Items already tried are not tried again.
 */
export function pickWearable(state: Pick<PlayerState, "backBag">, items: GameItem[], tried: ReadonlySet<number>): GameItem | null {
  const worn = items.filter((item) => item.equipped);
  const slots = new Set(worn.map((item) => item.clothing?.bodyLocation).filter((slot): slot is string => typeof slot === "string"));
  const wornBag = worn.find((item) => item.bag?.canBeEquipped);
  const carried = items.filter((item) => !item.equipped && !tried.has(item.id));
  const garment = carried.find((item) => item.clothing?.bodyLocation && !slots.has(item.clothing.bodyLocation) && item.bag === undefined);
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
  /** Persistent live conditions already handed to the thinking layer, with the signature they had then. */
  private readonly knownLive = new Map<DagEvent, string>();
  /**
   * Zombies a zombie event already sent this plan to a later step for. A zombie that is chasing the character is still
   * "spotted" the instant the next step starts: without this, `spotted → n3` fired again 1 ms into n3 and the plan
   * skipped itself down to its last step (found live 2026-11-29, soak-052-final). The event fires again only when a
   * zombie that was not in the handled set shows up, or when none of them is left.
   */
  private readonly liveHandled = new Map<DagEvent, Set<number>>();
  /**
   * A freshly loaded plan has not looked around yet. The zombies already after the character and the wounds already bleeding
   * when it starts are what the thinking layer was woken for and wrote this plan about: the first look takes them over as
   * known, so they do not cut the plan 3–18 ms after it began (found live 2026-11-30, 18:32–18:33: 「罚站 10 s → 动 10 ms 就被
   * 同一只僵尸自断 → 再罚站 10 s」). Only a zombie that joins later, one that closes in to arm's reach, or a new wound is news.
   */
  private inheritLive = false;
  private lastLiveJumpAt = Number.NEGATIVE_INFINITY;
  /** The next plan, written while the last step of this one was still running: it starts when that step is done. */
  private queuedPlan: CompiledPlan | null = null;
  /** When the tail wake went out for the current plan (null: not yet / not for this plan). */
  private tailAskedAt: number | null = null;
  /** The plan the tail wake was sent for and whose last step is running right now. */
  private tailPlan: CompiledPlan | null = null;
  /** The default-mode action running right now (between a plan that ended well and the next one). */
  private dmnAction: DmnAction | null = null;
  /** Containers a DMN loot-more round already went through: not opened again this life. */
  private readonly dmnLooted = new Set<string>();
  /** Doors a DMN tidy round already tried to shut (a door that does not shut is not retried every round). */
  private readonly dmnDoorsTried = new Set<string>();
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
    this.nodeAbort?.abort();
    this.whileAbort?.abort();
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
    this.resetPlanScope();
    // a new picture does not wipe what the thinking layer was just told: the first look after it starts is the baseline
    this.inheritLive = true;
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
    this.knownLive.clear();
    this.resetPlanScope();
    this.restartAfterLoop = false;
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
        this.announceTail(plan, node);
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
        if (this.queuedPlan && this.tailPlan === plan) {
          const next = this.queuedPlan;
          this.queuedPlan = null;
          if (outcome.event === "ok" && plan.nodes[plan.nodes.length - 1] === node) {
            // the next plan was written while this last step ran: it starts now, with no wait for the thinking layer
            this.log("plan_queue_started", { from: plan.title, to: next.title });
            this.load(next);
            continue;
          }
          // the last step ended on something other than ok: the thinking layer has to see that before anything else runs
          this.log("plan_queue_dropped", { title: next.title, event: outcome.event });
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
          if (outcome.event === "ok" && plan.nodes[plan.nodes.length - 1] === node && askTargetAction(target) === "stand_still") {
            // The plan ended well and nothing is queued: the thinking layer is asked (unless the tail wake already did) and
            // the body keeps busy with the plan's default-mode action instead of standing for the 6–10 s the model needs.
            await this.suspendDmn(node, plan);
            continue;
          }
          await this.suspend(node, outcome.event, outcome.whileOverride ?? askTargetAction(target) ?? implicitWhileFor(outcome.event, plan.defaultWhileThinking), outcome.source, outcome.note);
          continue;
        }
        this.jumpTo(plan, target);
      }
    } catch (error) {
      if (error instanceof AbortedError) return;
      this.log("plan_loop_failed", { error: (error as Error).message });
    }
  }

  private resetPlanScope(): void {
    this.liveHandled.clear();
    this.inheritLive = false;
    this.lastLiveJumpAt = Number.NEGATIVE_INFINITY;
    this.queuedPlan = null;
    this.tailAskedAt = null;
    this.tailPlan = null;
  }

  /**
   * The last step of a plan has just started: ask for the next plan now (once per plan), so the thinking layer works
   * while the body does that step instead of after it. Plans that only wait have nothing to follow up.
   */
  private announceTail(plan: CompiledPlan, node: DagNode): void {
    if (!this.deps.onTail || this.tailPlan === plan) return;
    if (plan.nodes[plan.nodes.length - 1] !== node) return;
    if (plan.nodes.every((candidate) => candidate.action.type === "wait")) return;
    this.tailPlan = plan;
    this.tailAskedAt = this.clock.now();
    const note = `「${plan.title}」只剩最后一步「${node.label}」正在做`;
    this.log("plan_tail_wake", { node: node.id, title: plan.title });
    this.deps.onTail({ plan, nodeId: node.id, nodeLabel: node.label, note });
  }

  /**
   * A plan that arrives while the last step of the current one is still running waits for that step instead of cutting
   * it off. Returns false when there is no such step (the caller loads the plan the normal way). A last step that is only
   * a wait (or a sit) is the exception: it is cut at once (soak r2 sat 286 s on a queued plan), see `runNode`.
   */
  queueAfter(plan: CompiledPlan): boolean {
    if (!this.planValue || this.tailPlan !== this.planValue || this.thinking || this.loopPromise === null) return false;
    this.queuedPlan = plan;
    this.log("plan_queued", { title: plan.title, nodes: plan.nodes.length, behind: this.planValue.title });
    return true;
  }

  private finishPlan(plan: CompiledPlan, options: { quiet?: boolean } = {}): void {
    if (!options.quiet) this.onNote(`「${plan.title}」走完了`);
    this.log("plan_finished", { title: plan.title, quiet: options.quiet ?? false });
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
   * Tell the thinking layer. A tail wake that went out for this very plan stands in for the end-of-plan one (a second wake
   * would run the model again on a finished step); if no plan has come after the grace period, ask again.
   */
  private sendWake(wake: PlanWake, plan: CompiledPlan, node: DagNode, generation: number): void {
    const tailAsked = wake.event === "ok" && this.tailPlan === plan && this.tailAskedAt !== null && this.clock.now() - this.tailAskedAt < TAIL_WAKE_GRACE_MS;
    if (!tailAsked) {
      this.deps.onAskL2(wake);
      return;
    }
    this.log("plan_wake_l2_skipped", { node: node.id, reason: "tail wake already out" });
    void this.clock
      .sleep(TAIL_WAKE_GRACE_MS)
      .then(() => {
        // still waiting for a plan (the DMN counts: `thinking` is true all the while)
        if (this.generation !== generation || !this.thinking) return;
        this.log("plan_wake_l2_retry", { node: node.id });
        this.deps.onAskL2(wake);
      })
      .catch(() => undefined);
  }

  /** Wake the thinking layer, do the while-thinking action at once, then wait for the next plan. */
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
    // a step that has ended on two zombies (or finished while they closed in) has nothing left to "finish": holding for it is
    // standing still between them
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
      this.sendWake(wake, plan, node, generation);
    };
    if (!pairSprint) wakeNow();
    if (whileThinking !== "hold_and_finish") {
      const abort = new AbortController();
      this.whileAbort = abort;
      try {
        const first = this.runWhileThinking(whileThinking, abort.signal);
        if (pairSprint) {
          const settled = first.then(
            () => undefined,
            () => undefined,
          );
          await Promise.race([settled, this.clock.sleep(PAIR_HEAD_START_MS, abort.signal).catch(() => undefined)]);
          wakeNow();
        }
        await first;
        // A kite is one walk of 4-8 tiles, then the body used to stand until the thinking layer answered (4-9 s a round
        // in soak-052-final) with the zombies still on its heels. Keep backing off while something is still after it.
        for (let round = 1; round < KITE_ROUNDS && (whileThinking === "kite_away" || whileThinking === "kite_sprint"); round++) {
          if (abort.signal.aborted || generation !== this.generation || !(await this.stillHunted())) break;
          await this.runWhileThinking(whileThinking, abort.signal);
        }
      } catch {
        // the while action failing changes nothing: the thinking layer is already on its way
      } finally {
        this.whileAbort = null;
      }
    }
    wakeNow();
    if (this.whileThinking === whileThinking) this.whileThinking = null;
    await this.waitForPlan(generation);
  }

  // ---- the default-mode action (DMN) ------------------------------------------------------------------------------

  /**
   * The plan ended well and nothing is queued: ask the thinking layer for the next plan (unless the tail wake already
   * did) and keep the body busy with the plan's default-mode action for the 6–10 s the model needs. A new plan ends it
   * on the spot (`load` aborts it), never after it; a zombie on the character or fresh bleeding ends it too, and the
   * plan's while-thinking action takes over with the latest picture reported again.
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
    const action = resolveDmn(plan.dmn ?? null, state?.isOutside ?? false);
    const step = plan.nodes.indexOf(node) + 1;
    this.thinking = true;
    this.whileThinking = null;
    this.dmnAction = action;
    this.triggerNote = `「${node.label}」做完了，${DMN_LABELS[action]} · 正在规划下一步`;
    this.lastWakeAt = this.clock.now();
    // what the thinking layer is about to be told is not news for the emergency watch below
    this.liveHandled.clear();
    const bleeding = state ? bleedingParts(state).map((injury) => injury.part).sort().join("|") : "";
    if (bleeding) this.knownLive.set("bleeding", bleeding);
    this.log("plan_wake_l2", { node: node.id, event: "ok", whileThinking: "stand_still", source: "result", dmn: action });
    this.log("plan_dmn_start", { action, title: plan.title, outside: state?.isOutside ?? null });
    this.sendWake({ plan, nodeId: node.id, nodeLabel: node.label, event: "ok", whileThinking: "stand_still", source: "result", note: `第 ${step} 步「${node.label}」做完了，等你安排下一步`, dmn: action }, plan, node, generation);

    const abort = new AbortController();
    this.whileAbort = abort;
    const startedAt = this.clock.now();
    const body = this.runDmn(action, abort.signal);
    let emergency: { event: DagEvent; signature: string | null; zombieIds?: number[] } | null = null;
    try {
      while (!abort.signal.aborted && generation === this.generation) {
        const live = await this.detectLiveEvent(generation, abort.signal);
        if (live && DMN_EMERGENCIES.has(live.event)) {
          emergency = live;
          break;
        }
        await this.clock.sleep(this.pollMs, abort.signal).catch(() => undefined);
      }
    } catch (error) {
      // a new plan (or a stop) aborted the watch: nothing left to do here. Anything else (the game ended) ends the loop.
      if (!(error instanceof AbortedError) || generation === this.generation) {
        abort.abort();
        throw error;
      }
    } finally {
      if (this.whileAbort === abort) this.whileAbort = null;
    }
    abort.abort();
    if (generation !== this.generation) {
      this.log("plan_dmn_handover", { action, ms: this.clock.now() - startedAt });
      void body;
      return;
    }
    // an emergency: the body stops what it was doing and the plan's own hand-over action runs, the model told again
    await this.bridge.stop().catch(() => undefined);
    await body;
    this.dmnAction = null;
    if (!emergency) return;
    this.log("plan_dmn_emergency", { action, event: emergency.event, ms: this.clock.now() - startedAt });
    this.rememberLive(emergency);
    // the node's own exit for that event (an implicit zombie_2plus / bleeding exit never inherits a stand-and-fight), not the bare default
    let whileAction = askTargetAction(node.branches[emergency.event]) ?? implicitWhileFor(emergency.event, plan.defaultWhileThinking);
    if (whileAction === "hold_and_finish") whileAction = emergency.event === "zombie_1" ? "shove_or_fight" : emergency.event === "zombie_2plus" ? "kite_away" : "stand_still";
    await this.suspend(node, emergency.event, whileAction, "live", null, `${DMN_LABELS[action]}时遇到“${EVENT_LABELS[emergency.event]}”，${firstLabel(whileAction)}，重新规划中`);
  }

  /** Rounds of the default-mode action until it is aborted. A round that found nothing to do stands still for a moment. */
  private async runDmn(requested: DmnAction, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let state: PlayerState;
      try {
        state = await this.bridge.state();
      } catch {
        await this.clock.sleep(DMN_IDLE_MS, signal).catch(() => undefined);
        continue;
      }
      if (signal.aborted) return;
      const action = resolveDmn(requested, state.isOutside);
      this.dmnAction = action;
      let did = false;
      try {
        did = await this.dmnRound(action, state, signal);
      } catch (error) {
        if (signal.aborted) return;
        this.log("plan_dmn_failed", { action, error: (error as Error).message });
      }
      if (signal.aborted) return;
      if (!did) await this.clock.sleep(DMN_IDLE_MS, signal).catch(() => undefined);
    }
  }

  private async dmnRound(action: DmnAction, state: PlayerState, signal: AbortSignal): Promise<boolean> {
    switch (action) {
      case "stand_still":
        await this.clock.sleep(DMN_IDLE_MS, signal).catch(() => undefined);
        return true;
      case "sit_rest":
        return this.dmnSitRest(signal);
      case "cautious_drift":
        return this.dmnDrift(state, signal);
      case "tidy_home":
        return this.dmnTidyHome(state, signal);
      case "loot_more":
        return this.dmnLootMore(state, signal);
    }
  }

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

  /** Outdoors: a few slow steps away from the nearest zombies, or — with none about — in towards the nearest wall instead of the middle of the street. */
  private async dmnDrift(state: PlayerState, signal: AbortSignal): Promise<boolean> {
    const zombies = state.nearestZombies.filter((zombie) => zombie.floor === state.z && zombie.distance <= DMN_DRIFT_ZOMBIE_RANGE && !isWalledOff(zombie));
    if (zombies.length > 0) {
      this.log("plan_dmn_action", { action: "cautious_drift", from: zombies.length });
      const walked = await this.flee({ type: "flee", distance: 3, run: false }, signal);
      return walked.ok;
    }
    const buildings = (await this.bridge.buildings(30).catch(() => null))?.buildings ?? [];
    // the nearest wall decides: standing at it already is the point (soak r3 walked back and forth between two houses when the
    // nearest one was skipped for being too close)
    const wall = buildings.sort((a, b) => a.distance - b.distance)[0];
    if (!wall || wall.distance <= 2.5) return false;
    const toCenter = Math.hypot(wall.centerX - state.x, wall.centerY - state.y) || 1;
    const step = Math.min(wall.distance - 1.5, 6);
    this.log("plan_dmn_action", { action: "cautious_drift", toWall: Math.round(wall.distance) });
    const walked = await this.walkTo(
      { x: state.x + ((wall.centerX - state.x) / toCenter) * step, y: state.y + ((wall.centerY - state.y) / toCenter) * step, z: state.z },
      { run: false, arrivalRadius: 1, timeoutMs: 12_000 },
      signal,
    );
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
    for (const item of target.items.filter(worthTaking).slice(0, 3)) {
      if (signal.aborted) throw new AbortedError();
      const now = await this.state(signal);
      if (now.maxWeight > 0 && (now.inventoryWeight + item.weight) / now.maxWeight > DMN_LOOT_WEIGHT_STOP) continue;
      try {
        await this.bridge.transferItem({ itemId: item.id, from: target.containerKey, to: CARRIED });
        if (await this.waitIdle(signal, 8_000)) taken += 1;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (httpCode(error) === "no_room") break;
      }
    }
    this.log("plan_dmn_action", { action: "loot_more", box: target.containerKey, taken });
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

  private async runNode(node: DagNode, generation: number): Promise<{ event: DagEvent; source: "result" | "live"; note: string; whileOverride?: WhileThinkingAction; finished?: boolean }> {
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

    let held: { event: DagEvent; signature: string | null; target: string } | null = null;
    try {
      while (!finished) {
        this.assertCurrent(generation, signal);
        // The next plan was queued behind a last step that is only a wait / a sit: there is nothing in it worth finishing, so
        // the wait is cut now and the queued plan starts (soak r2: a queued plan sat behind a 286 s wait).
        if (node.action.type === "wait" && this.queuedPlan !== null && this.tailPlan === this.planValue && this.planValue?.nodes[this.planValue.nodes.length - 1] === node) {
          this.log("plan_wait_cut_by_queue", { id: node.id, queued: this.queuedPlan.title });
          await this.interrupt(abort);
          await actionPromise;
          return { event: "ok", source: "result", note: "排队的新图到了，不再等" };
        }
        const live = await this.detectLiveEvent(generation, signal);
        const liveTarget = live ? node.branches[live.event] : undefined;
        // A zombie event that sent the plan to a later step a moment ago does not send it on again at once: the zombies
        // behind it are the same ones and the step it jumped to has had no time to do anything.
        const chained = !!live && ZOMBIE_LIVE_EVENTS.has(live.event) && !!liveTarget && !isAskTarget(liveTarget) && this.clock.now() - this.lastLiveJumpAt < LIVE_JUMP_DWELL_MS;
        if (live && !chained && !this.isAddressedBy(node.action, live.event, node.branches[live.event])) {
          const target = node.branches[live.event];
          let whileAction = askTargetAction(target);
          // `hold_and_finish` is for the last second of a bandage or a door. A step that can run for minutes (a 200 s sit,
          // a sleep, a TV programme) is never "nearly done": found live 2026-11-29 (soak-052-final), a plan that sat for 200 s
          // with spotted / zombie_1 both on hold_and_finish kept sitting for 65 s while the zombies came in and killed the
          // character. A zombie that has reached the character, or fresh bleeding, ends such a step like any other.
          if (whileAction === "hold_and_finish" && OPEN_ENDED_STEPS.has(node.action.type) && (live.event === "zombie_1" || live.event === "zombie_2plus" || live.event === "bleeding")) {
            whileAction = live.event === "zombie_1" ? "shove_or_fight" : live.event === "zombie_2plus" ? "kite_away" : "stand_still";
            whileOverride = whileAction;
          }
          if (whileAction === "hold_and_finish") {
            // the author wants this step finished first; the thinking layer is woken once it is
            if (!held) held = { event: live.event, signature: live.signature, target };
          } else {
            this.rememberLive(live);
            if (ZOMBIE_LIVE_EVENTS.has(live.event) && !isAskTarget(target)) {
              // the plan is about to jump to a later step on these zombies: they are handled, and not news again
              this.liveHandled.set(live.event, new Set(live.zombieIds ?? []));
              this.lastLiveJumpAt = this.clock.now();
            }
            await this.interrupt(abort);
            return { event: live.event, source: "live", note: `执行中遇到“${EVENT_LABELS[live.event]}”，停在原地等新安排`, ...(whileOverride ? { whileOverride } : {}) };
          }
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
    if (held) {
      this.rememberLive(held);
      return { event: held.event, source: "live", note: `“${EVENT_LABELS[held.event]}”发生在这一步后面，等我把手头做完`, finished: true };
    }
    if (failure) {
      const failed = outcomeOf(failure);
      this.log("plan_action_failed", { id: node.id, type: node.action.type, code: failed.code, note: failed.note });
      return { event: "blocked", source: "result", note: failed.note };
    }
    return { event: outcome.event ?? (outcome.ok ? "ok" : "blocked"), source: "result", note: outcome.note };
  }

  /** Stop the running action now: 0-delay jump, or hand-over to the while-thinking action. */
  private async interrupt(abort: AbortController): Promise<void> {
    abort.abort();
    await this.bridge.stop().catch(() => undefined);
  }

  /** A zombie in sight that is coming for the character (the kite in the thinking gap goes on while this holds). */
  private async stillHunted(): Promise<boolean> {
    try {
      const state = await this.bridge.state();
      return zombiesWithin(state, SIGHT_RADIUS).some((zombie) => zombie.targetsPlayer);
    } catch {
      return false;
    }
  }

  /** The first live condition that holds, most urgent first; `null` when nothing is wrong. */
  private async detectLiveEvent(generation: number, signal: AbortSignal): Promise<{ event: DagEvent; signature: string | null; zombieIds?: number[] } | null> {
    let state: PlayerState;
    try {
      state = await this.bridge.state();
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
      return null;
    }
    this.assertCurrent(generation, signal);
    const reachableNow = (zombie: ZombieSighting): boolean => zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false);
    const touching = zombiesWithin(state, TOUCH_RADIUS).filter(reachableNow);
    // a zombie already on the ground is the fight's own business; the second one on its feet is the crowd
    const pair = zombiesWithin(state, PAIR_RADIUS).filter((zombie) => reachableNow(zombie) && zombie.knockedDown !== true);
    const seen = zombiesWithin(state, SIGHT_RADIUS);
    const chasing = seen.filter((zombie) => zombie.targetsPlayer);
    // a zombie event whose zombies are all gone may fire again when zombies come back
    const sets: Array<[DagEvent, ZombieSighting[]]> = [["zombie_2plus", pair], ["zombie_1", touching], ["spotted", chasing], ["zombie_unaware", seen]];
    for (const [event, group] of sets) if (group.length === 0) this.liveHandled.delete(event);
    if (this.inheritLive) {
      this.inheritLive = false;
      const idSet = (group: ZombieSighting[]): Set<number> => new Set(group.flatMap((zombie) => (zombie.id === undefined ? [] : [zombie.id])));
      const inherited: string[] = [];
      if (chasing.length > 0) {
        this.liveHandled.set("spotted", idSet(chasing));
        inherited.push("spotted");
      }
      if (seen.length > 0) {
        this.liveHandled.set("zombie_unaware", idSet(seen));
        inherited.push("zombie_unaware");
      }
      // a zombie already on the character is the job of a step that answers it; a plan that walks off with one touching still gets cut
      const first = this.planValue?.nodes[0]?.action.type;
      if (touching.length === 1 && first !== undefined && FIRST_STEPS_THAT_ANSWER.has(first)) {
        this.liveHandled.set("zombie_1", idSet(touching));
        inherited.push("zombie_1");
      }
      const bleedingNow = bleedingParts(state).map((injury) => injury.part).sort().join("|");
      if (bleedingNow) {
        this.knownLive.set("bleeding", bleedingNow);
        inherited.push("bleeding");
      }
      if ((state.endurance ?? 1) < LOW_ENDURANCE) this.knownLive.set("low_endurance", "low");
      if (inherited.length > 0) this.log("plan_live_inherited", { events: inherited });
    }
    const fresh = (event: DagEvent, group: ZombieSighting[]): boolean => {
      const handled = this.liveHandled.get(event);
      if (!handled) return true;
      // no id to tell them apart (an older bridge): never suppressed
      return group.some((zombie) => zombie.id === undefined || !handled.has(zombie.id));
    };
    const idsOf = (group: ZombieSighting[]): number[] => group.flatMap((zombie) => (zombie.id === undefined ? [] : [zombie.id]));
    if (pair.length >= 2 && fresh("zombie_2plus", pair)) return { event: "zombie_2plus", signature: null, zombieIds: idsOf(pair) };
    if (touching.length === 1 && fresh("zombie_1", touching)) return { event: "zombie_1", signature: null, zombieIds: idsOf(touching) };
    // Bleeding and low endurance are states, not moments: once the thinking layer has been handed one, the same one is
    // not news again until it changes (another part starts bleeding). Found live 2026-11-29: a bleeding character that
    // sat down was interrupted on every step, so each wait plan was cut at once and the model re-planned the same sit,
    // 100+ times at one paid run every 7 seconds.
    const bleeding = bleedingParts(state).map((injury) => injury.part).sort().join("|");
    if (bleeding && this.knownLive.get("bleeding") !== bleeding) return { event: "bleeding", signature: bleeding };
    if (chasing.length > 0) {
      if (fresh("spotted", chasing)) return { event: "spotted", signature: null, zombieIds: idsOf(chasing) };
    } else if (seen.length > 0 && fresh("zombie_unaware", seen)) {
      return { event: "zombie_unaware", signature: null, zombieIds: idsOf(seen) };
    }
    const low = (state.endurance ?? 1) < LOW_ENDURANCE;
    if (low && this.knownLive.get("low_endurance") !== "low") return { event: "low_endurance", signature: "low" };
    // a condition that has gone (bandaged, rested) may fire again the next time it comes back
    if (!bleeding) this.knownLive.delete("bleeding");
    if (!low) this.knownLive.delete("low_endurance");
    return null;
  }

  // ---- the while-thinking actions ---------------------------------------------------------------------------------

  /** Remember that a persistent condition was handed over, so the same one does not interrupt the next step. */
  private rememberLive(live: { event: DagEvent; signature: string | null }): void {
    if (live.signature) this.knownLive.set(live.event, live.signature);
  }

  private async runWhileThinking(action: WhileThinkingAction, signal: AbortSignal): Promise<void> {
    this.log("plan_while_thinking", { action });
    switch (action) {
      case "kite_away":
        await this.flee({ type: "flee", distance: 4, run: false }, signal);
        return;
      case "kite_sprint":
        await this.flee({ type: "flee", distance: 8, run: true }, signal);
        return;
      case "shove_or_fight":
        await this.fightNearest({ type: "fight_nearest", maxSwings: 2 }, signal, false);
        return;
      case "close_nearest_door":
        await this.closeNearestDoor(signal);
        return;
      case "climb_escape_window":
        await this.climbEscapeWindow(signal);
        return;
      case "stand_still":
        await this.bridge.stop().catch(() => undefined);
        await this.clock.sleep(400, signal).catch(() => undefined);
        return;
      case "hold_and_finish":
        return;
      case "bandage_now":
        await this.bandageNow(signal);
        return;
    }
  }

  /**
   * The thinking gap of a bleeding character: dress the wound at once instead of bleeding for the ten seconds the model needs.
   * With a standing zombie within arm's reach (a bite lands there) the dressing waits and the body sprints clear first; a wound
   * with nothing to dress it with is not worth a minute of tearing cloth while the thinking layer is already on its way.
   */
  private async bandageNow(signal: AbortSignal): Promise<void> {
    const state = await this.state(signal);
    const reachable = (zombie: ZombieSighting): boolean => zombie.knockedDown !== true && (zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false));
    if (zombiesWithin(state, BANDAGE_SAFE_RADIUS).some(reachable)) {
      this.log("plan_bandage_now_deferred", { reason: "zombie within reach" });
      await this.flee({ type: "flee", distance: 8, run: true }, signal);
      return;
    }
    if (bleedingParts(state).length === 0) return;
    let dressed = false;
    for (let attempt = 0; attempt < 2 && !dressed; attempt++) {
      try {
        await this.bridge.bandage();
        dressed = true;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        if (httpCode(error) !== "missing_supplies" || attempt > 0) break;
        // a spare garment in the pack can be torn in a second; nothing worn or lying around is touched here
        const ripped = await this.ripClothing(undefined, signal, { allowEquipped: false }).catch(() => null);
        if (!ripped?.ok) break;
      }
    }
    if (dressed) {
      await this.waitIdle(signal, 8_000).catch(() => false);
      this.log("plan_bandage_now_done", {});
    } else {
      this.log("plan_bandage_now_none", {});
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
    switch (action.type) {
      case "move_to":
        return this.moveTo(action, signal);
      case "flee":
        return this.flee(action, signal);
      case "door":
        return this.door(action, signal);
      case "climb_window":
        return this.climbWindow(action.key, signal, action.into);
      case "fight_nearest":
        return this.fightNearest(action, signal);
      case "loot_nearby":
        return this.lootNearby(action, signal);
      case "store_loot":
        return this.storeLoot(action, signal);
      case "bandage":
        return this.bandage(signal);
      case "sleep":
        return this.sleep(action.bedKey, signal);
      case "wait":
        return this.wait(action, signal);
      case "interact":
        return this.interact(action, signal, scope);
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
      let path = action.path;
      let reply: InteractInvokeReply | null = null;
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
        const idle = await this.waitIdle(signal, INTERACT_WAIT_MS);
        if (!idle) return { ok: false, note: `「${shownName}」一直没做完`, code: "interact_stalled" };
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
        return { ok: true, note: `做了「${shownName}」，睡着了` };
      }
      return { ok: true, note: `做了「${shownName}」${ovenNote}${tvNote}` };
    } finally {
      // cut or replaced while the call was in flight: the windows it opened must not outlive the step
      if (signal.aborted) await this.closeTokens(scope.tokens);
    }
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
    let reply;
    try {
      reply = await this.bridge.craftStart(action.recipe, action.keyItemId);
    } catch (error) {
      if (notInGame(error)) throw new AbortedError();
      return outcomeOf(error);
    }
    if (!reply.accepted) return { ok: false, note: `游戏没接「制作${shownName}」`, code: "craft_refused" };
    if (signal.aborted) throw new AbortedError();
    const idle = await this.waitIdle(signal, CRAFT_WAIT_MS);
    if (!idle) return { ok: false, note: `制作${shownName}一直没做完`, code: "craft_stalled" };
    // a craft consumes or yields items: a pack that is exactly as it was (same items, same count) means nothing was made
    const packAfter = await this.packSignature();
    if (packBefore !== null && packAfter !== null && packBefore === packAfter) return { ok: false, event: "blocked", note: `「制作${shownName}」的动作做完了，可背包里什么都没变，没做成`, code: "craft_no_effect" };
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

  /** The state of the wounds now: true when fewer of them bleed, or fewer are left untreated, than before. */
  private async woundsEased(before: { bleeding: number; untreated: number }): Promise<boolean> {
    const now = await this.bridge.state().catch(() => null);
    return now !== null && (bleedingParts(now).length < before.bleeding || untreatedWounds(now).length < before.untreated);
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

  /**
   * One walk, with the stalls that are not the route's fault handled here instead of costing the thinking layer a round
   * (found live 2026-11-29: six `aborted_stuck` in nine minutes, each one an eight-second model call). A walk that stood
   * still is tried again twice — a door that was opening, a hit-stun, a doorway animation — and only then reported, with
   * what the bridge knows about why.
   */
  private async walkTo(target: { x: number; y: number; z: number }, options: { run?: boolean; arrivalRadius?: number; timeoutMs?: number }, signal: AbortSignal): Promise<{ ok: boolean; note: string }> {
    let result = await this.walkOnce(target, options, signal);
    for (let retry = 0; retry < 2 && result.stuck; retry++) {
      this.log("plan_walk_stuck_retry", { retry: retry + 1, note: result.note });
      await this.bridge.stop().catch(() => undefined);
      await this.clock.sleep(450, signal);
      result = await this.walkOnce(target, options, signal);
    }
    return { ok: result.ok, note: result.note };
  }

  private async walkOnce(target: { x: number; y: number; z: number }, options: { run?: boolean; arrivalRadius?: number; timeoutMs?: number }, signal: AbortSignal): Promise<{ ok: boolean; note: string; stuck: boolean }> {
    const timeoutMs = options.timeoutMs ?? 45_000;
    const started = await this.bridge.walkTo({
      x: target.x,
      y: target.y,
      z: target.z,
      run: options.run ?? false,
      arrivalRadius: options.arrivalRadius,
      minZombieClearance: 0,
      timeoutMs,
      wait: false,
    });
    const moveId = started.moveId;
    let move: ActiveMove = started;
    const deadline = this.clock.now() + timeoutMs + 2_000;
    while (move.status === "moving") {
      if (signal.aborted) {
        await this.bridge.stop().catch(() => undefined);
        throw new AbortedError();
      }
      if (this.clock.now() >= deadline) {
        await this.bridge.stop().catch(() => undefined);
        return { ok: false, note: "走路超时", stuck: false };
      }
      await this.clock.sleep(this.pollMs, signal);
      const state = await this.bridge.state();
      move = state.activeMove;
      if (moveId !== undefined && move.moveId !== undefined && move.moveId !== moveId) return { ok: false, note: "被另一段路覆盖", stuck: false };
    }
    return { ok: move.status === "arrived", note: describeMove(move), stuck: move.status === "aborted_stuck" && move.diagnosis?.overweight !== true };
  }

  private async moveTo(action: Extract<DagAction, { type: "move_to" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    const distance = Math.hypot(action.x - state.x, action.y - state.y);
    const sneakBefore = state.sneaking;
    if (action.sneak === true && state.sneaking !== true) await this.bridge.sneak(true).catch(() => undefined);
    try {
      const walked = await this.walkTo(
        { x: action.x, y: action.y, z: action.z ?? state.z },
        { run: action.run, arrivalRadius: action.arrivalRadius, timeoutMs: Math.min(90_000, Math.max(8_000, Math.round(distance * 900) + 6_000)) },
        signal,
      );
      return { ok: walked.ok, note: walked.ok ? `走到了 ${action.x},${action.y}` : walked.note };
    } finally {
      if (action.sneak === true && sneakBefore === false) await this.bridge.sneak(false).catch(() => undefined);
    }
  }

  /** Away from the sum of the nearby zombies' directions: a real kite, not a scripted retreat. */
  private async flee(action: Extract<DagAction, { type: "flee" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    const zombies: ZombieSighting[] = state.nearestZombies.filter((zombie) => zombie.floor === state.z && zombie.distance <= 14);
    let dx = 0;
    let dy = 0;
    for (const zombie of zombies) {
      const distance = Math.hypot(state.x - zombie.x, state.y - zombie.y) || 1;
      dx += (state.x - zombie.x) / distance;
      dy += (state.y - zombie.y) / distance;
    }
    const length = Math.hypot(dx, dy);
    if (length < 0.001) return { ok: true, note: "附近没有要躲的僵尸" };
    const distance = action.distance ?? 6;
    const target = { x: state.x + (dx / length) * distance, y: state.y + (dy / length) * distance, z: state.z };
    const walked = await this.walkTo(target, { run: action.run ?? true, arrivalRadius: 0.8, timeoutMs: 20_000 }, signal);
    return { ok: walked.ok, note: walked.ok ? `拉着距离退到 ${Math.round(target.x)},${Math.round(target.y)}` : walked.note };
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
    await this.bridge.doorToggle({ objectKey: action.key, op, preferSide: action.preferSide ?? (op === "lock" ? "inside" : "any") });
    const idle = await this.waitIdle(signal);
    if (!idle) return { ok: false, note: "门窗动作一直没做完" };
    // An emptied action queue is not a changed door: the game drops a lock from the street, a walk that never got beside the
    // door, a door stuck shut — all of those end with an empty queue too. The door is read back and has to be in the state
    // that was asked for.
    let entry: DoorEntry | undefined;
    for (let look = 0; look < 3; look++) {
      entry = (await this.bridge.doors(12).catch(() => null))?.doors.find((candidate) => candidate.objectKey === action.key);
      if (entry && doorReached(action.op, entry)) return { ok: true, note: `${action.key} 的${action.op}做完了` };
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
    const sideOf = (state: Pick<PlayerState, "x" | "y">): number | null => (opening ? ((opening.north ? state.y - opening.y : state.x - opening.x) >= 0 ? 1 : -1) : null);
    const sideBefore = sideOf(before);
    const crossed = (after: PlayerState): boolean => after.z !== before.z || after.isOutside !== before.isOutside || (sideBefore !== null && sideOf(after) !== sideBefore);
    await this.bridge.climbWindow(key);
    const deadline = this.clock.now() + 15_000;
    let idlePolls = 0;
    while (this.clock.now() < deadline) {
      if (signal.aborted) throw new AbortedError();
      await this.clock.sleep(this.pollMs, signal);
      const after = await this.bridge.state();
      if (crossed(after)) return { ok: true, note: `翻过了 ${key}` };
      idlePolls = after.currentActions.length === 0 && after.activeMove.status !== "moving" ? idlePolls + 1 : 0;
      // the actions are over and the character is still on the same side: a closed, stuck or blocked window, not a climb
      if (idlePolls >= 2 && this.clock.now() > deadline - 12_000) return { ok: false, event: "blocked", code: "climb_no_effect", note: "没翻过去（窗户可能关着、上锁或被挡住了）" };
    }
    return { ok: false, event: "blocked", note: `翻 ${key} 之后位置没变`, code: "climb_stalled" };
  }

  /**
   * A fight the plan asked for, run the way a player holds a doorway.
   *
   * What the 2026-11-29 live run taught, in order of what happens to a character: (1) a zombie that is already coming
   * is waited for where the character stands, facing it — walking into it closes the gap faster than a swing can be
   * timed and the bite lands first; (2) the first press goes in the moment it is inside the game's own reach, and a
   * zombie closer than a weapon's arc gets a shove (the shove is what interrupts the lunge); (3) a knocked-down zombie is
   * stomped at once — no sleep, no thinking — because it is on its feet again in about a second; (4) a second zombie
   * closing in on a standing one ends the step with `zombie_2plus` so the plan's own branch (a kite) takes over instead
   * of a duel with two; (5) a weapon is only equipped while nothing is within arm's reach, and the equip is verified.
   */
  private async fightNearest(action: Extract<DagAction, { type: "fight_nearest" }>, signal: AbortSignal, bailOnCrowd = true): Promise<ActionOutcome> {
    let state = await this.state(signal);
    if (state.currentActions.length > 0 || state.activeMove.status === "moving") {
      await this.bridge.stop().catch(() => undefined);
      await this.waitIdle(signal, 4_000);
      state = await this.state(signal);
    }
    const closest = (): number => Math.min(Number.POSITIVE_INFINITY, ...state.nearestZombies.filter((zombie) => zombie.floor === state.z && !isWalledOff(zombie)).map((zombie) => zombie.distance));
    // nothing usable in the hands, or something so weak it is not a weapon (a worn rake): a better carried one is taken while nothing is near
    if ((!usableWeapon(state) || isWeakWeapon(state)) && closest() >= SAFE_EQUIP_DISTANCE) {
      const inventory = await this.bridge.inventory().catch(() => null);
      const found = inventory ? bestMeleeWeapon(inventory.items) : null;
      const better = found && found.item.id !== state.equippedWeapon?.id && found.item.weapon && !isWeakWeapon({ equippedWeapon: { ...found.item.weapon, id: found.item.id, name: found.item.name } as EquippedWeapon }) ? found : null;
      const best = !usableWeapon(state) ? found : better;
      for (let attempt = 0; best && attempt < 2 && (!usableWeapon(state) || (best === better && state.equippedWeapon?.id !== best.item.id)); attempt++) {
        try {
          await this.bridge.equipWeapon(best.item.id);
          await this.waitIdle(signal, 15_000);
          state = await this.state(signal);
        } catch (error) {
          if (notInGame(error)) throw new AbortedError();
          this.log("plan_equip_failed", { item: best.item.id, code: httpCode(error) });
          break;
        }
      }
      if (best && (!usableWeapon(state) || state.equippedWeapon?.id !== best.item.id)) this.log("plan_equip_unverified", { item: best.item.id, equipped: state.equippedWeapon?.name ?? null });
      else if (best) this.log("plan_equip_verified", { item: best.item.id, name: state.equippedWeapon?.name ?? null });
    }
    const maxSwings = action.maxSwings ?? DEFAULT_MAX_SWINGS;
    let swings = 0;
    // the blow before this one put the target on the ground (or stomped it): finishing it is not cut by the swing budget
    let finishing = false;
    // shoves in a row that did not knock the target down
    let shoveRun = 0;
    let kills = 0;
    let approach = 0;
    let stall = 0;
    let lastDistance = Number.POSITIVE_INFINITY;
    let holdStartedAt: number | null = null;
    let holdDistance = Number.POSITIVE_INFINITY;
    const deadline = this.clock.now() + FIGHT_DEADLINE_MS;
    while (this.clock.now() < deadline) {
      // the budget ends the fight, except in the middle of finishing a zombie that is already down (a stomp is a second
      // away from the kill; stopping there hands it back to its feet and the thinking layer a wait)
      if (swings >= maxSwings && !(finishing && swings < maxSwings + FINISH_GRACE_SWINGS)) break;
      if (signal.aborted) throw new AbortedError();
      state = await this.state(signal);
      // everything close enough to walk to and swing at; a zombie behind a wall or a shut door is not a fight
      const candidates = state.nearestZombies.filter((zombie) => zombie.floor === state.z && zombie.distance <= 6 && !isWalledOff(zombie));
      const target = action.targetId !== undefined ? candidates.find((zombie) => zombie.id === action.targetId) ?? candidates[0] : candidates[0];
      if (!target) return { ok: kills > 0, note: kills > 0 ? `打倒 ${kills} 只，附近没有别的僵尸了` : "附近没有能打的僵尸", code: kills > 0 ? undefined : "no_target" };
      const prone = target.knockedDown === true;
      // a weak weapon is not swung: the shove goes in instead, and the shove is as short as bare hands (reach 0.9)
      const weakGear = isWeakWeapon(state);
      const stabbable = worthStabbing(state);
      // a weak weapon is not swung: the shove goes in instead (a small blade is tried only after several shoves did not drop it; a worn farm tool never)
      const shoving = !prone && weakGear && (shoveRun < SHOVES_BEFORE_WEAPON || !stabbable);
      const reach = shoving ? Math.min(swingRange(state), SHOVE_REACH) : swingRange(state);
      const armed = usableWeapon(state) !== null;
      if (swings >= maxSwings && candidates.some((zombie) => zombie !== target && zombie.knockedDown !== true && zombie.distance < PAIR_RADIUS && (zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false)))) break;
      // a second one on its way while the first still stands: the duel is over, the plan's own branch takes it from here
      if (bailOnCrowd && !(prone && target.distance < STOMP_RANGE)) {
        const crowd = candidates.filter((zombie) => zombie !== target && zombie.knockedDown !== true && zombie.distance < PAIR_RADIUS && (zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false)));
        if (crowd.length > 0 && !prone) {
          return { ok: false, event: "zombie_2plus", note: `${kills > 0 ? `已打倒 ${kills} 只，` : ""}第二只僵尸离我 ${Math.round(crowd[0]!.distance * 10) / 10} 米贴上来了，先拉开别被夹住`, code: "zombie_2plus" };
        }
      }
      if (target.distance > reach || (prone && target.distance >= STOMP_RANGE)) {
        // 1) a standing zombie that is on its way is waited for, facing it: its own step closes the gap
        const closing = !prone && target.targetsPlayer === true && target.distance <= reach + HOLD_RANGE;
        if (closing) {
          const now = this.clock.now();
          if (holdStartedAt === null || target.distance < holdDistance - 0.05) {
            if (holdStartedAt === null) holdStartedAt = now;
            holdDistance = target.distance;
          }
          if (now - holdStartedAt < HOLD_MAX_MS) {
            await this.clock.sleep(FIGHT_POLL_MS, signal);
            continue;
          }
        }
        if (approach >= MAX_APPROACHES) return { ok: false, note: "够不到那只僵尸", code: "out_of_reach" };
        approach += 1;
        // a prone one is stepped up to within the stomp distance (0.45 < 0.6), a standing one to just inside the swing; the
        // walk is cut the instant the target is inside the strike distance, so the first blow goes in while it is still
        // arriving (a bare-handed character walked all the way into an unaware zombie and was grabbed before it could swing:
        // the first press then waited 3.5 s behind the hit-stun, real machine 2026-11-29)
        const walked = await this.closeIn(target, prone ? 0.45 : Math.max(0.3, reach - 0.25), prone ? STOMP_RANGE - 0.05 : reach - 0.02, prone ? 3_000 : 6_000, signal);
        if (!walked.ok) this.log("plan_fight_approach_short", { note: walked.note });
        continue;
      }
      holdStartedAt = null;
      holdDistance = Number.POSITIVE_INFINITY;
      // A short blade (a butter knife, a pocket knife) or bare hands do not knock a zombie back: eight stabs later it is
      // still coming and bites. The shove is what puts it on the floor, and the stomp that follows is what kills it. Only
      // after several shoves that did not take it down is the weapon tried.
      const weak = weakGear;
      // the weak weapon that is not worth stabbing with is given up on after a run of shoves that dropped nothing: the thinking layer decides (swap, kite, shut a door) instead of the fight going on until the bites land
      if (!prone && weak && !stabbable && shoveRun >= WEAK_SHOVE_LIMIT) {
        const name = state.equippedWeapon?.name ?? "空手";
        return { ok: kills > 0, note: `${kills > 0 ? `打倒 ${kills} 只，` : ""}手上的${name}太弱，连推 ${shoveRun} 下都没把僵尸放倒，别再硬耗：换武器、拉开或关门`, code: kills > 0 ? undefined : "weak_weapon" };
      }
      const mode = prone ? "stomp" : armed && (weak ? shoveRun >= SHOVES_BEFORE_WEAPON && stabbable : target.distance >= SHOVE_FIRST_RANGE) ? "melee" : "shove";
      let reply = null;
      let refusals = 0;
      for (let attempt = 0; attempt < 3 && !reply; attempt++) {
        try {
          reply = await this.bridge.attack({ targetId: target.id, mode });
        } catch (error) {
          if (notInGame(error)) throw new AbortedError();
          const code = httpCode(error);
          if (code === "target_out_of_reach" || code === "too_far_to_stomp") {
            approach += 1;
            break;
          }
          if (code !== "attack_refused") return { ok: kills > 0, note: `游戏拒绝了攻击（${code ?? "未知"}）`, code: code ?? "attack_failed" };
          refusals += 1;
          await this.clock.sleep(175, signal);
        }
      }
      if (!reply) {
        if (approach >= MAX_APPROACHES) return { ok: kills > 0, note: "挥了几次都没打中（可能隔着门或墙）", code: refusals > 0 ? "attack_refused" : "blocked_by_obstacle" };
        continue;
      }
      swings += 1;
      finishing = false;
      shoveRun = reply.mode === "shove" && reply.kills === 0 && !reply.targetKnockedDown ? shoveRun + 1 : 0;
      // a blow that went in is progress: the walks in and out of reach that a knock-down costs do not eat the budget for the next one
      approach = 0;
      if (reply.kills > 0) {
        kills += reply.kills;
        stall = 0;
        const crowded = candidates.length >= 3;
        this.deps.onKill?.(crowded ? "crowded" : "solo");
        this.log("plan_kill", { targetId: reply.targetId, mode: reply.mode, kills, crowded });
        continue;
      }
      if (reply.mode === "none") return { ok: kills > 0, note: "这一下什么都没做（没有武器也没有推）", code: "attack_refused" };
      // a blow that landed (the game\'s own hit list held the target) is progress even when the target stays on its feet and in
      // place: a knife does not knock a zombie down. Only swings that hit nothing are "blocked by a door or wall"
      // (found live 2026-11-29: five knife stabs that all landed were reported as "没打中" and the fight was abandoned).
      stall = reply.hitTarget !== true && !reply.targetKnockedDown && Math.abs(reply.distance - lastDistance) < 0.25 ? stall + 1 : 0;
      lastDistance = reply.distance;
      if (stall >= 3) return { ok: kills > 0, note: `挥了 ${swings} 次都没打中（可能隔着门或墙）`, code: "blocked_by_obstacle" };
      // 3) it just went down: the stomp is the very next thing, with no pause for it to get up in
      if (reply.targetKnockedDown || reply.mode === "stomp") finishing = true;
      if (reply.targetKnockedDown) continue;
      await this.clock.sleep(FIGHT_POLL_MS, signal);
    }
    return { ok: kills > 0, note: kills > 0 ? `打倒 ${kills} 只僵尸，挥了 ${swings} 次` : `挥了 ${swings} 次，一只也没倒`, code: kills > 0 ? undefined : "no_kill" };
  }

  /** Walks at a zombie and stops the moment it is inside `strikeDistance` (polling every 80 ms), or when the walk ends. */
  private async closeIn(target: ZombieSighting, arrivalRadius: number, strikeDistance: number, timeoutMs: number, signal: AbortSignal): Promise<{ ok: boolean; note: string }> {
    const state0 = await this.state(signal);
    const started = await this.bridge.walkTo({ x: target.x, y: target.y, z: state0.z, run: false, arrivalRadius, minZombieClearance: 0, timeoutMs, wait: false });
    const deadline = this.clock.now() + timeoutMs + 1_000;
    let move: ActiveMove = started;
    while (move.status === "moving" && this.clock.now() < deadline) {
      if (signal.aborted) {
        await this.bridge.stop().catch(() => undefined);
        throw new AbortedError();
      }
      await this.clock.sleep(FIGHT_POLL_MS, signal);
      const state = await this.bridge.state();
      move = state.activeMove;
      const now = state.nearestZombies.find((zombie) => (target.id !== undefined ? zombie.id === target.id : zombie === state.nearestZombies[0]));
      if (move.status === "moving" && now && now.floor === state.z && now.distance <= strikeDistance) {
        await this.bridge.stop().catch(() => undefined);
        return { ok: true, note: `在 ${Math.round(now.distance * 100) / 100} 米处停下，够得着了` };
      }
    }
    if (move.status === "moving") await this.bridge.stop().catch(() => undefined);
    return { ok: move.status === "arrived", note: describeMove(move) };
  }

  private async lootNearby(action: Extract<DagAction, { type: "loot_nearby" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const containers = (await this.bridge.containers(6, { includeFloor: true, includeVehicles: true })).containers;
    const target = action.containerKey
      ? containers.find((container) => container.containerKey === action.containerKey)
      : containers.filter((container) => container.items.length > 0).sort((a, b) => a.distance - b.distance)[0];
    if (!target) return { ok: false, note: action.containerKey ? `现场没有 ${action.containerKey} 这个箱子` : "附近没有能翻的箱子", code: "container_not_found" };
    const loadRatio = (state: PlayerState): number => (state.maxWeight > 0 ? state.inventoryWeight / state.maxWeight : 0);
    const before = await this.state(signal);
    if (loadRatio(before) >= LOOT_WEIGHT_STOP) {
      return { ok: false, note: `负重已经 ${Math.round(loadRatio(before) * 100)}%，不再往身上拿，先回基地把东西放进箱子`, code: "overweight" };
    }
    const wanted = action.take ?? target.items.filter((item) => !item.food?.rotten).map((item) => item.id);
    const limit = action.maxItems ?? 3;
    let taken = 0;
    const notes: string[] = [];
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
        await this.bridge.transferItem({ itemId, from: target.containerKey, to: CARRIED });
        const idle = await this.waitIdle(signal, 8_000);
        if (!idle) notes.push(`${itemId} 拿取超时`);
        // an emptied queue is not a loaded pack: the game cancels the transfer silently when a wall or a reach is in the way
        else if ((await this.carries(itemId)) === true) taken += 1;
        else notes.push(`${itemId} 没进到背包（隔着墙或够不着，游戏把这次拿取取消了）`);
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        notes.push(`${itemId}: ${code ?? (error as Error).message}`);
        if (code === "no_room") break;
      }
    }
    const note = taken > 0 ? `从 ${target.containerKey} 拿了 ${taken} 件${notes.length ? `（${notes.join("；")}）` : ""}` : `一件也没拿到：${notes.join("；") || "箱子是空的"}`;
    const overweight = taken === 0 && notes.some((entry) => entry.includes("负重") || entry.includes("太重"));
    return { ok: taken > 0, note, code: taken > 0 ? undefined : overweight ? "overweight" : "nothing_taken" };
  }

  private async storeLoot(action: Extract<DagAction, { type: "store_loot" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const containers = (await this.bridge.containers(8)).containers.filter((container) => !/^(vehicle|veh):/.test(container.containerKey));
    const target: WorldContainer | undefined = action.containerKey
      ? containers.find((container) => container.containerKey === action.containerKey)
      : containers.sort((a, b) => a.distance - b.distance)[0];
    if (!target) return { ok: false, note: action.containerKey ? `附近没有 ${action.containerKey}` : "近处没有可用的收纳箱", code: "container_not_found" };
    const inventory = await this.bridge.inventory();
    const movable = inventory.items.filter((item) => !item.equipped && !item.favorite).slice(0, 20);
    if (movable.length === 0) return { ok: true, note: "身上没有要放下的东西" };
    let stored = 0;
    let missed = 0;
    for (const item of movable) {
      if (signal.aborted) throw new AbortedError();
      try {
        await this.bridge.transferItem({ itemId: item.id, from: CARRIED, to: target.containerKey });
        const idle = await this.waitIdle(signal, 8_000);
        // counted only when the item has really left the pack: the game drops the transfer silently when the box is out of reach
        if (idle && (await this.carries(item.id)) === false) stored += 1;
        else if (++missed >= 3 && stored === 0) break;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        if (code === "no_room" || code === "not_allowed") break;
        this.log("plan_store_failed", { item: item.id, code });
      }
    }
    return { ok: stored > 0, note: stored > 0 ? `把 ${stored} 件东西放进了 ${target.containerKey}` : `一件也没放进去（${target.containerKey} 满了或打不开）`, code: stored > 0 ? undefined : "nothing_stored" };
  }

  private async bandage(signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    // first aid only (eating, drinking and the rest are the game's own menu entries now): nothing to dress is not an error
    const bandage = bleedingParts(state).length > 0 || untreatedWounds(state).length > 0;
    const notes: string[] = [];
    let done = 0;
    // The dressing counts only when the wounds really eased (fewer bleeding or fewer left untreated): an emptied action queue
    // is also what a cancelled bandage looks like.
    const woundsBefore = { bleeding: bleedingParts(state).length, untreated: untreatedWounds(state).length };
    const dressed = async (): Promise<void> => {
      if (!(await this.waitIdle(signal))) notes.push("包扎超时");
      else if (await this.woundsEased(woundsBefore)) done += 1;
      else notes.push("包扎的动作做完了，可伤口没有好转");
    };
    if (bandage) {
      try {
        await this.bridge.bandage();
        await dressed();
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
              await this.bridge.bandage();
              await dressed();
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
    if (!bandage) return { ok: true, note: "身上没有要包的伤" };
    return { ok: done > 0, note: done > 0 ? `包扎好了${notes.length ? `（${notes.join("；")}）` : ""}` : `什么也没做成：${notes.join("；")}`, code: done > 0 ? undefined : "needs_failed" };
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
    return { ok: true, note: `${tookOff ? `脱下 ${tookOff} 后` : ""}把 ${reply.itemName} 撕成了碎布条${rags !== null ? `（身上现有 ${rags} 条能当绷带的布）` : ""}` };
  }
  private async sleep(bedKey: string | undefined, signal: AbortSignal): Promise<ActionOutcome> {
    let state = await this.state(signal);
    if (state.isAsleep) return { ok: true, note: "本来就睡着" };
    const beds = (await this.bridge.beds(16, state.buildingDefId ?? null).catch(() => null))?.beds ?? [];
    const bed = bedKey ? beds.find((entry) => entry.objectKey === bedKey) : beds.filter((entry) => entry.inside).sort((a, b) => a.distance - b.distance)[0] ?? beds.sort((a, b) => a.distance - b.distance)[0];
    if (!bed) return { ok: false, note: bedKey ? `现场没有 ${bedKey} 这张床` : "附近没有床", code: "no_bed" };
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
    if ((action.type === "flee" || action.type === "door" || action.type === "climb_window") && (target === undefined || isAskTarget(target))) {
      return event === "zombie_1" || event === "zombie_2plus" || event === "spotted" || event === "zombie_unaware" || event === "bleeding";
    }
    // a fight step is *supposed* to have a zombie on it (or walking at it): those are not news, they are the job.
    // A second zombie closing in is: the plan's own `zombie_2plus` branch decides whether to keep swinging.
    if (action.type === "fight_nearest") return event === "zombie_1" || event === "spotted" || event === "zombie_unaware";
    if (action.type === "bandage") return event === "bleeding";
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
}

/** Exported for the tests and for `broadcast`: every event a plan can name, in one place. */
export { DAG_EVENTS };
