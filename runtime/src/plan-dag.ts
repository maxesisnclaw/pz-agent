/**
 * One plan, submitted whole: an ordered, strictly one-directional graph of player-level actions.
 *
 * The whole design is: the thinking layer hands down one small graph ("1–6 steps, each step knows where it goes when
 * something happens") and the thin local executor walks it. Nodes may only point forward, so the graph can never loop;
 * every event a step can hit has a destination — either a later step or "I need to think" (`ask_l2:<action>`, which
 * names what the body does meanwhile instead of standing still). Anything the author did not spell out is filled in
 * deterministically: a normal finish goes to the next step (the last one to "stand still and let me think"), and every
 * sudden event goes to the plan's default while-thinking action.
 *
 * This module is pure: no bridge, no clock, no I/O. `compilePlan` normalises what a model wrote (missing ids, string
 * numbers, a bare `kite_away` where `ask_l2:kite_away` belongs, over-long labels) and refuses what is actually broken
 * (empty plan, more than six steps, an edge pointing backwards or at a step that does not exist, an unknown action, a
 * missing required field, a door/container/item key that is nowhere in the situation).
 */

export type WhileThinkingAction = "kite_away" | "kite_sprint" | "shove_or_fight" | "close_nearest_door" | "climb_escape_window" | "hold_and_finish" | "bandage_now" | "stand_still";

export const WHILE_THINKING_ACTIONS: readonly WhileThinkingAction[] = [
  "kite_away",
  "kite_sprint",
  "shove_or_fight",
  "close_nearest_door",
  "climb_escape_window",
  "hold_and_finish",
  "bandage_now",
  "stand_still",
];

/** What the body does for the one to three seconds the thinking layer is busy. */
export const WHILE_THINKING_LABELS: Record<WhileThinkingAction, string> = {
  bandage_now: "先原地止血",
  kite_away: "背向拉开",
  kite_sprint: "快步脱离",
  shove_or_fight: "迎战推击",
  close_nearest_door: "顺手关门",
  climb_escape_window: "翻逃生窗",
  hold_and_finish: "先把手头的事做完",
  stand_still: "原地警戒",
};

/**
 * The default-mode action (DMN): what the body does in the 6–10 s between a plan that has just ended well and the next
 * one arriving, instead of standing where it is. Five scene-level primitives; the executor decides the details.
 */
export type DmnAction = "loot_more" | "tidy_home" | "cautious_drift" | "sit_rest" | "stand_still";

export const DMN_ACTIONS: readonly DmnAction[] = ["loot_more", "tidy_home", "cautious_drift", "sit_rest", "stand_still"];

export const DMN_LABELS: Record<DmnAction, string> = {
  loot_more: "顺手翻找",
  tidy_home: "顺手整理",
  cautious_drift: "戒备移动",
  sit_rest: "喘口气回耐力",
  stand_still: "原地警戒",
};

const DMN_ALIASES: Record<string, DmnAction> = {
  loot: "loot_more",
  search: "loot_more",
  scavenge: "loot_more",
  tidy: "tidy_home",
  clean: "tidy_home",
  organize: "tidy_home",
  drift: "cautious_drift",
  patrol: "cautious_drift",
  sneak: "cautious_drift",
  rest: "sit_rest",
  sit: "sit_rest",
  wait: "stand_still",
  stand: "stand_still",
  guard: "stand_still",
  none: "stand_still",
};

/** The DMN action that makes sense where the character is: what was written when it fits, else the safe default for the spot. */
export function resolveDmn(written: DmnAction | null | undefined, outside: boolean): DmnAction {
  if (outside) return written === "cautious_drift" || written === "stand_still" ? written : "cautious_drift";
  if (written === "cautious_drift") return "tidy_home";
  return written ?? "tidy_home";
}

export type DagEvent = "ok" | "blocked" | "zombie_1" | "zombie_2plus" | "zombie_unaware" | "spotted" | "bleeding" | "low_endurance";

export const DAG_EVENTS: readonly DagEvent[] = ["ok", "blocked", "zombie_1", "zombie_2plus", "zombie_unaware", "spotted", "bleeding", "low_endurance"];

/** Events the executor watches for while a step runs, most urgent first. `ok` and `blocked` are the step's own result. */
export const LIVE_EVENTS: readonly Exclude<DagEvent, "ok">[] = ["zombie_2plus", "zombie_1", "bleeding", "spotted", "zombie_unaware", "low_endurance"];

export const EVENT_LABELS: Record<DagEvent, string> = {
  ok: "顺利做完",
  blocked: "被挡住",
  zombie_1: "一只僵尸贴脸",
  zombie_2plus: "两只以上僵尸贴脸",
  zombie_unaware: "附近有没察觉的僵尸",
  spotted: "被僵尸盯上",
  bleeding: "身上在流血",
  low_endurance: "耐力见底",
};

/** An item the character reaches (carried, in a box in reach, on the floor) or one square of the floor it stands on. */
export type InteractTarget = { kind: "item"; itemId: number } | { kind: "world"; x: number; y: number; z?: number };

/** The stove dial values an `interact` step may feed (bridge 0.6.1): `toggle` presses the on/off button (default), `want` presses it only when the state differs. */
export interface OvenPlan {
  toggle?: boolean;
  want?: "on" | "off";
  temp?: number;
  timer?: number;
}

/** What the thinking layer was shown for one short number (`#3`) of the [现场]: everything an `interact` step needs to press that entry. */
export interface InteractionRef {
  target: InteractTarget;
  path: number[];
  fn: string;
  label: string;
  class: string;
  /** What the entry waits for (a yes/no dialog, a stove dial); entries that need typed text or a placement square are not given a number. */
  needs?: "confirm" | "inputText" | "placeAt" | "oven" | null;
}
export type InteractionMap = ReadonlyMap<string, InteractionRef>;

export type DoorOperation = "open" | "close" | "lock" | "unlock" | "curtain_close" | "curtain_open";

export type Direction8 = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
export const DIRECTIONS: readonly Direction8[] = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export type CombatStanceName = "clear_pocket" | "lure_to_fence" | "hold_doorway" | "peel_retreat";
export const COMBAT_STANCES: readonly CombatStanceName[] = ["clear_pocket", "lure_to_fence", "hold_doorway", "peel_retreat"];
export const COMBAT_LABELS: Record<CombatStanceName, string> = {
  clear_pocket: "迎战僵尸",
  lure_to_fence: "借护栏打僵尸",
  hold_doorway: "守住门口",
  peel_retreat: "撤离脱战",
};
export type ApproachKind = "container" | "door" | "fixture" | "bed" | "point";
export const APPROACH_KINDS: readonly ApproachKind[] = ["container", "door", "fixture", "bed", "point"];
export interface ApproachTarget {
  kind: ApproachKind;
  key?: string;
  x?: number;
  y?: number;
  z?: number;
}

/**
 * What the step asks the body to do. A step is either one player-level timed action (door, loot, interact, craft, …) or an order
 * to the 60 Hz cerebellum of the bridge (bridge 0.7.0): the semantic navigation verbs and the four combat stances. The body keeps
 * walking and fighting on its own while the order's lease is renewed; the plan only says what, never how.
 */
export type DagAction =
  | { type: "move_to"; x: number; y: number; z?: number; run?: boolean; sneak?: boolean; arrivalRadius?: number }
  | { type: "enter_building"; buildingDefId: string; allowWindow?: boolean }
  | { type: "go_room"; room: string; buildingDefId?: string }
  | { type: "go_home" }
  | { type: "approach"; target: ApproachTarget }
  | { type: "head"; direction: Direction8; distance?: number; run?: boolean }
  | { type: "combat"; stance: CombatStanceName; fence?: { x: number; y: number }; doorKey?: string; direction?: Direction8; maxZombies?: number; staminaFloor?: number; distance?: number }
  | { type: "door"; key: string; op: DoorOperation; preferSide?: "inside" | "any" }
  | { type: "climb_window"; key: string; into?: "inside" | "outside" }
  | { type: "loot_nearby"; containerKey?: string; take?: number[]; maxItems?: number }
  | { type: "store_loot"; containerKey?: string }
  /** First aid only: stop the bleeding with what the character has (eating, drinking, clothes and weapons go through `interact`). */
  | { type: "bandage" }
  | { type: "sleep"; bedKey?: string }
  | { type: "wait"; seconds?: number; sit?: boolean }
  /**
   * Any entry of the game's own right-click menu of one item or one square: written as `ref` (the short `#3` of the [现场], resolved
   * here to target / path / fn) or spelled out from `discover_interactions`. `placeAt` / `inputText` / `oven` / `confirm` answer an
   * entry that waits for the mouse, the keyboard or a dialog (bridge 0.6.1).
   */
  | {
      type: "interact";
      target: InteractTarget;
      path: number[];
      fn: string;
      label?: string;
      ref?: string;
      placeAt?: { x: number; y: number; z?: number };
      inputText?: string;
      oven?: OvenPlan;
      confirm?: boolean;
    }
  /** One B42 craft recipe (found with `list_craft_recipes`); `label` is the recipe's display name. */
  | { type: "craft"; recipe: string; keyItemId?: number; label?: string };

export type DagActionType = DagAction["type"];

/** Actions that are an order to the 60 Hz cerebellum (the executor holds a renewed lease for them and gives the hand back when they end). */
export const BODY_ACTION_TYPES: readonly DagActionType[] = ["move_to", "enter_building", "go_room", "go_home", "approach", "head", "combat"];
export const isBodyAction = (action: DagAction): boolean => (BODY_ACTION_TYPES as readonly string[]).includes(action.type);

export const DAG_ACTION_TYPES: readonly DagActionType[] = [
  "enter_building",
  "go_room",
  "go_home",
  "approach",
  "head",
  "move_to",
  "combat",
  "door",
  "climb_window",
  "loot_nearby",
  "store_loot",
  "bandage",
  "sleep",
  "wait",
  "interact",
  "craft",
];

/** One step: what to do, and where to go when a named event happens. `branches` is the filled-in table. */
export interface DagNode {
  id: string;
  label: string;
  action: DagAction;
  /** What the author wrote (`ok` is implicit when omitted). */
  on: Partial<Record<DagEvent, string>>;
  /** Every event → destination; `ask_l2:<action>` means "wake the thinking layer and do this meanwhile". */
  branches: Record<DagEvent, string>;
}

export interface PlanSubmission {
  title: string;
  reason: string;
  defaultWhileThinking: WhileThinkingAction;
  /** What the body does after the last step while the next plan is being written (`DmnAction`; left out = by where it stands). */
  dmn?: string;
  /** A viewer's danmaku answered in passing (`[DANMAKU]` / `[HOST_DANMAKU]` wake-ups only; left out otherwise). The plan itself ignores it: the tool hands it to the screen. */
  danmaku_reply?: { user: string; question: string; reply: string };
  /** `true` presses the content-free "come and take a look" doorbell for the maintainer; the plan itself ignores it (the tool hands it on). */
  ping_maintainer?: boolean;
  /** Sets (or closes, with `done: true`) the main objective of this life as the plan changes stage (`macro_goal`). */
  macro_goal?: { title?: unknown; landmark?: unknown; target_x?: unknown; target_y?: unknown; done?: unknown } | unknown;
  nodes: unknown[];
}

export interface CompiledPlan {
  title: string;
  reason: string;
  defaultWhileThinking: WhileThinkingAction;
  /** null / absent: not written, the executor picks the safe default for indoors / outdoors when the plan ends. */
  dmn?: DmnAction | null;
  nodes: DagNode[];
  /** Human-readable notes about what normalisation changed (empty when the model wrote it exactly). */
  notes: string[];
  /** The main objective this plan wants set (or closed) as it changes stage; applied by the engine after the plan loads. */
  macroGoal?: MacroGoalDraft | null;
}

/** What `submit_plan.macro_goal` may carry: a new main objective, or `done: true` to close the current one. */
export interface MacroGoalDraft {
  title: string;
  landmark?: string | null;
  targetX?: number | null;
  targetY?: number | null;
  done?: boolean;
}

/** `macro_goal` is optional; a title that is missing, too long or reads like engine talk is dropped with a note. */
export function parseMacroGoalSubmission(raw: unknown): { draft?: MacroGoalDraft; note?: string } {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) return { note: "macro_goal 不是对象，已忽略（要写 {title, landmark?, target_x?, target_y?, done?}）" };
  if (raw.done === true) return { draft: { title: "", done: true } };
  const titleRaw = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!titleRaw) return { note: "macro_goal 没有 title，已忽略" };
  if (/[A-Za-z]/.test(titleRaw) || hasDevWords(titleRaw)) return { note: `macro_goal 的 title“${titleRaw}”夹了英文或内部词，已忽略；用大白话写` };
  const title = titleRaw.length > 18 ? titleRaw.slice(0, 18) : titleRaw;
  const landmark = typeof raw.landmark === "string" && raw.landmark.trim() !== "" ? raw.landmark.trim().slice(0, 24) : null;
  const targetX = toNumber(raw.target_x ?? raw.targetX);
  const targetY = toNumber(raw.target_y ?? raw.targetY);
  return {
    draft: { title, landmark, targetX: targetX ?? null, targetY: targetY ?? null },
    ...(title !== titleRaw ? { note: `macro_goal 的 title 超过 18 字，截成“${title}”` } : {}),
  };
}

/** Keys that actually exist in the situation, so a hallucinated one is refused with a reason rather than acted on. */
export interface KnownKeys {
  doors?: readonly string[];
  windows?: readonly string[];
  containers?: readonly string[];
  items?: readonly (string | number)[];
  /** Beds seen around (`bed:` / `obj:` keys). */
  beds?: readonly string[];
  /** `BuildingDef` ids of the buildings the picture names (nearby ones and the ledger's), for `enter_building`. */
  buildings?: readonly string[];
  /** Low fences and climbable windows within 16 tiles that `lure_to_fence` can use; undefined = the bridge could not say. */
  fences?: ReadonlyArray<{ x: number; y: number }>;
  /** Every short `#number` the [现场] shows this turn. */
  interactionRefs?: readonly string[];
  /** The floor the character stands on: the picture lists only this floor, so a key of another floor is not in it and is not a made-up key either. */
  floor?: number;
}

export interface CompileContext {
  knownKeys?: KnownKeys;
  /** What each short `#number` of the [现场] stands for (the picture the thinking layer was last shown). */
  interactions?: InteractionMap;
}

export type CompileResult =
  | { ok: true; plan: CompiledPlan; notes: string[] }
  | { ok: false; error: string; issues: string[]; hint: string };

export const MAX_NODES = 6;
const MAX_LABEL_CHARS = 24;
const MAX_ISSUES = 8;
const ASK_PREFIX = "ask_l2:";
/**
 * Words models reach for when they mean one of the seven while-thinking actions. Mapping them is a normalisation, not a
 * free choice: "flee" is a sprint away, "fight" is a shove, "close the door" is the door action, and so on.
 */
const WHILE_THINKING_ALIASES: Record<string, WhileThinkingAction> = {
  kite: "kite_away",
  retreat: "kite_away",
  back_off: "kite_away",
  backoff: "kite_away",
  keep_distance: "kite_away",
  flee: "kite_sprint",
  run: "kite_sprint",
  run_away: "kite_sprint",
  sprint: "kite_sprint",
  escape: "kite_sprint",
  fight: "shove_or_fight",
  attack: "shove_or_fight",
  shove: "shove_or_fight",
  push: "shove_or_fight",
  close_door: "close_nearest_door",
  shut_door: "close_nearest_door",
  door: "close_nearest_door",
  climb: "climb_escape_window",
  climb_window: "climb_escape_window",
  window: "climb_escape_window",
  bandage: "bandage_now",
  stop_bleeding: "bandage_now",
  dress_wound: "bandage_now",
  hold: "hold_and_finish",
  finish: "hold_and_finish",
  continue: "hold_and_finish",
  keep_doing: "hold_and_finish",
  wait: "stand_still",
  stand: "stand_still",
  stay: "stand_still",
  guard: "stand_still",
  none: "stand_still",
};

/** A while-thinking action, accepting the words a model actually writes. */
function resolveWhileAction(text: string): WhileThinkingAction | null {
  const key = snakeCase(text);
  return WHILE_THINKING_ACTIONS.find((candidate) => candidate === key) ?? WHILE_THINKING_ALIASES[key] ?? null;
}

/** A destination the executor understands: a later step's id, or `ask_l2:<while-thinking action>`. */
export const isAskTarget = (target: string): boolean => target.startsWith(ASK_PREFIX);
export const askTargetAction = (target: string): WhileThinkingAction | null => {
  if (!isAskTarget(target)) return null;
  const action = target.slice(ASK_PREFIX.length) as WhileThinkingAction;
  return WHILE_THINKING_ACTIONS.includes(action) ? action : null;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `10`, `"10"`, `10.0` → 10; anything else → null. Models write coordinates as strings often enough to matter. */
function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "yes" || text === "1") return true;
    if (text === "false" || text === "no" || text === "0") return false;
  }
  return null;
}

const snakeCase = (value: string): string =>
  value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();

/** A short `#3` of the [现场] is how the thinking layer talks to the engine, not something the screen shows. */
const stripRefs = (value: string): string => value.replace(/#\s*\d+/g, " ");

const trimLabel = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = stripRefs(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
};

/** Engine names (a Lua function, a recipe id) that the screen must never show as a step. */
const DEV_WORDS = /(?:^|[^A-Za-z])(?:IS|on)[A-Z][A-Za-z]+|[a-z][A-Z][a-z]|\w\.\w|_\w/;
export const hasDevWords = (text: string): boolean => DEV_WORDS.test(text);

export const DIRECTION_WORDS: Record<Direction8, string> = { N: "北", NE: "东北", E: "东", SE: "东南", S: "南", SW: "西南", W: "西", NW: "西北" };

const DIRECTION_ALIASES: Record<string, Direction8> = {
  north: "N", northeast: "NE", east: "E", southeast: "SE", south: "S", southwest: "SW", west: "W", northwest: "NW",
  北: "N", 东北: "NE", 东: "E", 东南: "SE", 南: "S", 西南: "SW", 西: "W", 西北: "NW",
};

/** A compass direction in whatever way a model writes it (`NE`, `ne`, `north_east`, `东北`); null when it is not one. */
export function normalizeDirection(value: unknown): Direction8 | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const upper = text.toUpperCase();
  if ((DIRECTIONS as readonly string[]).includes(upper)) return upper as Direction8;
  return DIRECTION_ALIASES[text.toLowerCase().replace(/[\s_-]+/g, "")] ?? null;
}

const STANCE_ALIASES: Record<string, CombatStanceName> = {
  clear: "clear_pocket", pocket: "clear_pocket", fight: "clear_pocket", attack: "clear_pocket", melee: "clear_pocket",
  lure: "lure_to_fence", fence: "lure_to_fence", lure_fence: "lure_to_fence",
  hold: "hold_doorway", doorway: "hold_doorway", hold_door: "hold_doorway", door: "hold_doorway",
  peel: "peel_retreat", retreat: "peel_retreat", kite: "peel_retreat", flee: "peel_retreat", disengage: "peel_retreat", run_away: "peel_retreat",
};

/** How a step reads in the viewer's words, used when the author left the label out. */
export function actionLabel(action: DagAction): string {
  if (action.type === "interact" && action.label && hasDevWords(action.label)) return "动手操作一下";
  if (action.type === "craft" && action.label && hasDevWords(action.label)) return "动手制作";
  switch (action.type) {
    case "move_to":
      return "走到指定位置";
    case "enter_building":
      return action.allowWindow ? "进屋（门锁了就翻窗）" : "走进那栋屋子";
    case "go_room":
      return "走到屋里的房间";
    case "go_home":
      return "回安全屋";
    case "approach": {
      const names: Record<ApproachKind, string> = { container: "走到箱子旁", door: "走到门窗旁", fixture: "走到设施旁", bed: "走到床边", point: "走到指定位置" };
      return names[action.target.kind];
    }
    case "head":
      return `向${DIRECTION_WORDS[action.direction]}走`;
    case "combat":
      return COMBAT_LABELS[action.stance];
    case "door": {
      const names: Record<DoorOperation, string> = { open: "开门", close: "关门", lock: "锁门", unlock: "开锁", curtain_close: "拉窗帘", curtain_open: "拉开窗帘" };
      return names[action.op];
    }
    case "climb_window":
      return "翻窗";
    case "loot_nearby":
      return "翻找物资";
    case "store_loot":
      return "把东西放回箱子";
    case "bandage":
      return "包扎伤口";
    case "sleep":
      return "睡觉";
    case "wait":
      return action.sit ? "喘口气回耐力" : "原地等一会";
    case "interact":
      return trimLabel(action.label) ?? "动手操作一下";
    case "craft": {
      const name = trimLabel(action.label);
      return name ? trimLabel(`制作${name}`) ?? "动手制作" : "动手制作";
    }
  }
}

const KNOWN_DOOR_OPS: readonly DoorOperation[] = ["open", "close", "lock", "unlock", "curtain_close", "curtain_open"];
const KEY_PATTERN = /^(door|window|obj|container|floor|vehicle|veh):/i;

interface ActionParse {
  action: DagAction | null;
  issues: string[];
  notes: string[];
}

/**
 * The life-side buttons that were taken out of the plan (route A): wearing, tearing, weapons, eating and drinking, the television.
 * They are the game's own right-click entries now, reached through `interact` with the short `#number` of the [现场]. A plan that
 * still writes one is refused with the way to say it instead.
 */
export const REMOVED_ACTIONS: Readonly<Record<string, string>> = {
  wear_clothing: "穿衣服、戴帽子、背包已经改走 interact：在 [现场] 里找那件东西后面的“#编号 穿上”，写 {\"type\":\"interact\",\"ref\":\"#编号\"}",
  rip_clothing: "撕布条已经改走 interact（或 craft）：[现场] 里衣物后面的“#编号 撕成碎布条”，写 {\"type\":\"interact\",\"ref\":\"#编号\"}；也可以 craft 撕布条配方",
  equip_weapon: "拿武器已经改走 interact：[现场] 里那件武器后面的“#编号 装备/双手持握”，写 {\"type\":\"interact\",\"ref\":\"#编号\"}（combat 开打前会自己拿身上最好的近战）",
  watch_tv: "看电视已经改走 interact：[现场] 电视后面的“#编号 打开/看节目”，写 {\"type\":\"interact\",\"ref\":\"#编号\"}",
  maintain_needs: "吃喝已经改走 interact：[现场] 里食物、水瓶、水槽后面的“#编号 吃/喝水/灌满水瓶”；只剩止血用 {\"type\":\"bandage\"}",
};

/** The short `#3` of the [现场] in whatever way a model writes it (`#3`, `3`, `"# 3"`, 3). */
export function normalizeRef(value: unknown): string | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return `#${value}`;
  if (typeof value !== "string") return null;
  const match = /^\s*#?\s*0*(\d{1,3})\s*$/.exec(value);
  return match ? `#${match[1]}` : null;
}

/** A stove is never a microwave: the owner's rule is no microwave at all. */
const MICROWAVE = /microwave/i;

function parseOven(raw: unknown, at: string): { oven?: OvenPlan; issue?: string } {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) return { issue: `${at}的 oven 要写成对象，例如 {"toggle":true,"temp":200,"timer":30}` };
  const oven: OvenPlan = {};
  const toggle = raw.toggle === undefined ? null : toBoolean(raw.toggle);
  if (raw.toggle !== undefined && toggle === null) return { issue: `${at}的 oven.toggle 只能是 true 或 false` };
  if (toggle !== null) oven.toggle = toggle;
  if (raw.want !== undefined) {
    const want = typeof raw.want === "string" ? raw.want.trim().toLowerCase() : "";
    if (want !== "on" && want !== "off") return { issue: `${at}的 oven.want 只能是 "on"（要开着）或 "off"（要关掉）` };
    oven.want = want;
  }
  if (raw.temp !== undefined) {
    const temp = toNumber(raw.temp);
    if (temp === null || temp < 0 || temp > 300) return { issue: `${at}的 oven.temp 要在 0 到 300 之间` };
    oven.temp = temp;
  }
  if (raw.timer !== undefined) {
    const timer = toNumber(raw.timer);
    if (timer === null || timer < 0 || timer > 120) return { issue: `${at}的 oven.timer 是分钟，要在 0 到 120 之间` };
    oven.timer = timer;
  }
  return { oven };
}

/** Reads one action object leniently: every required field is checked, every numeric/boolean string is converted. */
export function parseAction(raw: unknown, step: number, context: CompileContext = {}): ActionParse {
  const issues: string[] = [];
  const notes: string[] = [];
  const at = `第 ${step} 步`;
  if (typeof raw === "string") {
    return { action: null, issues: [`${at}的 action 必须是一个对象，例如 {"type":"move_to","x":100,"y":100}；只写了“${raw}”`], notes };
  }
  if (!isObject(raw)) return { action: null, issues: [`${at}缺少 action 对象`], notes };
  // tolerate a flat node ({"type":"move_to","x":..}) and a nested {"action":{"type":"..."}}
  const body = isObject(raw.action) ? raw.action : raw;
  const typeText = [body.type, body.kind, body.action].find((value) => typeof value === "string") as string | undefined;
  let type = typeText ? snakeCase(typeText) : "";
  if (!type) return { action: null, issues: [`${at}的 action 缺少 type；可用：${DAG_ACTION_TYPES.join("、")}`], notes };
  const removed = REMOVED_ACTIONS[type];
  if (removed) return { action: null, issues: [`${at}的动作“${typeText}”已经撤掉：${removed}`], notes };
  // The old single-blow fight and the blind run are gone: a model's habit of writing them lands on the cerebellum's stances.
  let aliasStance: CombatStanceName | null = null;
  const typeAlias: Record<string, CombatStanceName> = { fight_nearest: "clear_pocket", fight: "clear_pocket", attack: "clear_pocket", flee: "peel_retreat", run_away: "peel_retreat", retreat: "peel_retreat", kite: "peel_retreat" };
  if (typeAlias[type]) {
    aliasStance = typeAlias[type]!;
    notes.push(`${at}的“${typeText}”按 combat ${aliasStance} 处理（身体由 60Hz 小脑接手）`);
    type = "combat";
  }
  if (!(DAG_ACTION_TYPES as readonly string[]).includes(type)) {
    return { action: null, issues: [`${at}的动作“${typeText}”不认识；可用：${DAG_ACTION_TYPES.join("、")}`], notes };
  }
  const num = (key: string): number | null => (body[key] === undefined || body[key] === null ? null : toNumber(body[key]));
  const bool = (key: string): boolean | null => (body[key] === undefined || body[key] === null ? null : toBoolean(body[key]));
  const str = (key: string): string | null => {
    const value = body[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };

  switch (type as DagActionType) {
    case "move_to": {
      const x = num("x");
      const y = num("y");
      if (x === null || y === null) return { action: null, issues: [`${at}的 move_to 需要 x 和 y（格子坐标，数字）；去建筑、房间、容器、门窗优先用 enter_building / go_room / approach`], notes };
      const action: DagAction = { type: "move_to", x, y };
      const z = num("z");
      if (z !== null) action.z = z;
      const run = bool("run");
      if (run !== null) action.run = run;
      const sneak = bool("sneak");
      if (sneak !== null) action.sneak = sneak;
      const arrivalRadius = num("arrivalRadius");
      if (arrivalRadius !== null) {
        if (arrivalRadius < 0.2 || arrivalRadius > 3) return { action: null, issues: [`${at}的 arrivalRadius 要在 0.2 到 3 之间（米）`], notes };
        action.arrivalRadius = arrivalRadius;
      }
      return { action, issues, notes };
    }
    case "enter_building": {
      const raw = body.buildingDefId ?? body.building_def_id ?? body.buildingId ?? body.building;
      const id = typeof raw === "number" && Number.isFinite(raw) ? String(Math.round(raw)) : typeof raw === "string" ? raw.trim() : "";
      if (!/^\d{1,20}$/.test(id)) return { action: null, issues: [`${at}的 enter_building 需要 buildingDefId（[现场] 周边建筑里“编号 xxx”的那串数字）`], notes };
      const action: DagAction = { type: "enter_building", buildingDefId: id };
      const allowWindow = bool("allowWindow");
      if (allowWindow !== null) action.allowWindow = allowWindow;
      return { action, issues, notes };
    }
    case "go_room": {
      const room = str("room") ?? str("roomName") ?? str("room_name");
      if (!room) return { action: null, issues: [`${at}的 go_room 需要 room（房间名，例如 kitchen、bedroom、livingroom，[现场] 的“本栋”里有）`], notes };
      const action: DagAction = { type: "go_room", room };
      const rawBuilding = body.buildingDefId ?? body.building_def_id;
      const building = typeof rawBuilding === "number" ? String(Math.round(rawBuilding)) : typeof rawBuilding === "string" ? rawBuilding.trim() : "";
      if (building) {
        if (!/^\d{1,20}$/.test(building)) return { action: null, issues: [`${at}的 go_room.buildingDefId 要写 [现场] 里的那串数字`], notes };
        action.buildingDefId = building;
      }
      return { action, issues, notes };
    }
    case "go_home":
      return { action: { type: "go_home" }, issues, notes };
    case "approach": {
      const rawTarget = isObject(body.target) ? body.target : body;
      const kindText = typeof rawTarget.kind === "string" ? snakeCase(rawTarget.kind) : typeof rawTarget.targetKind === "string" ? snakeCase(rawTarget.targetKind) : "";
      const kind = kindText === "window" ? "door" : kindText === "box" || kindText === "chest" ? "container" : kindText;
      if (!(APPROACH_KINDS as readonly string[]).includes(kind)) return { action: null, issues: [`${at}的 approach.target.kind 只能是 ${APPROACH_KINDS.join("、")}；收到“${kindText || "空"}”`], notes };
      const target: ApproachTarget = { kind: kind as ApproachKind };
      const key = typeof rawTarget.key === "string" && rawTarget.key.trim() !== "" ? rawTarget.key.trim() : null;
      if (key) target.key = key;
      const x = toNumber(rawTarget.x);
      const y = toNumber(rawTarget.y);
      if (x !== null) target.x = x;
      if (y !== null) target.y = y;
      const z = toNumber(rawTarget.z);
      if (z !== null) target.z = Math.round(z);
      if (target.kind === "point" && (target.x === undefined || target.y === undefined)) return { action: null, issues: [`${at}的 approach 走到 point 要写 x 和 y`], notes };
      if (target.kind !== "point" && !target.key && (target.x === undefined || target.y === undefined)) {
        return { action: null, issues: [`${at}的 approach 走到 ${target.kind} 要写 key（[现场] 里列出的 key）；设施没有 key 就写它的 x、y`], notes };
      }
      return { action: { type: "approach", target }, issues, notes };
    }
    case "head": {
      const direction = normalizeDirection(body.direction ?? body.dir ?? body.heading);
      if (!direction) return { action: null, issues: [`${at}的 head 需要 direction：${DIRECTIONS.join("、")}（正北是 N，北边就是地图上方）`], notes };
      const action: DagAction = { type: "head", direction };
      const distance = num("distance") ?? num("dist");
      if (distance !== null) {
        if (distance < 1 || distance > 60) return { action: null, issues: [`${at}的 head.distance 要在 1 到 60 米之间`], notes };
        action.distance = distance;
      }
      const run = bool("run");
      if (run !== null) action.run = run;
      return { action, issues, notes };
    }
    case "combat": {
      const stanceText = str("stance") ?? str("posture") ?? aliasStance ?? "clear_pocket";
      const stanceKey = snakeCase(stanceText);
      const stance = COMBAT_STANCES.find((candidate) => candidate === stanceKey) ?? STANCE_ALIASES[stanceKey] ?? null;
      if (!stance) return { action: null, issues: [`${at}的 combat.stance“${stanceText}”不认识；可用：${COMBAT_STANCES.join("、")}`], notes };
      if (stance !== stanceText && !aliasStance) notes.push(`${at}的战术姿态“${stanceText}”按 ${stance} 处理`);
      const action: Extract<DagAction, { type: "combat" }> = { type: "combat", stance };
      if (body.fence !== undefined && body.fence !== null) {
        const fence = isObject(body.fence) ? body.fence : null;
        const fx = fence ? toNumber(fence.x) : null;
        const fy = fence ? toNumber(fence.y) : null;
        // a fence that is not a coordinate is ignored, not refused: the executor picks the nearest usable fence
        if (fx !== null && fy !== null) action.fence = { x: Math.floor(fx), y: Math.floor(fy) };
      }
      const doorKey = str("doorKey") ?? str("door_key");
      if (doorKey) action.doorKey = doorKey;
      if (body.direction !== undefined && body.direction !== null) {
        const direction = normalizeDirection(body.direction);
        if (!direction) return { action: null, issues: [`${at}的 combat.direction 只能是 ${DIRECTIONS.join("、")}`], notes };
        action.direction = direction;
      }
      const maxZombies = num("maxZombies") ?? num("max_zombies");
      if (maxZombies !== null) {
        if (maxZombies < 1 || maxZombies > 8) return { action: null, issues: [`${at}的 combat.maxZombies 要在 1 到 8 之间`], notes };
        action.maxZombies = Math.round(maxZombies);
      }
      const staminaFloor = num("staminaFloor") ?? num("stamina_floor");
      if (staminaFloor !== null) {
        if (staminaFloor < 0 || staminaFloor > 0.9) return { action: null, issues: [`${at}的 combat.staminaFloor 要在 0 到 0.9 之间（耐力比例）`], notes };
        action.staminaFloor = staminaFloor;
      }
      const distance = num("distance");
      if (distance !== null) {
        if (distance < 1 || distance > 40) return { action: null, issues: [`${at}的 combat.distance 要在 1 到 40 米之间（撤离的距离）`], notes };
        action.distance = distance;
      }
      return { action, issues, notes };
    }
    case "door": {
      const key = str("key") ?? str("objectKey") ?? str("object_key");
      if (!key) return { action: null, issues: [`${at}的 door 需要 key（场景里给出的门窗 key，例如 door:front）`], notes };
      const rawOp = str("op") ?? str("operation");
      const op = rawOp ? snakeCase(rawOp) : "";
      if (!(KNOWN_DOOR_OPS as readonly string[]).includes(op)) {
        return { action: null, issues: [`${at}的 door.op 只能是 ${KNOWN_DOOR_OPS.join("、")}；收到“${rawOp ?? "空"}”`], notes };
      }
      const action: DagAction = { type: "door", key, op: op as DoorOperation };
      const side = str("preferSide") ?? str("side");
      if (side) {
        const normalized = snakeCase(side);
        if (normalized !== "inside" && normalized !== "any") return { action: null, issues: [`${at}的 door.preferSide 只能是 inside 或 any`], notes };
        action.preferSide = normalized;
      }
      return { action, issues, notes };
    }
    case "climb_window": {
      const key = str("key") ?? str("objectKey") ?? str("object_key");
      if (!key) return { action: null, issues: [`${at}的 climb_window 需要 key（场景里给出的可翻窗 key）`], notes };
      const into = (str("into") ?? "").toLowerCase();
      if (into !== "" && into !== "inside" && into !== "outside") return { action: null, issues: [`${at}的 climb_window.into 只能是 inside（翻进屋）或 outside（翻出屋）`], notes };
      return { action: { type: "climb_window", key, ...(into === "" ? {} : { into }) }, issues, notes };
    }
    case "loot_nearby": {
      const action: DagAction = { type: "loot_nearby" };
      const containerKey = str("containerKey") ?? str("container_key");
      if (containerKey) action.containerKey = containerKey;
      const takeRaw = body.take;
      if (Array.isArray(takeRaw)) {
        const take: number[] = [];
        for (const entry of takeRaw) {
          const id = toNumber(entry);
          if (id === null) return { action: null, issues: [`${at}的 take 里只有物品编号（数字），收到“${String(entry)}”`], notes };
          take.push(Math.round(id));
        }
        if (take.length > 0) action.take = take;
      } else if (takeRaw !== undefined && takeRaw !== null) {
        const single = toNumber(takeRaw);
        if (single === null) return { action: null, issues: [`${at}的 take 要写成物品编号的数组，例如 [123, 456]`], notes };
        action.take = [Math.round(single)];
      }
      const maxItems = num("maxItems");
      if (maxItems !== null) {
        if (maxItems < 1 || maxItems > 20) return { action: null, issues: [`${at}的 maxItems 要在 1 到 20 之间`], notes };
        action.maxItems = Math.round(maxItems);
      }
      return { action, issues, notes };
    }
    case "store_loot": {
      const action: DagAction = { type: "store_loot" };
      const containerKey = str("containerKey") ?? str("container_key");
      if (containerKey) action.containerKey = containerKey;
      return { action, issues, notes };
    }
    case "bandage": {
      return { action: { type: "bandage" }, issues, notes };
    }
    case "sleep": {
      const action: DagAction = { type: "sleep" };
      const bedKey = str("bedKey") ?? str("key");
      if (bedKey) action.bedKey = bedKey;
      return { action, issues, notes };
    }
    case "wait": {
      const action: DagAction = { type: "wait" };
      const seconds = num("seconds");
      if (seconds !== null) {
        if (seconds < 0.05 || seconds > MAX_WAIT_SECONDS) return { action: null, issues: [`${at}的 wait.seconds 要在 0.05 到 ${MAX_WAIT_SECONDS} 秒之间（出事会自动被打断；别用长 wait 原地挂机，去翻柜、读书、吃喝、换绷带或出门找药）`], notes };
        action.seconds = seconds;
      }
      const sit = bool("sit");
      if (sit !== null) action.sit = sit;
      return { action, issues, notes };
    }
    case "interact": {
      const label = str("label") ?? (typeof body.optionLabel === "string" ? body.optionLabel.trim() : null);
      const feeds: Partial<Extract<DagAction, { type: "interact" }>> = {};
      // what an entry that waits for the mouse, the keyboard or a dialog is handed (bridge 0.6.1)
      const oven = parseOven(body.oven, at);
      if (oven.issue) return { action: null, issues: [oven.issue], notes };
      if (oven.oven) feeds.oven = oven.oven;
      if (body.placeAt !== undefined && body.placeAt !== null) {
        const place = isObject(body.placeAt) ? body.placeAt : null;
        const px = place ? toNumber(place.x) : null;
        const py = place ? toNumber(place.y) : null;
        if (px === null || py === null) return { action: null, issues: [`${at}的 placeAt 要写成 {"x":格子x,"y":格子y,"z":楼层}`], notes };
        const pz = place ? toNumber(place.z) : null;
        feeds.placeAt = pz === null ? { x: Math.floor(px), y: Math.floor(py) } : { x: Math.floor(px), y: Math.floor(py), z: Math.round(pz) };
      }
      if (typeof body.inputText === "string" && body.inputText.trim() !== "") feeds.inputText = body.inputText.trim().slice(0, 60);
      const confirm = bool("confirm");
      if (confirm === true) feeds.confirm = true;

      const refText = body.ref ?? body.interaction;
      if (refText !== undefined && refText !== null) {
        const ref = normalizeRef(refText);
        const known = context.interactions;
        if (!ref) return { action: null, issues: [`${at}的 ref 要照抄 [现场] 里的短编号，例如 "#3"；收到“${String(refText)}”`], notes };
        const entry = known?.get(ref);
        if (!entry) {
          const sample = known && known.size > 0 ? `；这一轮 [现场] 里有：${[...known.keys()].slice(0, 12).join("、")}${known.size > 12 ? " 等" : ""}` : "；这一轮 [现场] 没有列出任何可用的 # 编号（可能在战斗中或没预取），要做的事用 discover_interactions 查，再写 target/path/fn";
          return { action: null, issues: [`${at}的 ref“${ref}”不在 [现场] 里${sample}`], notes };
        }
        if (MICROWAVE.test(entry.fn)) return { action: null, issues: [`${at}的 ${ref} 是微波炉：主人的规则是绝不使用微波炉，换炉灶或烤箱`], notes };
        const action: DagAction = { type: "interact", target: entry.target, path: entry.path, fn: entry.fn, ref };
        const shown = label && !hasDevWords(label) ? label : entry.label;
        action.label = shown;
        if (feeds.oven) action.oven = feeds.oven;
        if (entry.needs === "confirm") action.confirm = true;
        else if (feeds.confirm) action.confirm = true;
        if (entry.needs === "placeAt" && !feeds.placeAt) return { action: null, issues: [`${at}的 ${ref}“${entry.label}”要告诉我放在哪一格：加 placeAt:{"x":格子x,"y":格子y}`], notes };
        if (entry.needs === "inputText" && !feeds.inputText) return { action: null, issues: [`${at}的 ${ref}“${entry.label}”要写一段文字：加 inputText:"…"`], notes };
        if (feeds.placeAt) action.placeAt = feeds.placeAt;
        if (feeds.inputText) action.inputText = feeds.inputText;
        return { action, issues, notes };
      }

      const rawTarget = isObject(body.target) ? body.target : body;
      const itemId = toNumber(rawTarget.itemId ?? rawTarget.item_id);
      const x = toNumber(rawTarget.x);
      const y = toNumber(rawTarget.y);
      let target: InteractTarget;
      if (itemId !== null) target = { kind: "item", itemId: Math.round(itemId) };
      else if (x !== null && y !== null) {
        target = { kind: "world", x: Math.floor(x), y: Math.floor(y) };
        const z = toNumber(rawTarget.z);
        if (z !== null) target.z = Math.round(z);
      } else return { action: null, issues: [`${at}的 interact 先看 [现场] 里有没有现成的短编号，写 {"type":"interact","ref":"#3"}；没有就写 target：{"itemId":物品编号} 或 {"x":格子x,"y":格子y,"z":楼层}（用 discover_interactions 查到的那个）`], notes };
      const rawPath = Array.isArray(body.path) ? body.path : typeof body.path === "string" ? body.path.split(/[\s,./>]+/).filter((part) => part !== "") : null;
      const path = rawPath ? rawPath.map((entry) => toNumber(entry)) : [];
      if (!rawPath || path.length === 0 || path.some((entry) => entry === null || !Number.isInteger(entry) || entry < 1)) {
        return { action: null, issues: [`${at}的 interact.path 要写成正整数数组，照抄 discover_interactions 返回的 path，例如 [2,1]；[现场] 里有 # 编号的直接写 ref`], notes };
      }
      const fn = str("fn") ?? str("expectFn");
      if (!fn) return { action: null, issues: [`${at}的 interact 需要 fn（discover_interactions 返回的那条选项的 fn）`], notes };
      if (MICROWAVE.test(fn)) return { action: null, issues: [`${at}的 interact 是微波炉：主人的规则是绝不使用微波炉，换炉灶或烤箱`], notes };
      const action: DagAction = { type: "interact", target, path: path as number[], fn, ...feeds };
      if (label) action.label = label;
      return { action, issues, notes };
    }
    case "craft": {
      const recipe = str("recipe") ?? str("name");
      if (!recipe) return { action: null, issues: [`${at}的 craft 需要 recipe（list_craft_recipes 返回的 name）`], notes };
      const action: DagAction = { type: "craft", recipe };
      const keyItemId = num("keyItemId");
      if (keyItemId !== null) action.keyItemId = Math.round(keyItemId);
      const label = str("label") ?? str("displayName");
      if (label) action.label = label;
      return { action, issues, notes };
    }
  }
  return { action: null, issues: [`${at}的动作“${type}”不认识；可用：${DAG_ACTION_TYPES.join("、")}`], notes };
}

/** `ask_l2`, `ask_l2:kite_away` and a bare `kite_away` all mean the same thing. */
function normalizeTarget(raw: unknown, step: number, indexOf: (id: string) => number): { target: string | null; issues: string[]; notes: string[] } {
  const issues: string[] = [];
  const notes: string[] = [];
  if (typeof raw !== "string" || raw.trim() === "") return { target: null, issues: [`第 ${step} 步的分支目标必须是非空字符串（后续步骤的 id，或 ask_l2:<空档动作>）`], notes };
  const text = raw.trim();
  const lower = text.toLowerCase();
  if (lower === "ask_l2" || lower === "ask_l2:" || lower === "ask") return { target: null, issues: [], notes: [`第 ${step} 步的 ask_l2 缺少空档动作，按默认处理`] };
  if (lower.startsWith(ASK_PREFIX)) {
    const written = text.slice(ASK_PREFIX.length);
    const resolved = resolveWhileAction(written);
    if (!resolved) {
      return {
        target: null,
        issues: [`第 ${step} 步的 ask_l2 空档动作“${written}”不认识；可用：${WHILE_THINKING_ACTIONS.join("、")}`],
        notes,
      };
    }
    if (written !== resolved) notes.push(`第 ${step} 步的空档动作“${written}”按 ${resolved} 处理`);
    return { target: `${ASK_PREFIX}${resolved}`, issues, notes };
  }
  // a bare while-thinking action is a common shorthand for "think, and do this meanwhile"
  const whileAction = resolveWhileAction(text);
  if (whileAction) return { target: `${ASK_PREFIX}${whileAction}`, issues, notes: [`第 ${step} 步的“${text}”按空档动作处理`] };
  const index = indexOf(text);
  if (index < 0) return { target: null, issues: [`第 ${step} 步指向了不存在的步骤 id“${text}”；只能指向后面的步骤 id 或 ask_l2:<空档动作>`], notes };
  if (index <= step - 1) return { target: null, issues: [`第 ${step} 步的“${text}”在第 ${index + 1} 步，只能往后跳（这张图不允许回头，避免绕圈）`], notes };
  return { target: text, issues, notes };
}

/** The floor an engine key names (`obj:2155,6086,1:2:0` → 1); null for a key that is not shaped like one. */
export function keyFloor(key: string): number | null {
  const match = /^[a-z]+:\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*(-?\d+)/i.exec(key);
  return match ? Number(match[1]) : null;
}

function keyIssue(kind: "门/窗" | "容器" | "物品" | "床", value: string, available: readonly (string | number)[], floor?: number): string | null {
  if (available.length === 0) return null;
  // the picture lists the floor the character stands on: a box or a door of the floor above or below cannot be in it, and a plan that goes up the stairs and then opens it is fine (the step itself says if it is not there)
  const keyOn = keyFloor(value);
  if (floor !== undefined && keyOn !== null && keyOn !== floor) return null;
  const names = available.map((entry) => String(entry));
  if (names.includes(value)) return null;
  const sample = names.slice(0, 8).join("、");
  return `${kind} key“${value}”在现场里不存在；现场可用的：${sample}${names.length > 8 ? " 等" : ""}`;
}

/**
 * Turn whatever the model wrote into a plan the executor can walk, or explain exactly what to fix.
 *
 * The context carries `knownKeys` from the live situation: a key shaped like an engine key (`door:…`, `obj:…`) that is
 * not in that list is a hallucination, not a plan, so the submission is refused with the available keys listed. Keys
 * that do not look like engine keys are left alone (they may name something outside the scanned radius).
 */
/**
 * What an event the plan's author did not write hands over to. It is the plan's `default_while_thinking`, except that a
 * standing fight is never inherited by the events it is the wrong answer to: a plan whose default is `shove_or_fight` and
 * that has no `on.zombie_2plus` used to stand and fight three zombies at a door and die in eight seconds (soak r3, generation
 * 3, a 24-minute life with five kills). Two zombies or fresh bleeding get a short sprint to open the distance; a plan that
 * really wants the fight writes `on.zombie_2plus: "ask_l2:shove_or_fight"` itself and gets it.
 */
export function implicitWhileFor(event: DagEvent, defaultWhileThinking: WhileThinkingAction): WhileThinkingAction {
  // a bleeding character never stands and waits ten seconds for the model while it carries a rag (soak-060: dry-ran to death with cloth in the pocket)
  if (event === "bleeding") return "bandage_now";
  if (event === "zombie_2plus" && defaultWhileThinking === "shove_or_fight") return "kite_sprint";
  return defaultWhileThinking;
}

const EVENT_LABEL_FOR_NOTE: Partial<Record<DagEvent, string>> = { zombie_2plus: "两只以上僵尸贴脸", bleeding: "流血" };
/** What the note says an unwritten exit turned into, in words. */
const IMPLICIT_NOTE: Partial<Record<DagEvent, string>> = { bleeding: "有敷料或碎布就先拉开到 7 格外、再把流血的伤口全包上，没有也不干等" };

/** The longest single `wait`: a longer one is a character sitting out minutes of its life (soak 2026-12-01: pain waits of 120-300 s). */
export const MAX_WAIT_SECONDS = 30;

export function compilePlan(raw: unknown, context: CompileContext = {}): CompileResult {
  const fail = (error: string, issues: string[], hint: string): CompileResult => ({ ok: false, error, issues: issues.slice(0, MAX_ISSUES), hint });
  if (!isObject(raw)) return fail("计划必须是一个对象", ["收到的不是对象"], '把 title、reason、default_while_thinking、nodes 放进一个 JSON 对象里');
  const body = isObject(raw.plan) ? raw.plan : raw;
  const rawNodes = body.nodes;
  if (!Array.isArray(rawNodes)) return fail("缺少 nodes", ["计划里没有 nodes 数组"], "nodes 是一个 1 到 6 项的数组，每项写一步要做的事");
  if (rawNodes.length === 0) return fail("计划是空的", ["nodes 是空数组：至少写一步"], "至少写一步；不确定就写 {\"type\":\"wait\",\"seconds\":3} 原地观望");
  if (rawNodes.length > MAX_NODES) return fail(`一张图最多 ${MAX_NODES} 步`, [`收到 ${rawNodes.length} 步`], "把不重要的步骤删掉，或拆成两张图分开下");

  const notes: string[] = [];
  const issues: string[] = [];
  const ids: string[] = [];
  const actions: (DagAction | null)[] = [];
  const labels: string[] = [];
  const ons: Array<Record<string, unknown>> = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i];
    const step = i + 1;
    if (!isObject(node)) {
      issues.push(`第 ${step} 步不是一个对象`);
      ids.push(`n${step}`);
      actions.push(null);
      labels.push(`第 ${step} 步`);
      ons.push({});
      continue;
    }
    let id = typeof node.id === "string" && node.id.trim() !== "" ? node.id.trim() : typeof node.id === "number" ? String(node.id) : "";
    if (!id) {
      id = `n${step}`;
      notes.push(`第 ${step} 步没有 id，自动补成 ${id}`);
    }
    if (ids.includes(id)) issues.push(`步骤 id“${id}”重复了；每步的 id 必须唯一`);
    ids.push(id);
    const parsed = parseAction(node, step, context);
    issues.push(...parsed.issues);
    notes.push(...parsed.notes);
    actions.push(parsed.action);
    const written = trimLabel(node.label);
    // a menu entry or recipe is named by the game; whatever the author wrote that reads like an engine name (a function, a recipe id) never reaches the screen
    const label = written && parsed.action && (parsed.action.type === "interact" || parsed.action.type === "craft") && hasDevWords(written) ? null : written;
    const shown = label ?? (parsed.action ? actionLabel(parsed.action) : null);
    labels.push(shown ?? `第 ${step} 步`);
    ons.push(isObject(node.on) ? node.on : isObject(node.branches) ? node.branches : {});
  }

  const defaultRaw = body.default_while_thinking ?? body.defaultWhileThinking ?? body.while_thinking;
  let defaultWhileThinking: WhileThinkingAction = "kite_away";
  if (typeof defaultRaw === "string" && defaultRaw.trim() !== "") {
    const written = defaultRaw.trim().replace(new RegExp(`^${ASK_PREFIX}`, "i"), "");
    const match = resolveWhileAction(written);
    if (match) {
      defaultWhileThinking = match;
      if (written !== match) notes.push(`default_while_thinking“${defaultRaw}”按 ${match} 处理`);
    } else notes.push(`default_while_thinking“${defaultRaw}”不认识，按 kite_away 处理`);
  } else {
    notes.push("没有写 default_while_thinking，按 kite_away 处理");
  }

  let dmn: DmnAction | null = null;
  const dmnRaw = body.dmn ?? body.default_mode ?? body.defaultMode;
  if (typeof dmnRaw === "string" && dmnRaw.trim() !== "") {
    const key = snakeCase(dmnRaw);
    const match = DMN_ACTIONS.find((candidate) => candidate === key) ?? DMN_ALIASES[key] ?? null;
    if (match) {
      dmn = match;
      if (match !== key) notes.push(`dmn“${dmnRaw}”按 ${match} 处理`);
    } else notes.push(`dmn“${dmnRaw}”不认识（可用：${DMN_ACTIONS.join("、")}），按所在位置的默认处理`);
  }

  for (let i = 1; i < actions.length; i++) {
    if (actions[i]?.type === "wait" && actions[i - 1]?.type === "wait") issues.push(`第 ${i} 步和第 ${i + 1} 步连续两个 wait：不要连续写多个 wait 干坐，去翻柜、读书、吃喝、换绷带或出门找药`);
  }
  if (issues.length > 0) {
    return fail("有的步骤写法不对", issues, "按 issues 逐条改：动作类型、必填字段、数字格式；改完把整张图重新提交一次");
  }

  const indexOf = (id: string): number => ids.indexOf(id);
  const guardNoted = new Set<DagEvent>();
  const nodes: DagNode[] = [];
  for (let i = 0; i < rawNodes.length; i++) {
    const step = i + 1;
    const on: Partial<Record<DagEvent, string>> = {};
    for (const [rawEvent, rawTarget] of Object.entries(ons[i]!)) {
      const eventKey = snakeCase(rawEvent);
      const event = (DAG_EVENTS as readonly string[]).includes(eventKey) ? (eventKey as DagEvent) : null;
      if (!event) {
        issues.push(`第 ${step} 步的 on 里“${rawEvent}”不是能识别的事件；可用：${DAG_EVENTS.join("、")}`);
        continue;
      }
      if (rawTarget === undefined || rawTarget === null) continue;
      const normalized = normalizeTarget(rawTarget, step, indexOf);
      issues.push(...normalized.issues);
      notes.push(...normalized.notes);
      if (normalized.target) on[event] = normalized.target;
    }
    const branches = {} as Record<DagEvent, string>;
    const next = i + 1 < ids.length ? ids[i + 1]! : `${ASK_PREFIX}stand_still`;
    for (const event of DAG_EVENTS) {
      branches[event] = on[event] ?? (event === "ok" ? next : `${ASK_PREFIX}${implicitWhileFor(event, defaultWhileThinking)}`);
      if (!on[event] && implicitWhileFor(event, defaultWhileThinking) !== defaultWhileThinking && !guardNoted.has(event)) {
        guardNoted.add(event);
        notes.push(
          event === "bleeding"
            ? `没写 bleeding 的出口：身上流血时自动按 ask_l2:bandage_now 处理（${IMPLICIT_NOTE.bleeding}；僵尸贴脸就先拉开再包；流血没止住时 combat 的战斗步骤也会先止血再开打）；想换做法就显式写 on.bleeding`
            : `没写 ${event} 的出口，而 default_while_thinking 是 ${defaultWhileThinking}：${EVENT_LABEL_FOR_NOTE[event] ?? event}时不会原地硬刚，自动按 ask_l2:${implicitWhileFor(event, defaultWhileThinking)} 处理（真想硬刚就显式写 on.${event}: "ask_l2:${defaultWhileThinking}"）`,
        );
      }
    }
    nodes.push({ id: ids[i]!, label: labels[i]!, action: actions[i]!, on, branches });
  }
  if (issues.length > 0) {
    return fail("有的分支指向不对", issues, "分支只能指向后面的步骤 id（不能指自己或更早的步骤）或 ask_l2:<空档动作>；不需要写的分支直接省略");
  }

  // keys that look like engine keys must be real: a made-up door is worse than a refusal
  const known = context.knownKeys ?? {};
  const openings = [...(known.doors ?? []), ...(known.windows ?? [])];
  for (const [i, node] of nodes.entries()) {
    const step = i + 1;
    const action = node.action;
    if ((action.type === "door" || action.type === "climb_window") && KEY_PATTERN.test(action.key)) {
      const problem = keyIssue("门/窗", action.key, openings, known.floor);
      if (problem) issues.push(`第 ${step} 步：${problem}`);
      if (action.type === "climb_window" && (known.doors ?? []).includes(action.key) && !(known.windows ?? []).includes(action.key)) {
        issues.push(`第 ${step} 步：${action.key} 是门不是窗，翻不过去；用现场列出的窗 key`);
      }
    }
    if ((action.type === "loot_nearby" || action.type === "store_loot") && action.containerKey && KEY_PATTERN.test(action.containerKey)) {
      const problem = keyIssue("容器", action.containerKey, known.containers ?? [], known.floor);
      if (problem) issues.push(`第 ${step} 步：${problem}`);
    }
    const itemId = action.type === "loot_nearby" ? action.take?.[0] : undefined;
    if (itemId !== undefined && known.items && known.items.length > 0) {
      const problem = keyIssue("物品", String(itemId), known.items);
      if (problem) issues.push(`第 ${step} 步：${problem}`);
    }
    if (action.type === "approach" && action.target.key && KEY_PATTERN.test(action.target.key)) {
      const pool: Record<ApproachKind, readonly string[] | undefined> = {
        container: known.containers,
        door: [...(known.doors ?? []), ...(known.windows ?? [])],
        bed: known.beds,
        fixture: undefined,
        point: undefined,
      };
      const available = pool[action.target.kind];
      const problem = available ? keyIssue(action.target.kind === "container" ? "容器" : action.target.kind === "door" ? "门/窗" : "床", action.target.key, available, known.floor) : null;
      if (problem) issues.push(`第 ${step} 步：${problem}`);
    }
    if (action.type === "enter_building" && known.buildings && known.buildings.length > 0 && !known.buildings.includes(action.buildingDefId)) {
      issues.push(`第 ${step} 步：建筑 ${action.buildingDefId} 不在 [现场] 的周边建筑里；能进的编号：${known.buildings.slice(0, 8).join("、")}${known.buildings.length > 8 ? " 等" : ""}`);
    }
    if (action.type === "combat" && action.doorKey && KEY_PATTERN.test(action.doorKey)) {
      const problem = keyIssue("门/窗", action.doorKey, openings, known.floor);
      if (problem) issues.push(`第 ${step} 步：${problem}`);
    }
    if (action.type === "combat" && action.stance === "lure_to_fence" && known.fences) {
      if (known.fences.length === 0) issues.push(`第 ${step} 步：现场 16 格内没有能借的矮护栏或可翻窗，lure_to_fence 用不了；空地直接 clear_pocket，尸群大就 peel_retreat`); // a stale or off fence coordinate never refuses the plan: the executor snaps to the nearest usable fence (chooseFence)
    }
  }
  if (issues.length > 0) {
    return fail("有的 key 在现场里不存在", issues, "只引用现场清单里给出的 key / 物品编号；没有合适的就改成不依赖它的做法");
  }

  const title = trimLabel(body.title) ?? "下一步";
  const reason = typeof body.reason === "string" ? stripRefs(body.reason).replace(/\s+/g, " ").trim().slice(0, 120) : "";
  const macro = parseMacroGoalSubmission(body.macro_goal ?? body.macroGoal);
  if (macro.note) notes.push(macro.note);
  return { ok: true, plan: { title, reason, defaultWhileThinking, dmn, nodes, notes, ...(macro.draft ? { macroGoal: macro.draft } : {}) }, notes };
}

// ---- what the screen shows -------------------------------------------------------------------------------------------

export type PlanNodeState = "done" | "current" | "pending" | "skipped";

export interface PlanProgress {
  currentNodeId: string | null;
  states: Record<string, PlanNodeState>;
  /** The event that ended the step being shown (`ok`/`blocked` included). */
  hitEvent: DagEvent | null;
  thinking: boolean;
  whileThinking: WhileThinkingAction | null;
  triggerNote: string | null;
  /** The default-mode action the body is doing right now while the next plan is written. */
  dmn?: DmnAction | null;
}

export interface PlanView {
  title: string;
  reason: string;
  nodes: Array<{ id: string; label: string; state: PlanNodeState }>;
  activeBranches: Array<{ conditionLabel: string; targetLabel: string; isAskL2: boolean; hit: boolean }>;
  thinking: boolean;
  whileThinkingLabel: string | null;
  triggerNote: string | null;
  /** 「顺手整理」「戒备移动」…: what the body does between plans (null when it is not doing one). */
  dmnLabel?: string | null;
  /** The one line the screen shows while the body keeps busy between two plans (顺手整理 · 正在规划下一步). */
  dmnNote?: string | null;
}

/** "先" + what the body does meanwhile, without saying 先 twice (the label of bandage_now already starts with it). */
export const firstLabel = (action: WhileThinkingAction): string => (WHILE_THINKING_LABELS[action].startsWith("先") ? WHILE_THINKING_LABELS[action] : `先${WHILE_THINKING_LABELS[action]}`);

/** The destination in the viewer's words: a later step's label, or what the body does while the thinking layer works. */
function targetLabel(plan: CompiledPlan, target: string): string {
  if (isAskTarget(target)) {
    const action = askTargetAction(target);
    return action ? `${firstLabel(action)}再决定` : "先停一下再决定";
  }
  return plan.nodes.find((node) => node.id === target)?.label ?? "后面的步骤";
}

/** The engine's own English (bridge statuses and reasons) that must never reach the screen. */
const ENGINE_ENGLISH = /pathfinding|tiles? short|aborted_|moved less than|zombie within clearance|reached target|stopped by request|\b(?:failed|timeout|arrived|idle)\b/i;

/**
 * A step's wake note as the viewers may read it: whatever the engine said in English (`failed (pathfinding ended 2.8 tiles
 * short of the target)`) is cut out, the plain Chinese around it stays. An older note that is only engine words becomes null.
 */
export function viewerNote(note: string | null | undefined): string | null {
  if (!note) return null;
  const withoutBrackets = note.replace(/[（(][^（）()]*[）)]/g, (group) => (ENGINE_ENGLISH.test(group) ? "" : group));
  const segments = withoutBrackets
    .replace(/走路结果：[A-Za-z_]+/g, "走路没成")
    .split("；")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && !ENGINE_ENGLISH.test(segment));
  const cleaned = segments.join("；").replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned;
}

/**
 * The snapshot `/overlay` and the control surface draw: the step strip with its states, the branches the current step
 * actually plans for, and whether the character is thinking (with what the body is doing meanwhile). Nothing here says
 * "L1", "L2", "DAG", "node" or "ask_l2" — those are engine words, not player words.
 */
export function planView(plan: CompiledPlan, progress: Partial<PlanProgress> = {}): PlanView {
  const current = progress.currentNodeId ?? null;
  const node = current ? plan.nodes.find((entry) => entry.id === current) ?? null : null;
  const hit = progress.hitEvent ?? null;
  const branches = node
    ? DAG_EVENTS.filter((event) => node.on[event] !== undefined)
        .map((event) => ({ conditionLabel: EVENT_LABELS[event], targetLabel: targetLabel(plan, node.on[event]!), isAskL2: isAskTarget(node.on[event]!), hit: event === hit }))
        .slice(0, 4)
    : [];
  return {
    title: plan.title,
    reason: plan.reason,
    nodes: plan.nodes.map((entry) => ({
      id: entry.id,
      label: entry.label,
      state: progress.states?.[entry.id] ?? (entry.id === current ? "current" : "pending"),
    })),
    activeBranches: branches,
    thinking: progress.thinking === true,
    whileThinkingLabel: progress.whileThinking ? WHILE_THINKING_LABELS[progress.whileThinking] : null,
    triggerNote: viewerNote(progress.triggerNote),
    dmnLabel: progress.dmn ? DMN_LABELS[progress.dmn] : null,
    dmnNote: progress.dmn ? `${DMN_LABELS[progress.dmn]} · 正在规划下一步` : null,
  };
}
