import { ActionToastLog, HELICOPTER_TOAST, killToast, type ActionToast } from "./action-toasts";
import { BridgeError } from "./bridge-client";
import type { BridgeApi, BridgeHealth, ChatMessage, PlayerState } from "./bridge-types";
import { briefTaskEnd, briefTaskStart } from "./briefs";
import { ChatDeduper, isSystemChat } from "./chat-filter";
import type { EventKind, EventQueue } from "./events";
import { ExploredBuildings } from "./explored";
import { FeedLog } from "./feed";
import type { TelemetrySample } from "./generations";
import { evaluateIntent, type GuardVerdict, type Intent, type RejectReason } from "./guard";
import { DagExecutor, type PlanWake } from "./dag-executor";
import type { MapLedger } from "./map-ledger";
import type { Landmark } from "./landmarks";
import { macroArrived, macroGoalView, recommendMacroGoal, type MacroGoal, type MacroGoalPort, type MacroGoalView } from "./macro-goal";
import { AbortedError, CooldownLedger, silentLog, systemClock, type Clock, type LogFn } from "./infra";
import { describeOpportunity, describeSpot, OpportunisticScanner } from "./opportunistic";
import { compilePlan, DMN_LABELS, EVENT_LABELS, type CompiledPlan, type InteractionRef, type MacroGoalDraft, type PlanView, type WhileThinkingAction } from "./plan-dag";
import { plainWords } from "./plain";
import { activeCurfew, type CurfewWindow, type Policy, type PolicyStore } from "./policy";
import { safehouseFromState, scanStorage } from "./safehouse";
import { ShiftTracker } from "./shift";
import { readSituation, type Situation } from "./situation";
import { sneakDecision } from "./sneak";
import { checkAborted, transferItem, type SkillContext, type SkillResult, type TaskKind } from "./skills/context";
import { assessNeeds, maintainNeeds } from "./skills/needs";
import { scavengeNeighborhood } from "./skills/neighborhood";
import { readBook } from "./skills/read";
import { scavengeNearby } from "./skills/scavenge";
import { shelterAndLock } from "./skills/shelter";
import { shouldSleep, sleepAtHome } from "./skills/sleep";
import { tvDue, watchTv } from "./skills/tv";
import { unloadToBase } from "./skills/unload";
import { bleedingParts, compactState, inSafehouse, round, zombiesWithin, type CompactState } from "./world";

export type TaskOrigin = "l0" | "l2" | "control";

/** Escape beats a fight beats housekeeping beats the TV beats L2 errands: a higher number preempts a lower one. */
const PRIORITY: Record<TaskKind, number> = { shelter_and_lock: 100, fight: 90, maintain_needs: 60, sleep: 50, watch_tv: 30, scavenge_nearby: 20, scavenge_neighborhood: 20, unload_to_base: 20, read_book: 20, opportunistic_grab: 10 };

/** Telemetry kept for the death report: ~70 s of ticks. */
const TELEMETRY_LIMIT = 200;

export interface EngineOptions {
  tickMs: number;
  /** Poll interval skills use while waiting for game actions. */
  skillPollMs: number;
  chatPollMs: number;
  ambientScanMs: number;
  /** How often a running plan step re-reads the situation for live events (bleeding, a zombie on the character, …). */
  planPollMs: number;
  /** Lease timing of the 60 Hz cerebellum orders (production: 12 s lease renewed every 4 s); tests shorten it. */
  body?: Partial<import("./body").BodyTiming>;
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = { tickMs: 350, skillPollMs: 200, chatPollMs: 1000, ambientScanMs: 4000, planPollMs: 250 };
/** With no plan running and no wake pending, the thinking layer is nudged at most this often. */
const IDLE_WAKE_MS = 60_000;

export interface EngineDeps {
  bridge: BridgeApi;
  policy: PolicyStore;
  events: EventQueue;
  clock?: Clock;
  log?: LogFn;
  options?: Partial<EngineOptions>;
  /** Action/chat feed shown on the control surface; the engine makes its own when none is given. */
  feed?: FeedLog;
  /** Neighbourhood ledger; in-memory when none is given. */
  explored?: ExploredBuildings;
  /** The map ledger of the current life (entered, searched out, locked, clues, what the safehouse holds); optional. */
  ledger?: MapLedger;
  /** Shift statistics for the stream pages; the engine makes its own (reading `explored`) when none is given. */
  shift?: ShiftTracker;
  /** Called once per death with the generation's final numbers, the last minute of telemetry and the recent actions. */
  onDeath?: (facts: DeathFacts) => void | Promise<void>;
  /** Every plan step that finished (the daemon's unattended anomaly watch); optional. */
  onPlanNode?: (end: import("./dag-executor").PlanNodeEnd) => void;
  /** The 4 Hz script engine the plan executor runs (reflex / dmn); an in-memory one on the factory script when none is given. */
  reflex?: import("./reflex-script/runtime").ReflexRuntime;
  /** The main objective of this life (`macro-goal.ts`): read, written and closed through this port (the daemon backs it with `generations.json`). */
  macro?: MacroGoalPort;
  /** The town around the safehouse (`landmarks.ts`), read once by the daemon; empty = the main objective never leaves the house. */
  landmarks?: readonly Landmark[];
}

/** Everything the death report (and the L2 autopsy on top of it) is written from. */
export interface DeathFacts {
  name: string | null;
  /** Time in the game during this life. */
  aliveMs: number;
  gameDays: number;
  zombieKills: number;
  clearedHouses: number;
  storedItems: number;
  /** Short factual cause built from the last telemetry: what was around the character when it stopped. */
  cause: string;
  telemetry: TelemetrySample[];
  /** The last decisions and task lines, oldest first. */
  actions: string[];
  multiplayer: boolean;
}

export interface TaskSummary {
  id: number;
  kind: TaskKind;
  origin: TaskOrigin;
  status: "running" | SkillResult["status"];
  progress: string;
  startedAt: number;
  finishedAt?: number;
  summary?: string;
}

interface TaskRecord extends TaskSummary {
  priority: number;
  args: unknown;
  abort: AbortController;
  settled: Promise<SkillResult>;
  abortReason?: string;
}

export type IntentResult =
  | { accepted: true; taskId: number; kind: TaskKind; stateSeq: number; staleBy: number }
  | { accepted: false; reason: RejectReason; message: string; liveState?: CompactState; stateSeq: number; staleBy: number; currentTask?: TaskSummary };

export interface EngineStatus {
  online: boolean;
  /** Whether the last health request got an answer; `gameState` and `inGame` are only as fresh as that answer. */
  bridgeReachable: boolean;
  inGame: boolean;
  gameState: string;
  /** On a server (`GameClient.client`, bridge 0.5.0): changes the death rule and the chat polling. */
  multiplayer: boolean;
  /** The character is dead; the next generation is the respawn controller's business. */
  dead: boolean;
  /** The game's own `playerDead` reading from the last health answer (true from the moment of death until the session is torn down). */
  playerDead: boolean;
  paused: boolean;
  loggedOut: boolean;
  stateSeq: number;
  curfew: CurfewWindow | null;
  lockedInSafehouse: boolean;
  /** Feed id that was the newest when the character last entered the game; older decision lines belong to an earlier session. */
  sessionStartFeedId: number;
  task: TaskSummary | null;
  recentTasks: TaskSummary[];
  ledger: ReturnType<CooldownLedger["snapshot"]>;
  character: CompactState | null;
  lastReflex: string | null;
  /** The plan being walked, as the screen shows it (single player: the only thing that moves the character). */
  plan: PlanView | null;
  /** The main objective of this life, as the right-top card shows it (null when there is none). */
  macroGoal: MacroGoalView | null;
  /** The small actions of the last seconds (`+1 断线钳`, `关上大门`), newest first — the bottom-left of the stream. */
  actionToasts: ActionToast[];
}

const NOT_AN_ESCAPE = (kind: TaskKind) => kind !== "shelter_and_lock" && kind !== "fight";

export class L1Engine {
  readonly ledger: CooldownLedger;
  readonly scanner: OpportunisticScanner;
  readonly feed: FeedLog;
  readonly explored: ExploredBuildings;
  readonly shift: ShiftTracker;
  /** Single player: the whole of "what the character does". Nothing else may move it there. */
  readonly dag: DagExecutor;
  /** The small actions of the last seconds (`+1 断线钳`, `关上大门`): the plan executor writes it, the stream reads it. */
  readonly toasts: ActionToastLog;
  /** The town around the safehouse, read once when the daemon starts (`landmarks.ts`); empty is a life with no map. */
  readonly landmarks: readonly Landmark[];
  private readonly macroPort: MacroGoalPort | null;
  /** The objective a helicopter interrupted, put back when it leaves. */
  private macroPrior: MacroGoal | null = null;
  /** Kills as of the last tick (null until the first look): the edge is the `击杀僵尸` line. */
  private lastKills: number | null = null;
  private lastHelicopter = false;
  private readonly tvDone = new Set<string>();
  private readonly changeListeners = new Set<() => void>();
  private lastChangeKey = "";
  private bridgeReachable = false;
  private readonly bridge: BridgeApi;
  private readonly policyStore: PolicyStore;
  private readonly events: EventQueue;
  private readonly clock: Clock;
  private readonly log: LogFn;
  private readonly options: EngineOptions;
  private readonly deps: EngineDeps;

  private snapshot: { state: PlayerState; health: BridgeHealth; at: number } | null = null;
  private lastHealth: BridgeHealth | null = null;
  private online = false;
  private paused = false;
  private loggedOut = false;
  private lockedInSafehouse = false;
  private task: TaskRecord | null = null;
  private startChain: Promise<unknown> = Promise.resolve();
  private readonly recent: TaskSummary[] = [];
  private nextTaskId = 1;
  private running = false;
  private ticking = false;
  private loopDone: Promise<void> | null = null;
  private lastChatSeq: number | null = null;
  private lastChatPoll = 0;
  private lastAmbientScan = 0;
  private lastReflex: string | null = null;
  /** When the "no plan running" nudge was last raised (single player). */
  private lastPlanWakeAt = 0;
  private noSafehouseAlertedFor: string | null = null;
  private shelterEscalated = false;
  private readonly chatDeduper = new ChatDeduper();
  private sessionStartFeedId = 0;
  private guideHandled = false;
  private dead = false;
  private multiplayer = true;
  private telemetry: TelemetrySample[] = [];

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.bridge = deps.bridge;
    this.policyStore = deps.policy;
    this.events = deps.events;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? silentLog;
    this.options = { ...DEFAULT_ENGINE_OPTIONS, ...deps.options };
    this.toasts = new ActionToastLog(() => this.clock.now());
    this.landmarks = deps.landmarks ?? [];
    this.macroPort = deps.macro ?? null;
    this.ledger = new CooldownLedger(() => this.clock.now(), 20_000, 10 * 60_000);
    this.scanner = new OpportunisticScanner(() => this.policyStore.get());
    this.feed = deps.feed ?? new FeedLog();
    this.explored = deps.explored ?? new ExploredBuildings(null);
    this.shift = deps.shift ?? new ShiftTracker(this.explored, () => this.clock.now());
    this.dag = new DagExecutor({
      bridge: this.bridge,
      clock: this.clock,
      log: this.log,
      pollMs: this.options.planPollMs,
      onAskL2: (wake) => this.onPlanWake(wake),
      onKill: (kind) => this.shift.recordKill(kind),
      inSafehouse: (state) => inSafehouse(state, this.policyStore.get().safehouse),
      safehouse: () => this.policyStore.get().safehouse,
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
      ...(this.options.body ? { body: this.options.body } : {}),
      ...(deps.reflex ? { reflex: deps.reflex } : {}),
      onNote: (text) => this.feed.push("assistant", text, { tag: "task" }),
      onPlanNode: (end) => this.deps.onPlanNode?.(end),
      onToast: (text, kind) => this.toasts.push(text, kind),
    });
  }

  /**
   * Called whenever what the stream cares about changes: the bridge answers or stops answering, the game state, pause,
   * safe logout. The listener must not throw and must not block.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange(): void {
    const key = [this.bridgeReachable, this.lastHealth?.inGame, this.lastHealth?.gameState, this.paused, this.loggedOut, this.online, this.dead, this.lastHealth?.playerDead === true].join("|");
    if (key === this.lastChangeKey) return;
    this.lastChangeKey = key;
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        this.log("change_listener_failed", { error: (error as Error).message });
      }
    }
  }

  // ---- lifecycle -------------------------------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopDone = (async () => {
      while (this.running) {
        await this.tick();
        try {
          await this.clock.sleep(this.options.tickMs);
        } catch {
          return;
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.task) await this.abortTask("engine stopping");
    await this.loopDone;
  }

  // ---- observation -----------------------------------------------------------------------------------------------

  get stateSeq(): number {
    return this.lastHealth?.stateSeq ?? 0;
  }

  latestState(): PlayerState | null {
    return this.snapshot?.state ?? null;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get isOnline(): boolean {
    return this.online;
  }

  /** Why the character cannot be acted on right now, or null when it can. */
  actionBlock(): string | null {
    if (this.paused) return "AI control is paused";
    if (this.loggedOut) return "the character has logged out";
    if (!this.online) return "the game is not in a playable session";
    return null;
  }

  status(): EngineStatus {
    const state = this.snapshot?.state ?? null;
    const policy = this.policyStore.get();
    return {
      online: this.online,
      bridgeReachable: this.bridgeReachable,
      inGame: this.bridgeReachable && this.lastHealth?.inGame === true,
      gameState: this.lastHealth?.gameState ?? "unknown",
      multiplayer: this.multiplayer,
      dead: this.dead,
      playerDead: this.lastHealth?.playerDead === true,
      paused: this.paused,
      loggedOut: this.loggedOut,
      stateSeq: this.stateSeq,
      curfew: state ? activeCurfew(policy, state.timeOfDay) : null,
      lockedInSafehouse: this.lockedInSafehouse,
      sessionStartFeedId: this.sessionStartFeedId,
      task: this.task?.status === "running" ? this.summarize(this.task) : null,
      recentTasks: [...this.recent],
      ledger: this.ledger.snapshot(),
      character: state ? compactState(state, policy) : null,
      lastReflex: this.lastReflex,
      plan: this.dag.planView,
      macroGoal: macroGoalView(this.macroPort?.get() ?? null, state),
      actionToasts: this.toasts.view(this.clock.now()),
    };
  }

  /** The plan's own view (also part of {@link status}); null when nothing is being walked. */
  planView(): PlanView | null {
    return this.dag.planView;
  }

  /**
   * The compact picture handed to L2 with every wake-up: vitals, wounds, weapon reach, clothing gaps, zombies split by
   * reachability, the exact keys of the openings/boxes/beds around, and where the last plan stopped.
   */
  async situation(radius = 10, options: { prefetch?: boolean } = {}): Promise<Situation> {
    return readSituation(this.bridge, {
      safehouse: this.policyStore.get().safehouse,
      radius,
      plan: this.dag.currentPlan,
      progress: this.dag.progress(),
      prefetch: options.prefetch,
      ledger: this.deps.ledger ?? null,
      landmarks: this.landmarks,
      macroGoal: this.macroPort?.get() ?? null,
    });
  }

  /**
   * What each short `#number` of the picture L2 was last shown stands for. A plan is compiled against THIS table, not against a
   * fresh read: the numbers it writes are the numbers it saw.
   */
  private shownInteractions: Map<string, InteractionRef> = new Map();

  /**
   * The same picture as text, for the event batch L2 is woken with. This is the one read that also reads the game's own menus
   * (safe state only) and hands out the short numbers; what it cost goes to the log.
   */
  async situationText(): Promise<string> {
    const situation = await this.situation(10);
    this.shownInteractions = situation.interactions;
    const stats = situation.prefetch;
    this.log("situation_prefetch", { skipped: stats.skipped, ms: stats.ms, calls: stats.calls, failures: stats.failures, menuMsTotal: Math.round(stats.menuMsTotal * 100) / 100, menuMsMax: stats.menuMsMax, itemClasses: stats.itemClasses, fixtures: stats.fixtures, recipes: stats.recipes, refs: stats.refs, truncated: stats.truncated });
    return situation.text;
  }

  /** `inspect_surroundings`: a read-only, wider look around (buildings, containers, openings, beds) for a plan in doubt. */
  async inspectSurroundings(radius = 18): Promise<Record<string, unknown>> {
    const situation = await this.situation(Math.max(4, Math.min(24, radius)));
    const raw = situation.raw;
    const state = raw.state;
    return {
      position: state ? { x: Math.round(state.x * 10) / 10, y: Math.round(state.y * 10) / 10, z: state.z, outside: state.isOutside, room: state.roomName } : null,
      zombies: situation.zombies,
      doors: raw.doors.slice(0, 12).map((door) => ({ key: door.objectKey, type: door.type, open: door.open, locked: door.locked, barricaded: door.barricaded, climbable: door.climbable ?? null, curtain: door.hasCurtain ? (door.curtainOpen ? "open" : "closed") : null, distance: Math.round(door.distance * 10) / 10, inside: !!door.insideSquare })),
      containers: raw.containers.slice(0, 10).map((container) => ({ key: container.containerKey, type: container.type, distance: Math.round(container.distance * 10) / 10, count: container.items.length, items: container.items.slice(0, 8).map((item) => ({ id: item.id, name: item.name, type: item.fullType })) })),
      beds: raw.beds.slice(0, 5).map((bed) => ({ key: bed.objectKey, type: bed.bedType, inside: bed.inside, distance: Math.round(bed.distance * 10) / 10 })),
      buildings: raw.buildings.slice(0, 6),
      tvs: raw.tvs.slice(0, 3).map((tv) => ({ key: tv.objectKey, distance: Math.round(tv.distance * 10) / 10, powered: tv.powered, on: tv.on })),
      knownKeys: situation.knownKeys,
    };
  }

  /**
   * `submit_plan`: the one way a plan reaches the body. Compiled and validated against the live situation (real keys
   * only), then handed to the executor — which stops whatever it was doing and starts the first step at once.
   */
  async submitPlan(raw: unknown): Promise<{ ok: true; plan: PlanView; notes: string[] } | { ok: false; error: string; issues: string[]; hint: string }> {
    const blocked = this.actionBlock();
    if (blocked) return { ok: false, error: "not_now", issues: [blocked], hint: "等能控制角色时再下计划" };
    if (this.multiplayer) return { ok: false, error: "singleplayer_only", issues: ["这张计划只在单人持久生存里执行；联机服由本地规则（回屋、吃喝、看电视）和聊天工具处理"], hint: "联机模式不用交图" };
    let situation: Situation;
    try {
      // a look only: the numbers a plan writes are the ones in the picture L2 saw, not a new set
      situation = await this.situation(10, { prefetch: false });
    } catch (error) {
      return { ok: false, error: "no_situation", issues: [(error as Error).message], hint: "现场读不到，稍后再试" };
    }
    const compiled = compilePlan(raw, { knownKeys: { ...situation.knownKeys, interactionRefs: [...this.shownInteractions.keys()] }, interactions: this.shownInteractions });
    if (!compiled.ok) {
      this.log("plan_rejected", { error: compiled.error, issues: compiled.issues });
      return compiled;
    }
    // A plan takes over at once, whatever the body was doing (a step, or the default-mode action while this plan was written).
    this.dag.load(compiled.plan);
    this.applyMacroGoalDraft(compiled.plan.macroGoal ?? null);
    // The plan that was just handed in answers every plan wake-up still waiting in the queue (a step that came back "blocked"
    // while the model was thinking): left there they start a fresh run on a plan that is already gone, and that run's answer
    // cuts the new plan after a few milliseconds. Chat, directives and the L0 reports stay.
    const stale = this.events.dropKinds("PLAN");
    if (stale > 0) this.log("plan_stale_wakes_dropped", { count: stale });
    this.feed.push("assistant", `按图做事：${compiled.plan.title}`, { tag: "task" });
    // the model's run ends at submit_plan (no closing sentence any more): its one-line reason is the decision the
    // overlay and the owner's feed show
    if (compiled.plan.reason) this.feed.push("assistant", plainWords(compiled.plan.reason), { tag: "decision" });
    this.log("plan_accepted", { title: compiled.plan.title, nodes: compiled.plan.nodes.length });
    return { ok: true, plan: this.dag.planView!, notes: compiled.notes };
  }

  /** Stop walking the current plan (the next plan starts from scratch). */
  async cancelPlan(reason = "cancelled"): Promise<void> {
    await this.dag.stop(reason);
  }

  /** Wakes L2 with the stop point, the event and what the body is doing meanwhile. The situation rides along. */
  private onPlanWake(wake: PlanWake): void {
    const whileLabel = wake.dmn ? "身体先顺手（新图一到就停）" : wake.whileThinking === "hold_and_finish" ? "先做完手头这件事" : "先换成应急动作";
    // the note already names the event; repeating it in brackets read as "（被挡住）（被挡住）" in every wake
    const label = EVENT_LABELS[wake.event];
    const shown = wake.note.includes(label) ? wake.note : `${wake.note}（${label}）`;
    const text = `${shown}；${whileLabel}，你重新安排一下`;
    this.pushEvent("PLAN", text, `plan:${wake.nodeId}:${wake.event}`);
  }

  /** A fresh, read-only picture for the `get_world_snapshot` tool. */
  async worldSnapshot() {
    const [state, inventory, containers, doors] = await Promise.all([this.bridge.state(), this.bridge.inventory(), this.bridge.containers(6), this.bridge.doors(6)]);
    const policy = this.policyStore.get();
    return {
      stateSeq: this.stateSeq,
      character: compactState(state, policy),
      injuries: state.injuries.filter((injury) => injury.bleeding || injury.scratched || injury.cut || injury.deepWounded || injury.bitten || injury.burnt).map((injury) => ({ part: injury.part, bleeding: !!injury.bleeding, bandaged: !!injury.bandaged })),
      inventory: inventory.items.filter((item) => !item.equipped || item.food || item.book).map((item) => ({ id: item.id, name: item.name, type: item.fullType, weight: item.weight, in: item.container })),
      equippedCount: inventory.items.filter((item) => item.equipped).length,
      containers: containers.containers.map((container) => ({
        key: container.containerKey,
        type: container.type,
        distance: container.distance,
        items: container.itemCount,
        sample: container.items.slice(0, 12).map((item) => item.name),
        pending: container.itemsPending,
      })),
      doors: doors.doors.map((door) => ({ key: door.objectKey, type: door.type, open: door.open, locked: door.locked, exterior: door.exterior, curtainOpen: door.hasCurtain ? door.curtainOpen : null })),
      task: this.task?.status === "running" ? this.summarize(this.task) : null,
      lockedInSafehouse: this.lockedInSafehouse,
      paused: this.paused,
      strategy: { focus: policy.focus, scavengeRadius: policy.scavengeRadius, curfew: policy.curfew, tvSchedule: policy.tvSchedule, noSmashGlass: policy.noSmashGlass, locks: policy.locks, wishlist: policy.wishlist },
      neighborhood: this.explored.summary(),
    };
  }

  // ---- control ---------------------------------------------------------------------------------------------------

  async pause(): Promise<void> {
    if (this.paused) return;
    this.paused = true;
    this.emitChange();
    await this.dag.stop("paused by control");
    if (this.task) await this.abortTask("paused by control");
    else await this.bridge.stop().catch(() => undefined);
    this.log("paused");
  }

  resume(): void {
    this.paused = false;
    // the plan was stopped on pause: the next tick nudges for a fresh one from the live picture
    this.lastPlanWakeAt = 0;
    this.emitChange();
    this.log("resumed");
  }

  /** Leave the server through the game's own exit path. Everything running is stopped first. */
  async safeLogout(reason: string): Promise<{ ok: boolean; finalState: string; error?: string }> {
    this.log("safe_logout_requested", { reason });
    this.loggedOut = true;
    this.shift.recordLogout(reason);
    this.emitChange(); // the stream cuts to the standby screen before the game starts tearing the session down
    await this.dag.stop(`safe_logout: ${reason}`);
    if (this.task) await this.abortTask(`safe_logout: ${reason}`);
    await this.bridge.stop().catch(() => undefined);
    try {
      await this.bridge.safeLogout();
    } catch (error) {
      return { ok: false, finalState: this.lastHealth?.gameState ?? "unknown", error: (error as Error).message };
    }
    const deadline = this.clock.now() + 45_000;
    let health: BridgeHealth | null = null;
    while (this.clock.now() < deadline) {
      health = await this.bridge.health().catch(() => null);
      if (health && health.gameState === "MainScreenState") break;
      await this.clock.sleep(400);
    }
    if (health) {
      this.lastHealth = health;
      this.bridgeReachable = true;
    }
    this.setOnline(false, "safe logout");
    this.emitChange();
    this.pushEvent("L0", `safe_logout done (${reason}); game state ${health?.gameState ?? "unknown"}`, "l0:logout");
    return { ok: health?.gameState === "MainScreenState", finalState: health?.gameState ?? "unknown" };
  }

  // ---- Guarded Intent --------------------------------------------------------------------------------------------

  /**
   * L2 → L1 order entry. The ticket is checked against a fresh /state taken now; a refused order comes back with that
   * live picture so L2 can re-plan from facts instead of from its stale view.
   */
  async submitIntent(intent: Intent, options: { origin?: TaskOrigin; basedOnSeq?: number } = {}): Promise<IntentResult> {
    const origin = options.origin ?? "l2";
    const reject = (reason: RejectReason, message: string, extra: { liveState?: CompactState; currentTask?: TaskSummary } = {}): IntentResult => ({
      accepted: false,
      reason,
      message,
      stateSeq: this.stateSeq,
      staleBy: options.basedOnSeq === undefined ? 0 : Math.max(0, this.stateSeq - options.basedOnSeq),
      ...extra,
    });
    if (this.paused) return reject("paused", "AI control is paused (the owner is playing); no actions are taken");
    if (this.loggedOut) return reject("logged_out", "the character has logged out");
    if (!this.multiplayer) return reject("singleplayer_plan_only", "single-player persistence takes ordered plans only (submit_plan); the old whole-task macros are not run there any more");
    let state: PlayerState;
    try {
      const [fresh, health] = await Promise.all([this.bridge.state(), this.bridge.health()]);
      state = fresh;
      this.lastHealth = health;
      this.bridgeReachable = true;
    } catch (error) {
      if (error instanceof BridgeError && error.notInGame) return reject("not_in_game", "the game is not in a playable session");
      return reject("bridge_error", (error as Error).message);
    }
    this.setSnapshot(state, this.lastHealth!);
    const policy = this.policyStore.get();
    const verdict: GuardVerdict = evaluateIntent(intent, state, policy);
    if (!verdict.ok) {
      this.log("intent_rejected", { intent, reason: verdict.reason, message: verdict.message });
      return reject(verdict.reason, verdict.message, { liveState: compactState(state, policy) });
    }
    const started = await this.startTask(intent.kind, this.runnerFor(intent), { origin, args: intent });
    if (!started.started) return reject("task_running", `another task is running: ${started.current.kind} (${started.current.progress})`, { currentTask: started.current, liveState: compactState(state, policy) });
    return { accepted: true, taskId: started.id, kind: intent.kind, stateSeq: this.stateSeq, staleBy: options.basedOnSeq === undefined ? 0 : Math.max(0, this.stateSeq - options.basedOnSeq) };
  }

  private runnerFor(intent: Intent): (ctx: SkillContext) => Promise<SkillResult> {
    switch (intent.kind) {
      case "shelter_and_lock":
        return (ctx) => shelterAndLock(ctx);
      case "scavenge_nearby":
        return (ctx) => scavengeNearby(ctx, { radius: intent.radius, thenUnload: intent.thenUnload });
      case "scavenge_neighborhood":
        return (ctx) => scavengeNeighborhood(ctx, { radius: intent.radius, maxBuildings: intent.maxBuildings, thenUnload: intent.thenUnload });
      case "unload_to_base":
        return (ctx) => unloadToBase(ctx, { sourceContainerKey: intent.sourceContainerKey });
      case "maintain_needs":
        return (ctx) => {
          const wanted = assessNeeds(ctx.cached() ?? ({ hunger: 0, thirst: 0, injuries: [] } as unknown as PlayerState), this.policyStore.get().needs);
          const explicit = intent.eat !== undefined || intent.drink !== undefined || intent.bandage !== undefined;
          return maintainNeeds(ctx, explicit ? { eat: !!intent.eat, drink: !!intent.drink, bandage: !!intent.bandage } : { eat: wanted.eat, drink: wanted.drink, bandage: wanted.bandage });
        };
      case "read_book":
        return (ctx) => readBook(ctx, { itemId: intent.itemId });
    }
  }

  // ---- tasks -----------------------------------------------------------------------------------------------------

  private summarize(task: TaskRecord): TaskSummary {
    const { id, kind, origin, status, progress, startedAt, finishedAt, summary } = task;
    return { id, kind, origin, status, progress, startedAt, finishedAt, summary };
  }

  private makeContext(task: TaskRecord): SkillContext {
    return {
      bridge: this.bridge,
      clock: this.clock,
      signal: task.abort.signal,
      ledger: this.ledger,
      scanner: this.scanner,
      explored: this.explored,
      log: this.log,
      policy: () => this.policyStore.get(),
      refresh: async () => {
        const [state, health] = await Promise.all([this.bridge.state(), this.bridge.health()]);
        this.lastHealth = health;
        this.setSnapshot(state, health);
        return state;
      },
      cached: () => this.snapshot?.state ?? null,
      stored: (item) => this.shift.recordStored(item, this.policyStore.get()),
      kill: (kind) => this.shift.recordKill(kind),
      emit: (event) => this.pushEvent(event.kind, event.text, event.key),
      report: (progress) => {
        task.progress = progress;
      },
      feed: (text) => {
        this.feed.push("assistant", text, { tag: "system" });
      },
      pollMs: this.options.skillPollMs,
    };
  }

  /** Starts a task unless a task of equal or higher priority is running; a lower-priority one is aborted first. */
  startTask(
    kind: TaskKind,
    run: (ctx: SkillContext) => Promise<SkillResult>,
    meta: { origin: TaskOrigin; args?: unknown },
  ): Promise<{ started: true; id: number } | { started: false; current: TaskSummary }> {
    // serialised: the tick and an L2 order may both try to claim the action queue in the same instant
    const next = this.startChain.then(() => this.startTaskNow(kind, run, meta));
    this.startChain = next.catch(() => undefined);
    return next;
  }

  private async startTaskNow(
    kind: TaskKind,
    run: (ctx: SkillContext) => Promise<SkillResult>,
    meta: { origin: TaskOrigin; args?: unknown },
  ): Promise<{ started: true; id: number } | { started: false; current: TaskSummary }> {
    const priority = PRIORITY[kind];
    if (this.task && this.task.status === "running") {
      if (priority <= this.task.priority) return { started: false, current: this.summarize(this.task) };
      await this.abortTask(`preempted by ${kind}`);
    }
    const abort = new AbortController();
    const record = { id: this.nextTaskId++, kind, origin: meta.origin, status: "running", progress: "starting", startedAt: this.clock.now(), priority, args: meta.args, abort } as TaskRecord;
    const ctx = this.makeContext(record);
    record.settled = (async (): Promise<SkillResult> => {
      let result: SkillResult;
      try {
        result = await run(ctx);
      } catch (error) {
        if (error instanceof AbortedError || abort.signal.aborted) result = { status: "aborted", summary: record.abortReason ?? "aborted" };
        else if (error instanceof BridgeError && error.notInGame) result = { status: "aborted", summary: "the game session ended (character not in game)" };
        else {
          this.log("task_crashed", { kind, error: (error as Error).message });
          result = { status: "failed", summary: `crashed: ${(error as Error).message}`, detail: { reason: "exception" } };
        }
      }
      this.finishTask(record, result);
      return result;
    })();
    this.task = record;
    this.log("task_started", { id: record.id, kind, origin: meta.origin, args: meta.args });
    if (kind !== "opportunistic_grab") this.feed.push("assistant", briefTaskStart(kind, meta.origin), { tag: "task" });
    return { started: true, id: record.id };
  }

  async abortTask(reason: string): Promise<void> {
    const task = this.task;
    if (!task || task.status !== "running") return;
    task.abortReason = reason;
    task.abort.abort();
    await this.bridge.stop().catch(() => undefined);
    await Promise.race([task.settled, this.clock.sleep(3_000).catch(() => undefined)]);
    this.log("task_aborted", { id: task.id, kind: task.kind, reason });
  }

  private finishTask(task: TaskRecord, result: SkillResult): void {
    task.status = result.status;
    task.summary = result.summary;
    task.finishedAt = this.clock.now();
    this.recent.unshift(this.summarize(task));
    this.recent.length = Math.min(this.recent.length, 12);
    this.log("task_finished", { id: task.id, kind: task.kind, status: result.status, summary: result.summary, detail: result.detail });
    if (task.kind !== "opportunistic_grab" || result.status === "done") this.feed.push("assistant", briefTaskEnd(task.kind, result, task.abortReason), { tag: "task" });

    if (task.kind === "shelter_and_lock") {
      if (result.status === "done") {
        this.lockedInSafehouse = true;
        this.shelterEscalated = false;
        this.ledger.succeed("shelter");
      } else if (result.status !== "aborted") this.ledger.fail("shelter");
    }
    // a fight or a night's sleep that did not work must back off instead of retrying every tick
    if (task.kind === "fight" || task.kind === "sleep") {
      if (result.status === "done" || result.status === "aborted") this.ledger.succeed(task.kind);
      else this.ledger.fail(task.kind);
    }

    const detailText = result.detail ? ` ${JSON.stringify(result.detail).slice(0, 600)}` : "";
    if (result.status === "aborted") {
      if (task.origin === "l2" && task.abortReason && !task.abortReason.startsWith("engine stopping")) this.pushEvent("L0", `your ${task.kind} was stopped: ${task.abortReason}`, `l0:abort:${task.kind}`);
    } else if (result.status === "escalate") {
      const escalate = task.kind === "shelter_and_lock" && task.origin === "l0" ? !this.shelterEscalated : true;
      if (escalate) this.pushEvent("TASK_ESCALATION", `${task.kind} needs you: ${result.summary}${detailText}`, `esc:${task.kind}`);
      if (task.kind === "shelter_and_lock") this.shelterEscalated = true;
    } else if (task.origin !== "l0" || (result.status === "failed" && task.kind === "shelter_and_lock")) {
      this.pushEvent("TASK_DONE", `${task.kind} ${result.status}: ${result.summary}`, `done:${task.kind}`);
    } else if (task.kind === "shelter_and_lock") {
      this.pushEvent("L0", `L0 sent the character home: ${result.summary}`, "l0:shelter");
    }
  }

  // ---- the tick --------------------------------------------------------------------------------------------------

  /** One pass of the L0/L1 loop. Public so tests can single-step the engine. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let health: BridgeHealth;
      try {
        health = await this.bridge.health();
      } catch (error) {
        this.bridgeReachable = false;
        this.setOnline(false, `bridge unreachable: ${(error as Error).message}`);
        await this.dag.stop("bridge unreachable");
        return;
      }
      this.bridgeReachable = true;
      this.lastHealth = health;
      this.multiplayer = health.multiplayer ?? health.connection?.multiplayer ?? true;
      if (health.playerDead === true) {
        await this.handleDeath();
        return;
      }
      if (!health.inGame || health.gameState !== "IngameState") {
        this.setOnline(false, `game state ${health.gameState}`);
        await this.dag.stop(`game state ${health.gameState}`);
        if (this.task) await this.abortTask("left the game session");
        return;
      }
      this.dead = false;
      let state: PlayerState;
      try {
        state = await this.bridge.state();
      } catch (error) {
        if (error instanceof BridgeError && error.notInGame) this.setOnline(false, error.code ?? "not in game");
        else this.log("state_error", { error: (error as Error).message });
        return;
      }
      // a new session started after a logout: only when we saw the old one end (offline in between). During the seconds the
      // game needs to tear the session down it still answers as IngameState with a living player: that is not a new session.
      if (this.loggedOut && !this.online) {
        this.loggedOut = false;
        this.shift.onOnline(true, { loggedOut: false });
      }
      this.setOnline(true);
      this.setSnapshot(state, health);
      this.trackHelicopter(state);
      this.trackKills(state);
      this.refreshMacroGoal(state);
      this.recordTelemetry(state);
      await this.adoptStartingBuilding(state);
      await this.dismissSurvivalGuideOnce();
      await this.pollChat(state);
      if (this.paused) return;
      await this.applySneak(state);
      if (this.multiplayer) {
        // a server has a person to save and a character to hand back; held-out behaviour stays as it was there
        await this.reflexes(state);
      } else {
        // persistent single player: the plan is the only thing that moves the character
        await this.planTick(state);
      }
      await this.scanBase(state);
    } catch (error) {
      this.log("tick_error", { error: (error as Error).message });
    } finally {
      this.ticking = false;
      this.emitChange();
    }
  }

  /**
   * Conditional stealth: crouch only outdoors with unalerted zombies at medium range and endurance to spare, stand up
   * when a zombie is hunting, one is close, the character is tired or there is a roof over its head. The bridge reports
   * the real crouch state, so the toggle is only sent when it differs (older bridges do not report it: nothing is sent).
   */
  private async applySneak(state: PlayerState): Promise<void> {
    if (state.sneaking === undefined) return;
    const decision = sneakDecision(state, this.policyStore.get());
    if (decision.sneaking === state.sneaking) return;
    try {
      const reply = await this.bridge.sneak(decision.sneaking);
      this.log("sneak", { enabled: decision.sneaking, reason: decision.reason, accepted: reply.accepted });
    } catch (error) {
      this.log("sneak_failed", { enabled: decision.sneaking, reason: decision.reason, error: (error as Error).message });
    }
  }

  /** Once a minute at home: count the food in the base boxes for the shift report. */
  private async scanBase(state: PlayerState): Promise<void> {
    const policy = this.policyStore.get();
    if (!this.shift.baseScanDue() || !ShiftTracker.canScanBase(state, policy) || this.task?.status === "running") return;
    const safehouse = policy.safehouse!;
    try {
      const reply = await this.bridge.containers(Math.min(24, Math.ceil(safehouse.radius + 4)));
      this.shift.recordBaseScan(reply.containers, policy);
    } catch {
      // a failed look leaves the previous figure in place
    }
  }

  private setOnline(online: boolean, why?: string): void {
    if (online === this.online) return;
    this.online = online;
    if (online) this.beginSession();
    this.shift.onOnline(online, { loggedOut: this.loggedOut });
    this.log(online ? "online" : "offline", { why });
  }

  /**
   * A session starts here: what the assistant decided before it (the last life's death autopsy, a logout reason) is not
   * about this one. `broadcast.ts` cuts every "this session" line at this feed id; the next generation calls it too, so a
   * new life cannot inherit the previous life's last decision while the client never left the game.
   */
  beginSession(): void {
    this.sessionStartFeedId = this.feed.lastId;
    this.guideHandled = false;
    // a fresh session has no plan yet: the next single-player tick nudges for the first one
    this.lastPlanWakeAt = 0;
  }

  private setSnapshot(state: PlayerState, health: BridgeHealth): void {
    this.snapshot = { state, health, at: this.clock.now() };
    this.shift.observeState(state);
    const policy = this.policyStore.get();
    if (!inSafehouse(state, policy.safehouse)) this.lockedInSafehouse = false;
  }

  /**
   * The helicopter arriving is news, not a plan condition (bridge 0.7.5): the moment it shows up it is a warning line at
   * the bottom-left and a high-priority wake-up for the thinking layer — being outdoors under it is what draws the horde.
   */
  private trackHelicopter(state: PlayerState): void {
    const active = state.helicopter?.active === true;
    const before = this.lastHelicopter;
    this.lastHelicopter = active;
    if (!active || before) return;
    this.toasts.push(HELICOPTER_TOAST, "warn");
    const dist = typeof state.helicopter?.dist === "number" ? `（距离 ${Math.round(state.helicopter.dist)} 格）` : "";
    const text = state.isOutside
      ? `⚠ 紧急：直升机正在上空盘旋${dist}，立刻进屋关门拉帘隐蔽，绝不在室外晃悠引尸潮！`
      : `直升机在上空盘旋${dist}：待在屋里，关好门窗拉上窗帘，别出门。`;
    this.log("helicopter_sighted", { outside: state.isOutside, dist: state.helicopter?.dist ?? null, targetsPlayer: state.helicopter?.targetPlayer === true });
    this.pushEvent("HELICOPTER", text, "helicopter");
  }

  /** Kills counted by the game (`/state.zombieKills`): one line per rise, `击杀僵尸 +N`. */
  private trackKills(state: PlayerState): void {
    const kills = typeof state.zombieKills === "number" ? state.zombieKills : null;
    if (kills === null) return;
    const before = this.lastKills;
    this.lastKills = kills;
    if (before === null || kills <= before) return;
    const line = killToast(kills - before);
    if (line) this.toasts.push(line, "warn");
  }

  /**
   * The main objective: closed when the character reaches its place, put back after a helicopter, and otherwise proposed
   * by the ladder in `macro-goal.ts` — unless the thinking layer or the owner set one themselves (only a helicopter
   * overrides those).
   */
  private refreshMacroGoal(state: PlayerState): void {
    const port = this.macroPort;
    if (!port) return;
    const current = port.get();
    if (current && current.status === "active" && current.id !== "helicopter" && macroArrived(current, state, this.landmarks)) {
      port.complete(current.id);
      this.toasts.push(`到达${current.landmark ?? "目标"}`, "act");
      this.log("macro_goal_done", { id: current.id, landmark: current.landmark ?? null });
    }
    const active = port.get();
    const heli = state.helicopter?.active === true;
    if (heli) {
      if (active && active.status === "active" && active.id === "helicopter") return;
      if (active && active.status === "active") this.macroPrior = active;
      const goal = this.recommendGoal(state, port);
      if (goal) port.set(goal);
      return;
    }
    if (active && active.status === "active" && active.id === "helicopter") {
      const prior = this.macroPrior;
      this.macroPrior = null;
      port.set(prior && prior.status === "active" ? prior : null);
      return;
    }
    if (active && active.status === "active" && active.setBy !== "auto") return;
    const goal = this.recommendGoal(state, port);
    if (!goal) {
      if (active && active.status === "active") port.set(null);
      return;
    }
    if (!active || active.status !== "active" || active.id !== goal.id || active.title !== goal.title || active.targetX !== goal.targetX || active.targetY !== goal.targetY || active.setBy !== goal.setBy) {
      port.set(goal);
      this.log("macro_goal_set", { id: goal.id, title: goal.title, targetX: goal.targetX ?? null, targetY: goal.targetY ?? null });
    }
  }

  private recommendGoal(state: PlayerState, port: MacroGoalPort): MacroGoal | null {
    return recommendMacroGoal({ state, landmarks: this.landmarks, completed: port.completed() });
  }

  /** `submit_plan.macro_goal`: the thinking layer changes the main objective itself (only a helicopter outranks it). */
  private applyMacroGoalDraft(draft: MacroGoalDraft | null): void {
    const port = this.macroPort;
    if (!port || !draft) return;
    if (draft.done) {
      const current = port.get();
      if (current && current.status === "active") port.complete(current.id);
      return;
    }
    const goal: MacroGoal = {
      id: `l2:${draft.landmark ?? draft.title}`,
      title: draft.title,
      landmark: draft.landmark ?? null,
      targetX: draft.targetX ?? null,
      targetY: draft.targetY ?? null,
      reason: "thinking layer",
      status: "active",
      setBy: "l2",
      updatedAt: new Date().toISOString(),
    };
    port.set(goal);
    this.log("macro_goal_set", { id: goal.id, title: goal.title, setBy: "l2" });
  }

  /** One tick's worth of what the death report needs: where, how hurt, how many zombies, what was running. */
  private recordTelemetry(state: PlayerState): void {
    this.telemetry.push({
      at: this.clock.now(),
      x: round(state.x),
      y: round(state.y),
      z: state.z,
      health: round(state.health, 2),
      bodyHealth: round(state.bodyHealth, 2),
      zombies: zombiesWithin(state, 4).length,
      task: this.task?.kind ?? null,
      nearest: (() => {
        const distances = zombiesWithin(state, 30).map((zombie) => zombie.distance);
        return distances.length > 0 ? round(Math.min(...distances), 1) : null;
      })(),
      bleeding: bleedingParts(state).length,
      step: this.dag.currentPlan?.nodes.find((node) => node.id === this.dag.currentNodeIdValue)?.label ?? null,
    });
    if (this.telemetry.length > TELEMETRY_LIMIT) this.telemetry.splice(0, this.telemetry.length - TELEMETRY_LIMIT);
  }

  /**
   * A new world starts in whatever house the character spawns in. Until the owner names a base, that house is the base:
   * the building is recorded as the safehouse (map-stable id included) and its boxes are scanned into the storage map,
   * so the first night already has somewhere to go home to.
   */
  private async adoptStartingBuilding(state: PlayerState): Promise<void> {
    const policy = this.policyStore.get();
    if (policy.safehouse || state.isOutside || !state.buildingDefId) return;
    const safehouse = safehouseFromState(state, { name: "初始安全屋" });
    let storageUpdate: Record<string, unknown> = {};
    try {
      const containers = (await this.bridge.containers(Math.min(24, Math.ceil(safehouse.radius + 4)))).containers;
      const scan = scanStorage(containers, policy.storageMap, safehouse, safehouse.radius, policy.hardSafety.forbiddenApplianceTypes);
      storageUpdate = { storageMap: scan.storageMap };
      this.log("safehouse_adopted_storage", { summary: scan.summary });
    } catch (error) {
      this.log("safehouse_adopted_scan_failed", { error: (error as Error).message });
    }
    try {
      this.policyStore.update({ safehouse, ...storageUpdate }, "l1");
    } catch (error) {
      this.log("safehouse_adopt_failed", { error: (error as Error).message });
      return;
    }
    this.feed.push("assistant", `把落脚的房子登记成${safehouse.name}，收纳箱也扫过一遍`, { tag: "system" });
    this.log("safehouse_adopted", { safehouse, buildingDefId: state.buildingDefId });
  }

  /**
   * The character died. Everything that was running stops, the generation's numbers are frozen, and the owner of the
   * cycle (single-player: the respawn controller) is told once. `/state` answers 409 while dead, so the last live
   * snapshot and the telemetry ring are what the report is built from.
   */
  private async handleDeath(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    this.log("character_death", { at: { x: this.snapshot?.state.x, y: this.snapshot?.state.y }, lastReflex: this.lastReflex });
    await this.dag.stop("the character died");
    if (this.task) await this.abortTask("the character died");
    this.setOnline(false, "character died");
    const shift = this.shift.summary();
    const last = this.telemetry.at(-1);
    // `health` is the game's own 0-1 reading that stays at 1 until the very end; the character's real hit points are
    // `bodyHealth` (0-100). Reporting `health` as a percentage had the autopsy read "生命 1%" for a healthy character
    // and blame a bleed-out that never happened (soak-052-final, generation 3).
    const hp = last ? `身体 ${Math.round(last.bodyHealth)}%` : "身体状况未知";
    const bleedNote = last && (last.bleeding ?? 0) > 0 ? `，流血 ${last.bleeding} 处` : "";
    const cause = last && last.zombies > 0
      ? `倒下时 ${last.zombies} 只僵尸在 4 格内（最近 ${last.nearest ?? "?"} 米），${hp}${bleedNote}`
      : `倒下时 4 格内没有僵尸${last?.nearest != null ? `（最近 ${last.nearest} 米）` : ""}，${hp}${bleedNote}`;
    const actions = this.feed
      .recent(40)
      .filter((item) => item.tag === "task" || item.tag === "decision")
      .slice(-8)
      .map((item) => item.text);
    // Single player: the cause goes to the autopsy through `onDeath` (one clean call). A "[L0] 角色阵亡" wake-up for the dead
    // character's old L2 session only made it think for another half minute about a life that was already over.
    if (this.multiplayer) this.pushEvent("L0", `角色阵亡：${cause}`, "l0:death");
    try {
      await this.deps.onDeath?.({
        name: shift.lastKnown.name,
        aliveMs: shift.aliveMs,
        gameDays: shift.gameDaysElapsed + 1,
        zombieKills: shift.kills.total,
        clearedHouses: shift.clearedHouses,
        storedItems: shift.stored.total,
        cause,
        telemetry: [...this.telemetry],
        actions,
        multiplayer: this.multiplayer,
      });
    } catch (error) {
      this.log("death_handler_failed", { error: (error as Error).message });
    }
  }

  private pushEvent(kind: EventKind, text: string, key?: string): void {
    this.events.push({ kind, text, key, stateSeq: this.stateSeq, at: this.clock.now() });
  }

  /**
   * The tutorial window "Survival Guide" pops up when a character enters the world. Once per session the bridge is asked
   * to close it (its white-listed dismiss: nothing else is ever closed); a person at the keyboard is left alone.
   */
  private async dismissSurvivalGuideOnce(): Promise<void> {
    if (this.guideHandled) return;
    this.guideHandled = true;
    if (this.paused) return;
    try {
      const reply = await this.bridge.uiDismiss("survival_guide");
      this.log("ui_dismiss", { target: reply.target, wasVisible: reply.wasVisible, dismissed: reply.dismissed });
    } catch (error) {
      this.log("ui_dismiss_failed", { error: (error as Error).message });
    }
  }

  // ---- chat ------------------------------------------------------------------------------------------------------

  private async pollChat(state: PlayerState): Promise<void> {
    // a single-player world has no server chat: polling it would only cost ticks
    if (!this.multiplayer) return;
    const now = this.clock.now();
    if (now - this.lastChatPoll < this.options.chatPollMs) return;
    this.lastChatPoll = now;
    let reply;
    try {
      reply = await this.bridge.chatRecent(this.lastChatSeq ?? 0);
    } catch {
      return;
    }
    if (this.lastChatSeq === null) {
      this.lastChatSeq = reply.lastSeq; // history before we attached is not news
      return;
    }
    this.lastChatSeq = Math.max(this.lastChatSeq, reply.lastSeq);
    const own = new Set([state.username, state.name].map((name) => name?.toLowerCase()));
    // the server's own announcements are not teammates, and a line the log repeats is one line
    const heard = reply.messages.filter((message: ChatMessage) => !isSystemChat(message) && !this.chatDeduper.isDuplicate(message, now));
    for (const message of heard) this.feed.push("pub", message.text, { author: message.author, own: own.has(message.author.toLowerCase()) });
    const fresh = heard.filter((message: ChatMessage) => !own.has(message.author.toLowerCase()));
    for (const message of fresh) {
      const where = message.channel === "all" ? "" : `(${message.channel})`;
      this.pushEvent("CHAT", `${message.author}${where}: ${message.text}`);
    }
  }

  // ---- single player: the plan is the only driver ----------------------------------------------------------------

  /**
   * Once per tick with nothing being walked and nothing waiting on the thinking layer, L2 is nudged (at most once a
   * minute) with the live picture so it can submit the next plan. Nothing here ever claims the body behind the plan's
   * back — that is the whole point of Step 2A.
   */
  private async planTick(state: PlayerState): Promise<void> {
    if (this.dag.isRunning || this.dag.isWaitingForPlan) return;
    const now = this.clock.now();
    if (now - this.lastPlanWakeAt < IDLE_WAKE_MS) return;
    this.lastPlanWakeAt = now;
    this.pushEvent(
      "PLAN",
      `现在没有计划在跑（${state.isOutside ? "人在室外" : "人在屋里"}${bleedingParts(state).length > 0 ? "，身上还在流血" : ""}），看一眼现场定下一步`,
      "plan:idle",
    );
  }

  // ---- L0 reflexes -----------------------------------------------------------------------------------------------

  private async reflexes(state: PlayerState): Promise<void> {
    const policy = this.policyStore.get();
    const threats = zombiesWithin(state, policy.minZombieClearance);
    const curfew = activeCurfew(policy, state.timeOfDay);

    if (this.isDesperate(state, policy)) {
      this.lastReflex = "desperate → safe_logout";
      await this.safeLogout(`desperate: bodyHealth ${state.bodyHealth}, bleeding ${bleedingParts(state).length} part(s), zombie on top of the character`);
      return;
    }

    const wantsShelter = (curfew !== null || threats.length > 0) && !this.lockedInSafehouse;
    if (wantsShelter) {
      const running = this.task?.status === "running" ? this.task : null;
      if (running?.kind === "shelter_and_lock") return;
      if (!this.ledger.ready("shelter")) {
        // the way home is cooling down after a failure, but the hard rule still stops errands
        if (running) await this.abortTask(curfew ? `curfew ${curfew.startHour}-${curfew.endHour}` : "zombie inside the warning distance");
        return;
      }
      if (!policy.safehouse) {
        const key = curfew ? `curfew:${curfew.startHour}-${curfew.endHour}` : "threat";
        if (this.noSafehouseAlertedFor !== key) {
          this.noSafehouseAlertedFor = key;
          this.pushEvent("TASK_ESCALATION", `${curfew ? "curfew started" : "zombies close"} but no safehouse is configured; the character stays put`, "l0:no_safehouse");
        }
        if (running && threats.length > 0) await this.abortTask("zombie inside the warning distance");
        return;
      }
      const reason = curfew ? `curfew ${curfew.startHour}-${curfew.endHour} (hour ${state.timeOfDay.toFixed(1)})` : `${threats.length} zombie(s) within ${policy.minZombieClearance} tiles`;
      this.lastReflex = `shelter: ${reason}`;
      this.log("reflex_shelter", { reason });
      await this.startTask("shelter_and_lock", (ctx) => shelterAndLock(ctx), { origin: "l0", args: { reason } });
      return;
    }

    // threat while already at the locked safehouse: whatever non-escape work is running stops — except a bandage that
    // is being applied indoors to a bleeding character. Found live 2026-11-29: this line aborted maintain_needs on
    // every tick while the character bled in its own living room, so the bandage never got to finish and the only
    // zombie was outside the wall.
    const bandagingIndoors =
      this.task?.status === "running" &&
      this.task.kind === "maintain_needs" &&
      bleedingParts(state).length > 0 &&
      (!state.isOutside || inSafehouse(state, policy.safehouse));
    if (threats.length > 0 && this.task?.status === "running" && NOT_AN_ESCAPE(this.task.kind) && !bandagingIndoors) {
      this.lastReflex = "abort: zombie inside the warning distance";
      await this.abortTask(`zombie inside the ${policy.minZombieClearance}-tile warning distance`);
      return;
    }

    await this.needsReflex(state, policy);
    await this.sleepReflex(state, policy, threats.length > 0);
    await this.tvReflex(state, policy, threats.length > 0);
    await this.ambientScan(state, policy, threats.length > 0, curfew !== null);
  }

  /**
   * The first days' television: in a "Life and Living" slot, with the schedule on and nothing escape-worthy going on,
   * the character goes home and watches (ranks below the escape/curfew/needs reflexes, above L2 errands).
   */
  private async tvReflex(state: PlayerState, policy: Policy, threatened: boolean): Promise<void> {
    if (threatened || !policy.safehouse) return;
    const due = tvDue(policy, state);
    if (!due || this.tvDone.has(due.key) || !this.ledger.ready(due.key)) return;
    const running = this.task?.status === "running" ? this.task : null;
    if (running && PRIORITY[running.kind] >= PRIORITY.watch_tv) return;
    this.lastReflex = `tv: day ${due.day} slot ${due.slot.index + 1}`;
    await this.startTask(
      "watch_tv",
      async (ctx) => {
        const result = await watchTv(ctx, due);
        if (result.status === "done") {
          this.tvDone.add(due.key);
          this.ledger.succeed(due.key);
        } else if (result.status !== "aborted") {
          this.ledger.fail(due.key);
          const reason = (result.detail as { reason?: string } | undefined)?.reason;
          if (reason === "no_tv" || reason === "no_power" || result.status === "escalate") this.tvDone.add(due.key); // nothing a retry in this slot can fix
        }
        return result;
      },
      { origin: "l0", args: due },
    );
  }

  /** Desperate = badly hurt AND a zombie is on top of the character (or the way home already failed twice). */
  private isDesperate(state: PlayerState, policy: Policy): boolean {
    // logging out only saves a character on a server; in single player a death is the next generation's beginning
    if (!this.multiplayer) return false;
    const rule = policy.hardSafety.autoLogout;
    if (!rule.enabled) return false;
    const badlyHurt = state.bodyHealth <= rule.bodyHealthBelow || (bleedingParts(state).length >= rule.bleedingPartsAtLeast && state.bodyHealth <= rule.bleedingBodyHealthBelow);
    if (!badlyHurt) return false;
    const hunted = state.nearestZombies.some((zombie) => zombie.floor === state.z && zombie.targetsPlayer && zombie.distance < rule.threatRadius);
    const noWayHome = this.ledger.failures("shelter") >= 2 && zombiesWithin(state, policy.minZombieClearance).length > 0;
    return hunted || noWayHome;
  }

  /** Single player, home, nothing hunting: tired enough to go to bed. */
  private async sleepReflex(state: PlayerState, policy: Policy, threatened: boolean): Promise<void> {
    if (threatened || !shouldSleep(state, policy.safehouse)) return;
    if (!this.ledger.ready("sleep")) return;
    const running = this.task?.status === "running" ? this.task : null;
    if (running && PRIORITY[running.kind] >= PRIORITY.sleep) return;
    this.lastReflex = `sleep: fatigue ${state.fatigue.toFixed(2)}`;
    this.log("reflex_sleep", { fatigue: state.fatigue });
    await this.startTask("sleep", (ctx) => sleepAtHome(ctx), { origin: "l0", args: { fatigue: state.fatigue } });
  }

  private async needsReflex(state: PlayerState, policy: Policy): Promise<void> {
    const needs = assessNeeds(state, policy.needs);
    if (!(needs.eat || needs.drink || needs.bandage)) return;
    const running = this.task?.status === "running" ? this.task : null;
    if (running && !(needs.urgent && PRIORITY[running.kind] < PRIORITY.maintain_needs)) return;
    const wanted = {
      eat: needs.eat && this.ledger.ready("needs:eat"),
      drink: needs.drink && this.ledger.ready("needs:drink"),
      bandage: needs.bandage && this.ledger.ready("needs:bandage"),
    };
    if (!(wanted.eat || wanted.drink || wanted.bandage)) return;
    this.lastReflex = `needs: ${Object.entries(wanted).filter(([, on]) => on).map(([name]) => name).join("+")}`;
    this.log("reflex_needs", { wanted, urgent: needs.urgent });
    await this.startTask("maintain_needs", (ctx) => maintainNeeds(ctx, wanted), { origin: "l0", args: wanted });
  }

  /** Zero-cost side scan while idle: wishlist grabs, [OPPORTUNITY] and [SPOT] from the boxes around the character. */
  private async ambientScan(state: PlayerState, policy: Policy, threatened: boolean, curfew: boolean): Promise<void> {
    if (this.task?.status === "running") return;
    const now = this.clock.now();
    if (now - this.lastAmbientScan < this.options.ambientScanMs) return;
    this.lastAmbientScan = now;
    if (policy.wishlist.length === 0 && policy.treasureFilter.length === 0) return;
    let containers;
    try {
      containers = (await this.bridge.containers(4)).containers.filter((container) => !container.itemsPending);
    } catch {
      return;
    }
    const atBase = inSafehouse(state, policy.safehouse);
    const allowGrab = !threatened && !curfew && !atBase;
    const first = this.scanner.scan(containers, { carried: [], weight: state.inventoryWeight, maxWeight: state.maxWeight, allowGrab, atBase });
    for (const spot of first.spots) this.pushEvent("SPOT", describeSpot(spot));
    for (const opportunity of first.opportunities) this.pushEvent("OPPORTUNITY", describeOpportunity(opportunity));
    if (first.grabs.length === 0) return;

    // exact per-wish counts need the real inventory, so confirm the grab list against it
    const inventory = await this.bridge.inventory().catch(() => null);
    if (!inventory) return;
    const grabs = first.grabs.filter((grab) => inventory.items.filter((owned) => owned.fullType === grab.item.fullType).length < grab.entry.maxCount);
    if (grabs.length === 0) return;
    await this.startTask(
      "opportunistic_grab",
      async (ctx) => {
        const taken: string[] = [];
        for (const grab of grabs) {
          checkAborted(ctx);
          const outcome = await transferItem(ctx, { itemId: grab.item.id, from: grab.container.containerKey, to: "inventory" });
          if (outcome.ok) {
            taken.push(grab.item.name);
            this.scanner.markHandled(grab.item.id);
          }
        }
        return { status: "done", summary: `grabbed ${taken.length} wishlist item(s): ${taken.join(", ")}` };
      },
      { origin: "l0", args: { grabs: grabs.length } },
    );
  }
}
