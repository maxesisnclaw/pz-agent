import type { PlayerState } from "./bridge-types";
import type { ActionToast } from "./action-toasts";
import { isSystemChat } from "./chat-filter";
import type { ChangelogView } from "./changelog";
import type { ExploredBuildings } from "./explored";
import type { FeedItem } from "./feed";
import type { GenerationStatus } from "./generations";
import type { EngineStatus } from "./l1-engine";
import { sceneKindFor, type SceneKind } from "./obs-controller";
import type { Policy } from "./policy";
import type { PlanView } from "./plan-dag";
import { metersOf, type ShiftSummary } from "./shift";
import type { TaskKind } from "./skills/context";
import type { CostWindow } from "./token-cost";
import { buildCharacterView } from "./view";
import { weightRatio, zombiesWithin } from "./world";

/**
 * What the two stream pages (`/overlay`, `/standby`) are shown. Everything here is already in the viewer's words:
 * distances in metres, no engine terms, no dotted fragments.
 */

export const STATUS_LABELS = { ai: "AI 操作中", human: "本人接管中" } as const;
export const STANDBY_TITLES = { logout: "已安全退服，暂停挂机", resting: "休息中，等待上线" } as const;
/** `第 3 代已阵亡`: the standby title while a dead generation waits for its respawn countdown. */
export const deadTitle = (generation: number): string => `第 ${generation} 代已阵亡`;

/** Engine terms (`L0`, `L1`, `L2`) never reach a viewer; a leftover separator goes with them. */
export function scrubTerms(text: string): string {
  return text.replace(/\bL[012]\b\s*[:：]?\s*/g, "").replace(/\s+/g, " ").trim();
}

/** The engine's own object keys (`obj:2159,6086,0:2:0`, `corpse:…`, `door:…`…) are never shown: the line says what the thing is (same rule as overlay.js). */
const KEY_THING: Record<string, string> = { obj: "那个箱子", corpse: "那具尸体", door: "那扇门", window: "那扇窗", floor: "地上那堆东西", veh: "那辆车", vehicle: "那辆车" };
const KEY_BODY = "(obj|corpse|door|window|floor|veh|vehicle):-?\\d(?:[\\d,:-]*\\d)?";
const KEY_QUOTE = "[`'\"“”‘’「」『』]?";
const KEY_LEAD = new RegExp(`(?:现场没有|现场找不到|附近(?:\\s*\\d+(?:\\.\\d+)?\\s*[格米]内)?(?:没有|找不到))\\s*${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}\\s*(?:这个|这扇|这张|这具|这辆)?\\s*(?:箱子|柜子|容器|门窗|门|窗|尸体|车)?`, "g");
const KEY_DEMONSTRATIVE = new RegExp(`${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}\\s*(?:这个|这扇|这张|这具|这辆)\\s*(箱子|柜子|容器|门窗|门|窗|尸体|车)`, "g");
const KEY_ANY = new RegExp(`(?:(?<=[\u4e00-\u9fff])\\s*)?${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}`, "g");
export function scrubKeys(text: string): string {
  return text
    .replace(KEY_LEAD, (_m, kind: string) => `找不到${KEY_THING[kind]}`)
    .replace(KEY_DEMONSTRATIVE, (_m, _kind: string, noun: string) => `那${/门$|窗$/.test(noun) ? "扇" : noun === "尸体" ? "具" : noun === "车" ? "辆" : "个"}${noun}`)
    .replace(KEY_ANY, (_m, kind: string) => KEY_THING[kind]!)
    .replace(/\s+/g, " ")
    .trim();
}

/** One tile is about a metre; any "N 格" in a line becomes "N 米", and stray middle dots become commas. */
export function viewerText(text: string): string {
  return scrubKeys(text)
    .replace(/(\d+(?:\.\d+)?)\s*格/g, (_, tiles: string) => `${metersOf(Number(tiles))} 米`)
    .replace(/\s*[·•・]\s*/g, "，")
    .replace(/\s+/g, " ")
    .trim();
}

export interface Vital {
  key: "health" | "satiety" | "hydration" | "endurance" | "pain" | "weight";
  label: string;
  percent: number | null;
  tone: "normal" | "warn";
  /** Weight only: carried and the limit in kg (one decimal), for `7.4 / 上限 12`. */
  value?: number | null;
  max?: number | null;
  /** Pain only: the degree in the viewer's words (`中度` / `剧痛` / `极痛`), shown instead of a percentage. */
  text?: string;
  /** Spelled out next to the value, only when the tone is `warn`. */
  flag: string | null;
}

const LOW = { health: 30, satiety: 20, hydration: 20, endurance: 20 } as const;
export const WEIGHT_NEAR_LIMIT = 0.85;
/** The game's own `pain_blocks_sleep` threshold (0..100): from here the character cannot fall asleep, so the viewer is told. */
export const PAIN_BLOCKS_SLEEP = 25;

/** `中度` from 25, `剧痛` from 50, `极痛` from 75; below the sleep threshold there is nothing to say. */
export function painWord(pain: number): string | null {
  if (!(pain >= PAIN_BLOCKS_SLEEP)) return null;
  return pain >= 75 ? "极痛" : pain >= 50 ? "剧痛" : "中度";
}

export function buildVitals(state: PlayerState | null): Vital[] {
  const pct = (value: number) => Math.max(0, Math.min(100, Math.round(value * 100)));
  const low = (key: keyof typeof LOW, label: string, value: number | null): Vital => {
    const warn = value !== null && value <= LOW[key];
    return { key, label, percent: value, tone: warn ? "warn" : "normal", flag: warn ? "(危急)" : null };
  };
  const ratio = state ? weightRatio(state) : null;
  const heavy = ratio !== null && ratio >= WEIGHT_NEAR_LIMIT;
  const painText = state && typeof state.pain === "number" ? painWord(state.pain) : null;
  const pain: Vital[] = painText ? [{ key: "pain", label: "疼痛", percent: Math.round(state!.pain), tone: "warn", flag: "睡不着", text: painText }] : [];
  return [
    low("health", "生命", state ? pct(state.health) : null),
    low("satiety", "饱食", state ? pct(1 - state.hunger) : null),
    low("hydration", "水分", state ? pct(1 - state.thirst) : null),
    low("endurance", "耐力", state ? pct(state.endurance) : null),
    ...pain,
    { key: "weight", label: "负重", percent: ratio === null ? null : pct(ratio), tone: heavy ? "warn" : "normal", flag: heavy ? "(接近上限)" : null, value: state ? Math.round(state.inventoryWeight * 10) / 10 : null, max: state ? Math.round(state.maxWeight * 10) / 10 : null },
  ];
}

export interface ActionStep {
  label: string;
  state: "done" | "current" | "todo";
}

interface StepTable {
  steps: string[];
  match: Array<[RegExp, number]>;
  fallback: number;
}

const STEP_TABLES: Record<TaskKind, StepTable> = {
  scavenge_neighborhood: { steps: ["出门", "翻箱搜刮", "回家入库"], match: [[/^去 |^走到入口/, 0], [/^翻 /, 1], [/heading back|回安全屋|unload/, 2]], fallback: 0 },
  scavenge_nearby: { steps: ["出门", "翻箱搜刮", "回家入库"], match: [[/searching/, 1], [/heading back|unload/, 2]], fallback: 0 },
  unload_to_base: { steps: ["回到基地", "分类", "放进仓库"], match: [[/walking/, 0], [/unloading/, 2]], fallback: 0 },
  shelter_and_lock: { steps: ["走回安全屋", "锁好门窗", "拉上窗帘"], match: [[/walking/, 0], [/closing/, 1], [/drawing/, 2]], fallback: 0 },
  maintain_needs: { steps: ["拿食物饮水", "吃喝", "处理伤口"], match: [[/fetching|heading home/, 0]], fallback: 1 },
  watch_tv: { steps: ["回安全屋", "打开电视", "看节目", "关电视"], match: [[/回安全屋/, 0], [/打开电视/, 1], [/看节目/, 2], [/关电视/, 3]], fallback: 0 },
  read_book: { steps: ["拿起书", "阅读", "合上书"], match: [[/reading/, 1]], fallback: 0 },
  opportunistic_grab: { steps: ["看到想要的", "拿取", "收进背包"], match: [], fallback: 1 },
  sleep: { steps: ["回安全屋", "关好门窗", "上床睡觉"], match: [[/going home/, 0], [/lying down/, 2]], fallback: 1 },
  fight: { steps: ["选武器", "迎上去", "挥击"], match: [[/equipping/, 0], [/fighting/, 2]], fallback: 1 },
};

export function actionSteps(task: Pick<NonNullable<EngineStatus["task"]>, "kind" | "progress"> | null): ActionStep[] {
  if (!task) return [];
  const table = STEP_TABLES[task.kind];
  if (!table) return [];
  const hit = table.match.find(([pattern]) => pattern.test(task.progress));
  const current = hit ? hit[1] : table.fallback;
  return table.steps.map((label, index) => ({ label, state: index < current ? "done" : index === current ? "current" : "todo" }));
}

export interface TimedLine {
  /** ISO time, shown by the page as the viewer's own `HH:MM`. */
  at: string;
  text: string;
}

export interface ChatLine {
  at: string;
  role: "teammate" | "ai";
  /** `队友 名字` or `AI 角色名`. */
  tag: string;
  text: string;
}

export interface BroadcastView {
  mode: SceneKind;
  header: { name: string | null; statusLabel: string; paused: boolean; gameDay: number | null; clock: string | null; region: string };
  vitals: Vital[];
  action: { label: string; idle: boolean; steps: ActionStep[] };
  decision: TimedLine | null;
  /** `brief` is the one-field form the overlay shows (`周边搜刮 60 米`); `label` the full words. */
  goal: { label: string; brief: string; radiusMeters: number; clearedToday: number };
  /** `text` is the one sentence for the viewer: it never says "no zombies nearby" and "73 around" in the same breath. */
  zombie: { nearestMeters: number | null; indoors: number; around: number; text: string; level: "safe" | "alert"; /** The overlay's one phrase: `最近僵尸 24 米（安全）`. */ brief: string };
  chat: ChatLine[];
  human: { lastBrief: TimedLine | null; lastChat: ChatLine | null };
  /** The plan the character is walking (the step strip, the branches it plans for, what it does while thinking). */
  plan: PlanView | null;
  standby: { kind: "logout" | "resting" | "dead"; title: string; recent: TimedLine[] };
  /** The four evolution columns (champion, cause, adjustment, next question) and this life's own question, in the viewer's words. */
  evolution: { generation: number | null; nextGeneration: number | null; dead: boolean; champion: string | null; cause: string | null; adjustment: string | null; currentExperiment: string | null; nextExperiment: string | null; /** The latest change of the emergency-reaction script (an upgrade after a death, or a rollback). */ reflex: string | null };
  /** Set while a dead generation waits for its respawn: when it died (real time) and why. */
  death: { at: string | null; cause: string | null } | null;
  shift: ShiftSummary;
  /** Model spend of the last 24 h, and which generation is running (with its respawn countdown once dead). */
  cost24h: CostWindow | null;
  generation: GenerationStatus | null;
  /** The danmaku the model answered most recently, null once it has been up for 30 s (or when there is none). */
  danmakuReply: DanmakuReplyView | null;
  /** The version card of the overlay (what changed in this build, a recap of the last one and when the daemon started); null without a changelog file. */
  changelog: ChangelogView | null;
  /** The main objective of this life, as the line under the top-right card shows it; null when there is none. */
  macroGoal: { title: string; distanceText: string | null; urgent?: boolean } | null;
  /** The small actions of the last seconds (`+1 断线钳`), newest first — the bottom-left of the stream. */
  actionToasts: ActionToast[];
}

/** A live-room danmaku the model answered: shown big above the AI card for 30 s, in the viewer's words. `at` is the real time it was written. */
export interface DanmakuReplyView {
  user: string;
  question: string;
  reply: string;
  at: number;
}

const GOAL_LABELS = { scavenge: "搜刮周边民宅", organize: "整理基地仓库", rest: "在家休息恢复" } as const;
const GOAL_SHORT = { scavenge: "周边搜刮", organize: "整理仓库", rest: "在家休息" } as const;

/**
 * One sentence about the zombies, from one set of numbers. `nearestMeters` is the nearest one that matters (a zombie
 * walled off outside the building does not count); `around` is everything the game has loaded around the character.
 */
export function zombieText(zombie: { nearestMeters: number | null; indoors: number; around: number }, outside: boolean | null): string {
  const { nearestMeters, indoors, around } = zombie;
  if (nearestMeters === null) return around > 0 ? `近距无威胁（已加载区 ${around} 只）` : "近距无威胁";
  if (outside !== false) return `最近僵尸 ${nearestMeters} 米（周边 ${around} 只）`;
  return indoors > 0 ? `室内 ${indoors} 只，最近 ${nearestMeters} 米（周边 ${around} 只）` : `室内 0 只，最近屋外 ${nearestMeters} 米（周边 ${around} 只）`;
}

/** From this distance a zombie is an alert, not a bystander; an indoor one always is. */
export const ZOMBIE_ALERT_METERS = 15;

/** `最近僵尸 24 米（安全）`: the one phrase of the overlay's threat field. */
export function zombieBrief(zombie: { nearestMeters: number | null; indoors: number }): { level: "safe" | "alert"; brief: string } {
  if (zombie.nearestMeters === null) return { level: "safe", brief: "近距无僵尸（安全）" };
  const alert = zombie.indoors > 0 || zombie.nearestMeters <= ZOMBIE_ALERT_METERS;
  return { level: alert ? "alert" : "safe", brief: `最近僵尸 ${zombie.nearestMeters} 米（${alert ? "警戒" : "安全"}）` };
}

/** One evolution column as the viewer reads it (no engine terms, metres), or null when the column is empty. */
const shown = (text: string | null | undefined): string | null => (text ? scrubTerms(viewerText(text)) || null : null);

const timeOf = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

const startOfLocalDay = (now: number): number => {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

export function clearedSince(explored: Pick<ExploredBuildings, "list">, sinceMs: number): number {
  return explored.list().filter((record) => record.status === "cleared" && Date.parse(record.updatedAt) >= sinceMs).length;
}

export interface BroadcastInput {
  status: EngineStatus;
  state: PlayerState | null;
  policy: Policy;
  feed: FeedItem[];
  explored: Pick<ExploredBuildings, "list">;
  shift: ShiftSummary;
  /** Rolling 24 h model spend (see `token-cost.ts`); null when the daemon has no ledger. */
  cost24h?: CostWindow | null;
  /** Generation, respawn countdown and the four-column brief. */
  generation?: GenerationStatus | null;
  /** The newest danmaku the model answered (see `DanmakuInbox.currentReply`); dropped here too once it is older than 30 s. */
  danmakuReply?: DanmakuReplyView | null;
  /** The release notes read once at daemon start (see `changelog.ts`). */
  changelog?: ChangelogView | null;
  /** The main objective of this life (see `macro-goal.ts`), already in the viewer's words. */
  macroGoal?: { title: string; distanceText: string | null; urgent?: boolean } | null;
  /** The small actions of the last seconds (see `action-toasts.ts`), newest first. */
  actionToasts?: ActionToast[];
  now?: number;
}

export function buildBroadcast(input: BroadcastInput): BroadcastView {
  const { status, state, policy, feed, shift } = input;
  const now = input.now ?? Date.now();
  const mode = sceneKindFor({ bridgeReachable: status.bridgeReachable, inGame: status.inGame, gameState: status.gameState, loggedOut: status.loggedOut, paused: status.paused, dead: status.dead || input.generation?.dead === true });
  const view = buildCharacterView(status, state, policy);
  const name = view.name ?? shift.lastKnown.name;

  const line = (item: FeedItem): TimedLine => ({ at: item.at, text: scrubTerms(viewerText(item.text)) });
  const assistant = feed.filter((item) => item.kind === "assistant");
  // what was decided before the character last entered the game (a logout reason, say) is not about this session
  const thisSession = assistant.filter((item) => item.id > status.sessionStartFeedId);
  const latest = <T>(items: T[]): T | undefined => items[items.length - 1];

  const pub = feed.filter((item) => item.kind === "pub" && !isSystemChat({ author: item.author ?? "玩家", text: item.text }));
  const chatLine = (item: FeedItem): ChatLine => (item.own
    ? { at: item.at, role: "ai", tag: `AI ${item.author ?? name ?? "角色"}`, text: viewerText(item.text) }
    : { at: item.at, role: "teammate", tag: `队友 ${item.author ?? "玩家"}`, text: viewerText(item.text) });

  const decision = latest(thisSession.filter((item) => item.tag === "decision"));
  const brief = latest(thisSession.filter((item) => item.tag === "task" || item.tag === "decision"));
  const teammateChat = latest(pub.filter((item) => !item.own));

  const zombies = state ? zombiesWithin(state, Number.POSITIVE_INFINITY) : [];
  const nearest = zombies.length > 0 ? Math.min(...zombies.map((zombie) => zombie.distance)) : null;
  const zombieFacts = { nearestMeters: nearest === null ? null : metersOf(nearest), indoors: zombies.filter((zombie) => zombie.sameBuilding === true).length, around: Math.max(state?.zombieCount ?? 0, state?.nearestZombies.length ?? 0) };
  const radiusMeters = metersOf(policy.scavengeRadius);

  // the lines shown after a logout: the last few things done, then why the character left; strictly newest first by real time
  const logout = shift.logout;
  const gen = input.generation ?? null;
  const dead = gen?.dead === true;
  const view4 = gen?.view ?? null;
  const diedAt = dead ? shift.endedAt : null;
  const deathCause = dead ? (view4?.cause ? scrubTerms(viewerText(view4.cause.split("；")[0]!)) : null) : null;
  const closing = logout ? { at: logout.at, text: logout.label } : dead && diedAt ? { at: diedAt, text: `第 ${gen!.generation} 代阵亡${deathCause ? `：${deathCause}` : ""}` } : null;
  const actions = assistant.filter((item) => item.tag === "task" || item.tag === "decision").slice(closing ? -4 : -5).map(line);
  const recent = (closing ? [...actions, closing] : actions)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => timeOf(b.entry.at) - timeOf(a.entry.at) || b.index - a.index)
    .map(({ entry }) => entry);

  return {
    mode,
    header: {
      name,
      statusLabel: status.paused ? STATUS_LABELS.human : STATUS_LABELS.ai,
      paused: status.paused,
      gameDay: view.gameDay,
      clock: view.clock,
      region: viewerText(view.region),
    },
    vitals: buildVitals(state),
    action: { label: view.action, idle: status.task === null, steps: actionSteps(status.task) },
    decision: decision ? line(decision) : null,
    goal: { label: GOAL_LABELS[policy.focus], brief: policy.focus === "scavenge" ? `${GOAL_SHORT.scavenge} ${radiusMeters} 米` : GOAL_SHORT[policy.focus], radiusMeters, clearedToday: clearedSince(input.explored, startOfLocalDay(now)) },
    zombie: { ...zombieFacts, text: zombieText(zombieFacts, state ? state.isOutside : null), ...zombieBrief(zombieFacts) },
    chat: pub.slice(-2).map(chatLine),
    human: { lastBrief: brief ? line(brief) : null, lastChat: teammateChat ? chatLine(teammateChat) : null },
    plan: status.plan ?? null,
    standby: dead ? { kind: "dead", title: deadTitle(gen!.generation), recent } : { kind: logout ? "logout" : "resting", title: logout ? STANDBY_TITLES.logout : STANDBY_TITLES.resting, recent },
    evolution: {
      generation: gen ? gen.generation : null,
      nextGeneration: gen ? gen.generation + 1 : null,
      dead,
      champion: shown(view4?.champion),
      cause: shown(view4?.cause),
      adjustment: shown(view4?.adjustment),
      currentExperiment: shown(view4?.currentExperiment),
      nextExperiment: shown(view4?.nextExperiment),
      reflex: shown(view4?.reflex),
    },
    death: dead ? { at: diedAt, cause: deathCause } : null,
    shift,
    cost24h: input.cost24h ?? null,
    generation: input.generation ?? null,
    danmakuReply: shownReply(input.danmakuReply ?? null, now),
    changelog: input.changelog ?? null,
    macroGoal: input.macroGoal ?? null,
    actionToasts: input.actionToasts ?? [],
  };
}

/** The reply card's text in the viewer's words (no engine terms, metres), or null once it is older than 30 s. */
export const DANMAKU_REPLY_SHOWN_MS = 30_000;
function shownReply(reply: DanmakuReplyView | null, now: number): DanmakuReplyView | null {
  if (!reply || now - reply.at > DANMAKU_REPLY_SHOWN_MS) return null;
  const words = scrubTerms(viewerText(reply.reply));
  return words ? { user: reply.user, question: reply.question, reply: words, at: reply.at } : null;
}
