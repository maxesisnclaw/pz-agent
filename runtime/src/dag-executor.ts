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
import type { ActiveMove, BridgeApi, DoorEntry, GameItem, PlayerState, WorldContainer, ZombieSighting } from "./bridge-types";
import { AbortedError, silentLog, systemClock, type Clock, type LogFn } from "./infra";
import {
  askTargetAction,
  DAG_EVENTS,
  EVENT_LABELS,
  isAskTarget,
  planView,
  type CompiledPlan,
  type DagAction,
  type DagEvent,
  type DagNode,
  type PlanNodeState,
  type PlanProgress,
  type PlanView,
  type WhileThinkingAction,
} from "./plan-dag";
import { bestMeleeWeapon, STOMP_RANGE, swingRange, usableWeapon } from "./skills/combat";
import { bleedingParts, isWalledOff, zombiesWithin } from "./world";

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
}

const CARRIED = "inventory";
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
  not_safe: "这里不安全，睡不着",
  no_room: "那个箱子装不下了",
  not_a_bag: "那不是背包",
  not_a_weapon: "那不是武器",
  not_equippable: "那件东西穿不上",
  not_allowed: "游戏不让动这个箱子",
  no_target: "身边没有能下手的目标",
  target_out_of_reach: "差一点距离，打不到",
  too_far_to_stomp: "离得太远，踩不到",
  window_barricaded: "这扇窗钉了木板",
  window_locked: "这扇窗锁着",
  not_a_window: "那是门不是窗",
  player_dead: "人已经不在了",
  no_safehouse: "还没登记安全屋",
};
const codeWord = (code: string): string => CODE_WORDS[code] ?? code;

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
  private nodeAbort: AbortController | null = null;
  private whileAbort: AbortController | null = null;
  private planWaiter: (() => void) | null = null;
  private lastWakeAt = 0;
  /** Persistent live conditions already handed to the thinking layer, with the signature they had then. */
  private readonly knownLive = new Map<DagEvent, string>();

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
    this.planValue = plan;
    this.states = Object.fromEntries(plan.nodes.map((node) => [node.id, "pending" as PlanNodeState]));
    this.pointer = 0;
    this.currentNodeId = null;
    this.hitEvent = null;
    this.thinking = false;
    this.whileThinking = null;
    this.triggerNote = null;
    this.releasePlanWaiter();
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
    this.releasePlanWaiter();
    this.knownLive.clear();
    if (hadWork) await this.bridge.stop().catch(() => undefined);
    this.log("plan_stopped", { reason, hadWork });
  }

  // ---- the loop ---------------------------------------------------------------------------------------------------

  private startLoop(): void {
    if (this.loopPromise) return;
    this.loopPromise = this.loop().finally(() => {
      this.loopPromise = null;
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
        this.states[node.id] = "done";
        this.hitEvent = outcome.event;
        this.log("plan_node_done", { id: node.id, event: outcome.event, note: outcome.note, source: outcome.source });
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
          await this.suspend(node, outcome.event, askTargetAction(target) ?? plan.defaultWhileThinking, outcome.source, outcome.note);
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
    this.planValue = null;
    this.currentNodeId = null;
    this.thinking = false;
    this.whileThinking = null;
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

  /** Wake the thinking layer, do the while-thinking action at once, then wait for the next plan. */
  private async suspend(node: DagNode, event: DagEvent, whileThinking: WhileThinkingAction, source: "result" | "live", detail: string | null = null): Promise<void> {
    const plan = this.planValue!;
    const generation = this.generation;
    const step = plan.nodes.indexOf(node) + 1;
    // Why the step ended travels with the wake: "被挡住" alone cannot be acted on. A live condition's own text is
    // about what is happening now and would only repeat the event label, so only a step's own result carries it.
    const reason = source === "result" && event !== "ok" && detail ? `（${detail}）` : "";
    const note = event === "ok" ? `第 ${step} 步「${node.label}」做完了，等你安排下一步` : `第 ${step} 步「${node.label}」遇到“${EVENT_LABELS[event]}”${reason}`;
    this.thinking = true;
    this.whileThinking = whileThinking;
    this.triggerNote = note;
    this.lastWakeAt = this.clock.now();
    this.log("plan_wake_l2", { node: node.id, event, whileThinking, source });
    this.deps.onAskL2({ plan, nodeId: node.id, nodeLabel: node.label, event, whileThinking, source, note });
    if (whileThinking !== "hold_and_finish") {
      const abort = new AbortController();
      this.whileAbort = abort;
      try {
        await this.runWhileThinking(whileThinking, abort.signal);
      } catch {
        // the while action failing changes nothing: the thinking layer is already on its way
      } finally {
        this.whileAbort = null;
      }
    }
    if (this.whileThinking === whileThinking) this.whileThinking = null;
    await this.waitForPlan(generation);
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

  private async runNode(node: DagNode, generation: number): Promise<{ event: DagEvent; source: "result" | "live"; note: string }> {
    const abort = new AbortController();
    this.nodeAbort = abort;
    const signal = abort.signal;
    let finished = false;
    let outcome: ActionOutcome = { ok: false, note: "not started" };
    let failure: unknown = null;
    const actionPromise = this.runAction(node.action, signal).then(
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
        const live = await this.detectLiveEvent(generation, signal);
        if (live && !this.isAddressedBy(node.action, live.event)) {
          const target = node.branches[live.event];
          const whileAction = askTargetAction(target);
          if (whileAction === "hold_and_finish") {
            // the author wants this step finished first; the thinking layer is woken once it is
            if (!held) held = { event: live.event, signature: live.signature, target };
          } else {
            this.rememberLive(live);
            await this.interrupt(abort);
            return { event: live.event, source: "live", note: `执行中遇到“${EVENT_LABELS[live.event]}”，停在原地等新安排` };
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
    }
    if (failure && notInGame(failure)) throw new AbortedError("the game session ended");
    if (held) {
      this.rememberLive(held);
      return { event: held.event, source: "live", note: `“${EVENT_LABELS[held.event]}”发生在这一步后面，等我把手头做完` };
    }
    if (failure) {
      const failed = outcomeOf(failure);
      this.log("plan_action_failed", { id: node.id, type: node.action.type, code: failed.code, note: failed.note });
      return { event: "blocked", source: "result", note: failed.note };
    }
    return { event: outcome.ok ? "ok" : "blocked", source: "result", note: outcome.note };
  }

  /** Stop the running action now: 0-delay jump, or hand-over to the while-thinking action. */
  private async interrupt(abort: AbortController): Promise<void> {
    abort.abort();
    await this.bridge.stop().catch(() => undefined);
  }

  /** The first live condition that holds, most urgent first; `null` when nothing is wrong. */
  private async detectLiveEvent(generation: number, signal: AbortSignal): Promise<{ event: DagEvent; signature: string | null } | null> {
    let state: PlayerState;
    try {
      state = await this.bridge.state();
    } catch (error) {
      if (notInGame(error)) throw new AbortedError("the game session ended");
      return null;
    }
    this.assertCurrent(generation, signal);
    const touching = zombiesWithin(state, TOUCH_RADIUS).filter((zombie) => zombie.meleeReachable ?? (state.isOutside || zombie.sameBuilding !== false));
    if (touching.length >= 2) return { event: "zombie_2plus", signature: null };
    if (touching.length === 1) return { event: "zombie_1", signature: null };
    // Bleeding and low endurance are states, not moments: once the thinking layer has been handed one, the same one is
    // not news again until it changes (another part starts bleeding). Found live 2026-11-29: a bleeding character that
    // sat down was interrupted on every step, so each wait plan was cut at once and the model re-planned the same sit,
    // 100+ times at one paid run every 7 seconds.
    const bleeding = bleedingParts(state).map((injury) => injury.part).sort().join("|");
    if (bleeding && this.knownLive.get("bleeding") !== bleeding) return { event: "bleeding", signature: bleeding };
    const seen = zombiesWithin(state, SIGHT_RADIUS);
    if (seen.some((zombie) => zombie.targetsPlayer)) return { event: "spotted", signature: null };
    if (seen.length > 0) return { event: "zombie_unaware", signature: null };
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
        await this.fightNearest({ type: "fight_nearest", maxSwings: 2 }, signal);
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

  private async runAction(action: DagAction, signal: AbortSignal): Promise<ActionOutcome> {
    switch (action.type) {
      case "move_to":
        return this.moveTo(action, signal);
      case "flee":
        return this.flee(action, signal);
      case "door":
        return this.door(action, signal);
      case "climb_window":
        return this.climbWindow(action.key, signal);
      case "fight_nearest":
        return this.fightNearest(action, signal);
      case "loot_nearby":
        return this.lootNearby(action, signal);
      case "store_loot":
        return this.storeLoot(action, signal);
      case "equip_weapon":
        return this.equipWeapon(action.itemId, signal);
      case "wear_clothing":
        return this.wearClothing(action.itemId, signal);
      case "maintain_needs":
        return this.maintainNeeds(action, signal);
      case "sleep":
        return this.sleep(action.bedKey, signal);
      case "watch_tv":
        return this.watchTv(action.tvKey, signal);
      case "wait":
        return this.wait(action, signal);
    }
  }

  private async state(signal: AbortSignal): Promise<PlayerState> {
    const state = await this.bridge.state();
    if (signal.aborted) throw new AbortedError();
    return state;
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

  private async walkTo(target: { x: number; y: number; z: number }, options: { run?: boolean; arrivalRadius?: number; timeoutMs?: number }, signal: AbortSignal): Promise<{ ok: boolean; note: string }> {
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
        return { ok: false, note: "走路超时" };
      }
      await this.clock.sleep(this.pollMs, signal);
      const state = await this.bridge.state();
      move = state.activeMove;
      if (moveId !== undefined && move.moveId !== undefined && move.moveId !== moveId) return { ok: false, note: "被另一段路覆盖" };
    }
    return { ok: move.status === "arrived", note: `走路结果：${move.status}${move.reason ? `（${move.reason}）` : ""}` };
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
    return { ok: true, note: `${action.key} 的${action.op}做完了` };
  }

  private async climbWindow(key: string, signal: AbortSignal): Promise<ActionOutcome> {
    const before = await this.state(signal);
    await this.bridge.climbWindow(key);
    const deadline = this.clock.now() + 15_000;
    let idlePolls = 0;
    while (this.clock.now() < deadline) {
      if (signal.aborted) throw new AbortedError();
      await this.clock.sleep(this.pollMs, signal);
      const after = await this.bridge.state();
      if (after.x !== before.x || after.y !== before.y || after.z !== before.z || after.isOutside !== before.isOutside) {
        return { ok: true, note: `翻过了 ${key}` };
      }
      idlePolls = after.currentActions.length === 0 && after.activeMove.status !== "moving" ? idlePolls + 1 : 0;
      if (idlePolls >= 2 && this.clock.now() > deadline - 12_000) return { ok: true, note: `翻 ${key} 的动作做完了` };
    }
    return { ok: false, note: `翻 ${key} 之后位置没变`, code: "climb_stalled" };
  }

  /**
   * A fight the plan asked for, with the 0.5.1 rules the live run taught: clear the queue first, equip the best melee
   * weapon, walk inside the game's own reach (`meleeReach`) before swinging, prone targets inside the stomp distance,
   * and retry a hit-stun refusal instead of giving up.
   */
  private async fightNearest(action: Extract<DagAction, { type: "fight_nearest" }>, signal: AbortSignal): Promise<ActionOutcome> {
    let state = await this.state(signal);
    if (state.currentActions.length > 0 || state.activeMove.status === "moving") {
      await this.bridge.stop().catch(() => undefined);
      await this.waitIdle(signal, 4_000);
      state = await this.state(signal);
    }
    if (!usableWeapon(state)) {
      const inventory = await this.bridge.inventory().catch(() => null);
      const best = inventory ? bestMeleeWeapon(inventory.items) : null;
      if (best) {
        try {
          await this.bridge.equipWeapon(best.item.id);
          await this.waitIdle(signal, 15_000);
          state = await this.state(signal);
        } catch (error) {
          if (notInGame(error)) throw new AbortedError();
          this.log("plan_equip_failed", { item: best.item.id, code: httpCode(error) });
        }
      }
    }
    const maxSwings = action.maxSwings ?? 6;
    let swings = 0;
    let kills = 0;
    let approach = 0;
    let stall = 0;
    let lastDistance = Number.POSITIVE_INFINITY;
    const deadline = this.clock.now() + 25_000;
    while (this.clock.now() < deadline && swings < maxSwings) {
      if (signal.aborted) throw new AbortedError();
      state = await this.state(signal);
      // everything close enough to walk to and swing at; a zombie behind a wall or a shut door is not a fight
      const candidates = state.nearestZombies.filter((zombie) => zombie.floor === state.z && zombie.distance <= 6 && !isWalledOff(zombie));
      const target = action.targetId !== undefined ? candidates.find((zombie) => zombie.id === action.targetId) ?? candidates[0] : candidates[0];
      if (!target) return { ok: kills > 0, note: kills > 0 ? `打倒 ${kills} 只，附近没有别的僵尸了` : "附近没有能打的僵尸", code: kills > 0 ? undefined : "no_target" };
      const reach = swingRange(state);
      const prone = target.knockedDown === true;
      if (target.distance > reach || (prone && target.distance >= STOMP_RANGE)) {
        if (approach >= 3) return { ok: false, note: "够不到那只僵尸", code: "out_of_reach" };
        approach += 1;
        const walked = await this.walkTo(
          { x: target.x, y: target.y, z: state.z },
          { arrivalRadius: prone ? 0.55 : Math.max(0.3, reach - 0.25), timeoutMs: 6_000 },
          signal,
        );
        if (!walked.ok) this.log("plan_fight_approach_short", { note: walked.note });
        continue;
      }
      const mode = prone ? "stomp" : usableWeapon(state) ? "melee" : "shove";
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
        if (approach >= 3) return { ok: kills > 0, note: "挥了几次都没打中（可能隔着门或墙）", code: refusals > 0 ? "attack_refused" : "blocked_by_obstacle" };
        continue;
      }
      swings += 1;
      if (reply.kills > 0) {
        kills += reply.kills;
        stall = 0;
        const crowded = candidates.length >= 3;
        this.deps.onKill?.(crowded ? "crowded" : "solo");
        this.log("plan_kill", { targetId: reply.targetId, mode: reply.mode, kills, crowded });
        continue;
      }
      if (reply.mode === "none") return { ok: kills > 0, note: "这一下什么都没做（没有武器也没有推）", code: "attack_refused" };
      stall = !reply.targetKnockedDown && Math.abs(reply.distance - lastDistance) < 0.25 ? stall + 1 : 0;
      lastDistance = reply.distance;
      if (stall >= 3) return { ok: kills > 0, note: `挥了 ${swings} 次都没打中（可能隔着门或墙）`, code: "blocked_by_obstacle" };
      await this.clock.sleep(Math.max(60, this.pollMs), signal);
    }
    return { ok: kills > 0, note: kills > 0 ? `打倒 ${kills} 只僵尸，挥了 ${swings} 次` : `挥了 ${swings} 次，一只也没倒`, code: kills > 0 ? undefined : "no_kill" };
  }

  private async lootNearby(action: Extract<DagAction, { type: "loot_nearby" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const containers = (await this.bridge.containers(6, { includeFloor: true, includeVehicles: true })).containers;
    const target = action.containerKey
      ? containers.find((container) => container.containerKey === action.containerKey)
      : containers.filter((container) => container.items.length > 0).sort((a, b) => a.distance - b.distance)[0];
    if (!target) return { ok: false, note: action.containerKey ? `现场没有 ${action.containerKey} 这个箱子` : "附近没有能翻的箱子", code: "container_not_found" };
    const wanted = action.take ?? target.items.filter((item) => !item.food?.rotten).map((item) => item.id);
    const limit = action.maxItems ?? 3;
    let taken = 0;
    const notes: string[] = [];
    for (const itemId of wanted.slice(0, limit)) {
      if (signal.aborted) throw new AbortedError();
      const state = await this.state(signal);
      if (state.maxWeight > 0 && state.inventoryWeight / state.maxWeight >= 0.95) {
        notes.push("背包快满了");
        break;
      }
      try {
        await this.bridge.transferItem({ itemId, from: target.containerKey, to: CARRIED });
        const idle = await this.waitIdle(signal, 8_000);
        if (!idle) notes.push(`${itemId} 拿取超时`);
        else taken += 1;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        notes.push(`${itemId}: ${code ?? (error as Error).message}`);
        if (code === "no_room") break;
      }
    }
    const note = taken > 0 ? `从 ${target.containerKey} 拿了 ${taken} 件${notes.length ? `（${notes.join("；")}）` : ""}` : `一件也没拿到：${notes.join("；") || "箱子是空的"}`;
    return { ok: taken > 0, note, code: taken > 0 ? undefined : "nothing_taken" };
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
    for (const item of movable) {
      if (signal.aborted) throw new AbortedError();
      try {
        await this.bridge.transferItem({ itemId: item.id, from: CARRIED, to: target.containerKey });
        const idle = await this.waitIdle(signal, 8_000);
        if (idle) stored += 1;
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        const code = httpCode(error);
        if (code === "no_room" || code === "not_allowed") break;
        this.log("plan_store_failed", { item: item.id, code });
      }
    }
    return { ok: stored > 0, note: stored > 0 ? `把 ${stored} 件东西放进了 ${target.containerKey}` : `一件也没放进去（${target.containerKey} 满了或打不开）`, code: stored > 0 ? undefined : "nothing_stored" };
  }

  private async equipWeapon(itemId: number | undefined, signal: AbortSignal): Promise<ActionOutcome> {
    const inventory = await this.bridge.inventory();
    const chosen: GameItem | undefined = itemId !== undefined ? inventory.items.find((item) => item.id === itemId) : bestMeleeWeapon(inventory.items)?.item;
    if (!chosen) return { ok: false, note: itemId !== undefined ? `身上没有编号 ${itemId} 的东西` : "身上没有能用的近战武器", code: "no_weapon" };
    if (!chosen.weapon) return { ok: false, note: `${chosen.name} 不是武器`, code: "not_a_weapon" };
    await this.bridge.equipWeapon(chosen.id);
    const idle = await this.waitIdle(signal, 15_000);
    if (!idle) return { ok: false, note: "武器一直没拿到手上" };
    return { ok: true, note: `拿起了 ${chosen.name}` };
  }

  private async wearClothing(itemId: number | undefined, signal: AbortSignal): Promise<ActionOutcome> {
    const inventory = await this.bridge.inventory();
    const wearable = (item: GameItem): boolean => item.clothing?.bodyLocation !== undefined || item.bag !== undefined;
    const chosen: GameItem | undefined = itemId !== undefined ? inventory.items.find((item) => item.id === itemId) : inventory.items.find((item) => wearable(item) && !item.equipped);
    if (!chosen) return { ok: false, note: itemId !== undefined ? `身上没有编号 ${itemId} 的衣物` : "身上没有能穿的衣物", code: "no_clothing" };
    if (!wearable(chosen)) return { ok: false, note: `${chosen.name} 穿不上`, code: "not_equippable" };
    await this.bridge.wearItem(chosen.id);
    const idle = await this.waitIdle(signal, 15_000);
    if (!idle) return { ok: false, note: "穿衣动作一直没做完" };
    return { ok: true, note: `穿上了 ${chosen.name}` };
  }

  private async maintainNeeds(action: Extract<DagAction, { type: "maintain_needs" }>, signal: AbortSignal): Promise<ActionOutcome> {
    const state = await this.state(signal);
    const bandage = action.bandage ?? bleedingParts(state).length > 0;
    const eat = action.eat ?? state.hunger > 0.25;
    const drink = action.drink ?? state.thirst > 0.25;
    const notes: string[] = [];
    let done = 0;
    if (bandage) {
      try {
        await this.bridge.bandage();
        if (await this.waitIdle(signal)) done += 1;
        else notes.push("包扎超时");
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        notes.push(`包扎：${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}`);
      }
    }
    if (eat) {
      try {
        await this.bridge.eat();
        if (await this.waitIdle(signal)) done += 1;
        else notes.push("吃东西超时");
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        notes.push(`吃：${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}`);
      }
    }
    if (drink) {
      try {
        await this.bridge.drink();
        if (await this.waitIdle(signal)) done += 1;
        else notes.push("喝水超时");
      } catch (error) {
        if (notInGame(error)) throw new AbortedError();
        notes.push(`喝：${httpCode(error) ? codeWord(httpCode(error)!) : (error as Error).message}`);
      }
    }
    if (!bandage && !eat && !drink) return { ok: true, note: "暂时不用吃喝包扎" };
    return { ok: done > 0, note: done > 0 ? `处理了 ${done} 件事${notes.length ? `（${notes.join("；")}）` : ""}` : `什么也没做成：${notes.join("；")}`, code: done > 0 ? undefined : "needs_failed" };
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

  private async watchTv(tvKey: string | undefined, signal: AbortSignal): Promise<ActionOutcome> {
    const tvs = (await this.bridge.tvs(10).catch(() => null))?.tvs ?? [];
    const tv = tvKey ? tvs.find((entry) => entry.objectKey === tvKey) : tvs.filter((entry) => entry.powered).sort((a, b) => a.distance - b.distance)[0];
    if (!tv) return { ok: false, note: tvKey ? `现场没有 ${tvKey} 这台电视` : "附近没有通电的电视", code: "no_tv" };
    await this.bridge.tv({ objectKey: tv.objectKey, power: true });
    const idle = await this.waitIdle(signal, 10_000);
    return { ok: idle, note: idle ? `打开了 ${tv.objectKey}` : "电视一直没打开" };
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
   * An event the step itself is dealing with is not news: a fight step is *supposed* to have a zombie on it, and a
   * bandage step to be run by a bleeding character. Those two are the only ones — everything else interrupts.
   */
  private isAddressedBy(action: DagAction, event: DagEvent): boolean {
    // a fight step is *supposed* to have a zombie on it (or walking at it): those are not news, they are the job
    if (action.type === "fight_nearest") return event === "zombie_1" || event === "zombie_2plus" || event === "spotted" || event === "zombie_unaware";
    if (action.type === "maintain_needs" && action.bandage !== false) return event === "bleeding";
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
