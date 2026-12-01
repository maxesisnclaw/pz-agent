/**
 * The seam between the 4 Hz script and the body: it builds the snapshot every tick, asks the `ReflexRuntime`, and carries the answer out.
 *
 * `guard` is the safety watch over a running plan step: a non-null `reflex()` answer pre-empts the step. `gap` is the loop that runs
 * while the thinking layer has not delivered the next plan (after a step was cut, blocked, or the plan ended well): every tick
 * `reflex()` first, `dmn()` when it has nothing to say, and the answer is handed to the `ReflexDriver`, which keeps the same answer
 * running, replaces the order when the answer changes and never lets two orders overlap. The primitives that really move the body
 * (the cerebellum order, a dressing, equipping, a box opened) stay in the executor; this file decides nothing about the game.
 */

import { BridgeError } from "../bridge-client";
import type { BridgeApi, PlayerState } from "../bridge-types";
import { AbortedError, type Clock, type LogFn } from "../infra";
import { canDressWith } from "../items";
import { bestMeleeWeapon } from "../skills/combat";
import type { ReflexRuntime } from "./runtime";
import { buildSnapshot, onStairsAt, type PlanContext, type PreviousTick } from "./snapshot";
import { actionKey, actionLabel, type ReflexAction, type ReflexSnapshot } from "./types";

const BAG_TTL_MS = 1_500;
/** An action that ended (or failed at once) is not started again sooner than this, so a script that keeps asking cannot spin the bridge. */
export const REFLEX_RETRY_MS = 1_200;

/**
 * After the game refuses a dressing where the character stands (`ISApplyBandage` cancelled: on the slope of a flight of stairs, wedged by
 * a crowd) the script's `bandage` answer is held back for this long, or until the character has moved this far or changed floor: a
 * dressing asked for again on the same square only gets cancelled again and, run as a pre-emption, cuts the walk that was about to
 * change the square (gen 13 died on a stair flight, six milliseconds of 4 Hz `bandage` after every step of the walk down).
 */
export const BANDAGE_COOLDOWN_MS = 8_000;
export const BANDAGE_MOVE_AWAY = 1.2;

/**
 * After a 4 Hz `combat/clear_pocket` ended `calm` with nothing in the pocket (nothing reachable, or only zombies behind a wall or a shut
 * door) the same answer is not allowed to pre-empt a running plan step for this long: otherwise the script re-asks every tick, the bridge
 * calls it calm after 1.2 s and the plan never gets to run (the 23:27 deadlock: 8 plans cut in 2 ms each). A zombie in the bridge's
 * pocket (`tracked > 0`) or a reachable one within {@link CALM_RELEASE_DIST} tiles ends the cool-down at once.
 */
export const CALM_COOLDOWN_MS = 4_000;
export const CALM_RELEASE_DIST = 4;

const notInGame = (error: unknown): boolean => error instanceof BridgeError && error.notInGame;

/** What the executor can do with an action; implemented by the executor's own primitives. */
export interface BodyPrimitives {
  /** Carry the action out until it ends (or `signal` fires). Resolves `true` when it did something, `false` when there was nothing to do. */
  run(action: ReflexAction, source: "reflex" | "dmn", signal: AbortSignal): Promise<boolean>;
  /** Stop whatever the game's own action queue is doing (an order that was replaced by another kind of action). */
  haltQueue(): Promise<void>;
  /** Give the hand back and stand still. */
  standStill(): Promise<void>;
}

interface Running {
  key: string;
  action: ReflexAction;
  source: "reflex" | "dmn";
  abort: AbortController;
  promise: Promise<void>;
  ended: boolean;
  endedAt: number;
  didNothing: boolean;
}

/** Keeps one action running: the same answer is a continuation, a different one replaces it. */
export class ReflexDriver {
  private current: Running | null = null;
  private lastKey = "";
  private lastEndedAt = -Infinity;
  private lastDidNothing = false;
  private firstResolve: (() => void) | null = null;
  readonly firstSettled: Promise<void>;
  private started = 0;

  constructor(
    private readonly prims: BodyPrimitives,
    private readonly clock: Clock,
    private readonly log: LogFn,
    private readonly parent: AbortSignal,
  ) {
    this.firstSettled = new Promise<void>((resolve) => {
      this.firstResolve = resolve;
    });
  }

  get running(): boolean {
    return this.current !== null && !this.current.ended;
  }

  get currentLabel(): string | null {
    return this.current && !this.current.ended ? actionLabel(this.current.action) : null;
  }

  /** `null` is "hands off": what runs carries on to its natural end (a sit never ends, so it is stood up from). */
  async apply(action: ReflexAction | null, source: "reflex" | "dmn"): Promise<void> {
    if (this.parent.aborted) return;
    const now = this.clock.now();
    if (action === null) {
      if (this.current && !this.current.ended && this.current.action.type === "dmn_rest") await this.cancel();
      return;
    }
    // the idle script never takes the body from a reflex answer that is still under way. A timed reflex action (a dressing, a weapon swap)
    // makes `busy` true, `reflex()` is silent for the length of it, and `dmn()` answers at once (a loot / tidy / drift leg, or `idle` when
    // the plan asks to stand still): taking over cancels the action and stops the game's queue, so on the very next tick `reflex()` asks
    // for it again and the two flip every 250 ms with the action never finishing (real game, first 4 Hz soak: 25 flips with dmn_loot in
    // 12 s, then 17 with idle in 8 s, a weapon swap that never happened). A reflex answer ends by itself; only `reflex()` may replace it.
    if (this.current && !this.current.ended && this.current.source === "reflex" && source === "dmn") return;
    if (action.type === "idle") {
      await this.cancel();
      if (this.lastKey !== "idle") {
        this.lastKey = "idle";
        this.log("reflex_action", { action: "idle", source });
        await this.prims.standStill();
      }
      return;
    }
    const key = actionKey(action);
    const live = this.current && !this.current.ended ? this.current : null;
    if (live && live.key === key) return;
    // the same answer again after it ended: wait out the retry gap (a plan step that fails at once is not hammered)
    if (!live && key === this.lastKey && now - this.lastEndedAt < (this.lastDidNothing ? REFLEX_RETRY_MS : 0)) return;
    if (live) await this.cancel();
    this.start(action, source, key);
  }

  private start(action: ReflexAction, source: "reflex" | "dmn", key: string): void {
    const abort = new AbortController();
    const onParent = (): void => abort.abort();
    this.parent.addEventListener("abort", onParent, { once: true });
    const run: Running = { key, action, source, abort, promise: Promise.resolve(), ended: false, endedAt: 0, didNothing: false };
    this.lastKey = key;
    this.started += 1;
    this.log("reflex_action", { action: actionLabel(action), source });
    run.promise = this.prims
      .run(action, source, abort.signal)
      .then(
        (did) => {
          run.didNothing = !did;
        },
        (error) => {
          if (!(error instanceof AbortedError) && !abort.signal.aborted) this.log("reflex_action_failed", { action: actionLabel(action), error: (error as Error).message });
          run.didNothing = true;
        },
      )
      .finally(() => {
        run.ended = true;
        run.endedAt = this.clock.now();
        this.lastEndedAt = run.endedAt;
        this.lastDidNothing = run.didNothing;
        this.parent.removeEventListener("abort", onParent);
        this.firstResolve?.();
      });
    this.current = run;
  }

  /** Abort what runs and wait for it to wind down. When the next action works through the game's own queue, whatever was queued is stopped too. */
  private async cancel(): Promise<void> {
    const run = this.current;
    if (!run || run.ended) return;
    run.abort.abort();
    await run.promise.catch(() => undefined);
    const queued = run.action.type === "bandage" || run.action.type === "equip_spare" || run.action.type === "dmn_loot" || run.action.type === "dmn_tidy" || run.action.type === "dmn_rest";
    if (queued) await this.prims.haltQueue();
  }

  async stop(): Promise<void> {
    await this.cancel();
    this.firstResolve?.();
  }
}

export interface PilotOptions {
  bridge: BridgeApi;
  clock: Clock;
  log: LogFn;
  runtime: ReflexRuntime;
  pollMs: number;
  prims: BodyPrimitives;
}

export interface GapOptions {
  /** The plan generation this gap belongs to ends when this says so (a new plan, a stop). */
  over: () => boolean;
  signal: AbortSignal;
  /** The idle-time preference of the plan (`tidy_home`, ...), "" when none. */
  dmnHint: () => string;
  /** Told every tick with what was decided (for the screen's labels). */
  onDecision?: (action: ReflexAction | null, source: "reflex" | "dmn") => void;
  /** Resolved when the first action that started has ended (or the gap is over). */
  onDriver?: (driver: ReflexDriver) => void;
}

export class ReflexPilot {
  readonly runtime: ReflexRuntime;
  private prev: PreviousTick | null = null;
  private prevAt = 0;
  private bag: { at: number; hasBandage: boolean; hasSpare: boolean } | null = null;
  private seenActionSeq = -1;
  private bandageCooling: { until: number; x: number; y: number; floor: number } | null = null;
  private heldLogAt = -Infinity;
  private calmUntil = -Infinity;
  private pocketTracked = 0;

  constructor(private readonly options: PilotOptions) {
    this.runtime = options.runtime;
  }

  /** The pack changed (a dressing used, a weapon swapped): look it up again at the next tick. */
  invalidateBag(): void {
    this.bag = null;
  }

  private async bagFacts(): Promise<{ hasBandage: boolean; hasSpare: boolean }> {
    const now = this.options.clock.now();
    if (this.bag && now - this.bag.at < BAG_TTL_MS) return this.bag;
    const inventory = await this.options.bridge.inventory().catch(() => null);
    if (!inventory) return this.bag ?? { hasBandage: false, hasSpare: false };
    const spare = bestMeleeWeapon(inventory.items.filter((item) => !item.equipped));
    this.bag = { at: now, hasBandage: inventory.items.some(canDressWith), hasSpare: spare !== null };
    return this.bag;
  }

  /** A clear_pocket the script asked for just ended `calm` with nothing in the pocket: hold that answer back for {@link CALM_COOLDOWN_MS}. */
  noteClearPocketCalm(): void {
    this.calmUntil = this.options.clock.now() + CALM_COOLDOWN_MS;
    this.options.log("reflex_calm_cooldown", { ms: CALM_COOLDOWN_MS });
  }

  /** True while a script answer of `combat/clear_pocket` is held back (see {@link CALM_COOLDOWN_MS}); a real reachable threat lifts it. */
  clearPocketHeld(snap: ReflexSnapshot): boolean {
    if (this.calmUntil === -Infinity) return false;
    const live = this.pocketTracked > 0 || snap.zombies.some((zombie) => !zombie.walled && !zombie.down && zombie.dist <= CALM_RELEASE_DIST);
    if (live || this.options.clock.now() >= this.calmUntil) {
      this.calmUntil = -Infinity;
      return false;
    }
    return true;
  }

  private heldClearPocket(action: ReflexAction | null, snap: ReflexSnapshot): boolean {
    return action?.type === "combat" && action.stance === "clear_pocket" && this.clearPocketHeld(snap);
  }

  /** Starts the dressing cool-down at the character's present square (the game just cancelled a dressing here). */
  noteBandageCancelled(x: number, y: number, z: number): void {
    this.bandageCooling = { until: this.options.clock.now() + BANDAGE_COOLDOWN_MS, x, y, floor: Math.round(z) };
  }

  /** The engine's own verdicts on the timed actions since the last look: a cancelled `ISApplyBandage` starts the cool-down. */
  private noteActions(state: PlayerState): void {
    const ends = state.recentActions ?? [];
    if (ends.length === 0) return;
    const top = Math.max(...ends.map((end) => end.seq));
    // a lower number than before is a new world: every verdict in it is news
    const seen = top < this.seenActionSeq ? -1 : this.seenActionSeq;
    this.seenActionSeq = top;
    if (ends.some((end) => end.seq > seen && end.outcome !== "completed" && /ApplyBandage|Bandage/i.test(end.type))) this.noteBandageCancelled(state.x, state.y, state.z);
  }

  /**
   * True while a dressing asked for in place would only be cancelled again: the character is on a flight of stairs, or the game
   * cancelled one within the cool-down and the character has neither moved {@link BANDAGE_MOVE_AWAY} tiles nor changed floor.
   */
  bandageHeld(snap: Pick<ReflexSnapshot, "onStairs" | "x" | "y" | "z">): boolean {
    if (snap.onStairs) return true;
    const cooling = this.bandageCooling;
    if (!cooling) return false;
    if (this.options.clock.now() >= cooling.until || Math.round(snap.z) !== cooling.floor || Math.hypot(snap.x - cooling.x, snap.y - cooling.y) >= BANDAGE_MOVE_AWAY || onStairsAt(snap.z)) {
      this.bandageCooling = null;
      return false;
    }
    return true;
  }

  private logHeld(snap: ReflexSnapshot, where: string): void {
    const now = this.options.clock.now();
    if (now - this.heldLogAt < 2_000) return;
    this.heldLogAt = now;
    this.options.log("reflex_bandage_held", { where, onStairs: snap.onStairs, x: snap.x, y: snap.y, z: snap.z });
  }

  /** One snapshot of this instant. Throws what `bridge.state()` throws; the other reports are optional (an old bridge has none). */
  async capture(plan: PlanContext, known?: PlayerState): Promise<{ snap: ReflexSnapshot; state: PlayerState }> {
    const { bridge, clock } = this.options;
    const state = known ?? (await bridge.state());
    this.noteActions(state);
    const [ctl, sectors, bag] = await Promise.all([bridge.ctlState().catch(() => null), bridge.sectors(15).catch(() => null), this.bagFacts()]);
    this.pocketTracked = ctl?.pocket?.tracked ?? 0;
    const now = clock.now();
    const snap = buildSnapshot({ now, state, ctl, sectors, plan, hasBandage: bag.hasBandage, hasSpareWeapon: bag.hasSpare, previous: this.prev });
    const zombies = new Map<number, { x: number; y: number }>();
    state.nearestZombies.forEach((zombie, index) => zombies.set(zombie.id ?? -(index + 1), { x: zombie.x, y: zombie.y }));
    this.prev = { x: state.x, y: state.y, z: state.z, zombies, dtMs: Math.max(1, now - this.prevAt) };
    this.prevAt = now;
    return { snap, state };
  }

  /** Forget the last tick (a new plan, a new life): the heading and the zombies' speeds start fresh. */
  rebase(): void {
    this.prev = null;
  }

  /** The 4 Hz safety watch over a running step: the script's answer, or null when it has nothing to say. */
  async guard(plan: PlanContext, known?: PlayerState): Promise<{ action: ReflexAction; snap: ReflexSnapshot } | null> {
    const { snap } = await this.capture(plan, known);
    const decision = this.runtime.tickReflex(snap);
    if (!decision.action) return null;
    if (this.heldClearPocket(decision.action, snap)) return null;
    // a dressing in place is held back where the game just refused one (stairs, a wedge): the walk that moves the character off it goes on
    if (decision.action.type === "bandage" && this.bandageHeld(snap)) {
      this.logHeld(snap, "guard");
      return null;
    }
    this.options.log("reflex_override", { version: decision.version, action: actionLabel(decision.action), plan: plan.kind, stance: plan.stance, hp: snap.hp, bleeding: snap.bleeding, reachable: snap.zombiesReachable, nearest: snap.nearestAnyDist });
    return { action: decision.action, snap };
  }

  /**
   * The wait for the next plan: until `over()` or the signal, every tick `reflex()` and, when it is silent, `dmn()`. Resolves when it is
   * over, with whatever was running stopped.
   */
  async gap(options: GapOptions): Promise<void> {
    const { clock, log } = this.options;
    const driver = new ReflexDriver(this.options.prims, clock, log, options.signal);
    options.onDriver?.(driver);
    try {
      while (!options.over() && !options.signal.aborted) {
        let snap: ReflexSnapshot | null = null;
        try {
          snap = (await this.capture({ kind: "waiting_plan", stance: "", target: "", dmnHint: options.dmnHint() })).snap;
        } catch (error) {
          if (notInGame(error)) throw new AbortedError("the game session ended");
        }
        if (options.over() || options.signal.aborted) break;
        if (snap) {
          const fromReflex = this.runtime.tickReflex(snap);
          let action = fromReflex.action;
          if (this.heldClearPocket(action, snap)) action = null;
          let source: "reflex" | "dmn" = "reflex";
          if (action?.type === "bandage" && this.bandageHeld(snap)) {
            this.logHeld(snap, "gap");
            action = null;
          }
          if (!action) {
            action = this.runtime.tickDmn(snap).action;
            source = "dmn";
          }
          options.onDecision?.(action, source);
          await driver.apply(action, source);
        }
        await clock.sleep(this.options.pollMs, options.signal).catch(() => undefined);
      }
    } finally {
      await driver.stop();
    }
  }
}
