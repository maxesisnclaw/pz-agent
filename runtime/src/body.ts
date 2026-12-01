/**
 * The runtime's side of the 60 Hz cerebellum (bridge 0.7.0): one order at a time, held by a renewed lease.
 *
 * The thinking layer is a 10–20 s brain; the bridge runs the body at frame rate. This module is the whole contract between
 * them: `run()` hands the cerebellum one immutable order (`POST /ctl/intent`, `ttlMs` 12 s), then every 250 ms reads
 * `GET /ctl/state`, renews the lease every 4 s (re-posting the same body keeps the running state machine and only extends the
 * lease), and ends when the body says so — arrived, no way in, a fuse (stamina / crowd / bleeding), nothing left to fight, or
 * the hand was taken away (a human key, a pause, a death). It never gives the hand back by itself: whoever started the run
 * (the executor) decides with `release()` whether the next step still wants the body, because the cerebellum force-stops any
 * timed action the game is running the moment it holds a move input.
 *
 * There is no walking or swinging in here, no polling of `/state` for positions and no blind retry: that all lives in the
 * bridge now.
 */

import { BridgeError } from "./bridge-client";
import type { BridgeApi, CtlIntentRequest, CtlIntentView, CtlState } from "./bridge-types";
import { AbortedError, silentLog, systemClock, type Clock, type LogFn } from "./infra";

export interface BodyTiming {
  /** Lease of every order (the bridge keeps the hand for this long without a renewal). */
  ttlMs: number;
  /** How often the same order is posted again. */
  renewMs: number;
  /** How often `/ctl/state` is read. */
  pollMs: number;
  /** How long an order may sit unadopted (a paused game, a world that is loading) before the run gives up. */
  pendingMs: number;
  /** A fight order ends this long after the last zombie (standing or fallen) left the pocket. */
  calmMs: number;
  /** ...and one that never had a zombie in its pocket ends after this long. */
  emptyMs: number;
  /** ...and one whose pocket only holds zombies that are neither close nor closing in (and no fallen one to finish) ends after this long. */
  idleMs: number;
}

export const DEFAULT_BODY_TIMING: BodyTiming = { ttlMs: 12_000, renewMs: 4_000, pollMs: 250, pendingMs: 4_000, calmMs: 1_500, emptyMs: 900, idleMs: 4_000 };

/** The cerebellum's own fuses, in the words the plan's events use: stamina → low_endurance, crowd → zombie_2plus, bleeding → bleeding, no_progress → a blocked fight. */
export type FuseKind = "stamina" | "crowd" | "bleeding" | "blocked" | "trapped" | "stalled";

export function fuseKindOf(reason: string): FuseKind | null {
  if (reason === "stamina") return "stamina";
  if (reason === "bleeding") return "bleeding";
  if (reason.startsWith("too_many")) return "crowd";
  if (reason === "retreat_blocked") return "blocked";
  if (reason === "trapped_indoors") return "trapped";
  if (reason === "no_progress") return "stalled";
  return reason ? "blocked" : null;
}

export type BodyEnd =
  /** A navigation order finished at the goal (`reason`: entered_building, reached, blocked_short). */
  | { kind: "arrived"; reason: string; state: CtlState }
  /** The route does not exist or broke down (`no_entrance`, `unreachable`, `no_building`, `stalled`, `timeout`, …). */
  | { kind: "failed"; reason: string; state: CtlState }
  /**
   * A combat order with nothing left to fight for `calmMs` (or nothing there at all: `sawZombies` false). `walled` counts the zombies
   * the bridge left out of the pocket because a wall or a shut door is between them and the character; `idle` says the order ended
   * with zombies still in the pocket that were neither close nor coming (a stand-off the fight cannot win by waiting).
   */
  | { kind: "calm"; sawZombies: boolean; walled: number; idle: boolean; state: CtlState }
  /** A peel_retreat that got clear. */
  | { kind: "peeled"; state: CtlState }
  /** The cerebellum's fuse blew: the body is already disengaging, the thinking layer must pick the tactic. */
  | { kind: "fuse"; fuse: FuseKind; reason: string; state: CtlState }
  /** The hand was taken away or lost (`human_takeover`, `paused`, `dead`, `lease_expired`, `replaced`, `faulted`). */
  | { kind: "lost"; reason: string; state: CtlState | null }
  /** The order was never adopted. */
  | { kind: "not_adopted"; state: CtlState | null }
  /** The run's own deadline. */
  | { kind: "timeout"; state: CtlState | null };

export interface RunOptions {
  /** Combat: end with `calm` after this long without a zombie in the pocket. Left out = a navigation order. */
  calmMs?: number;
  /** Combat: a pocket that is empty from the start ends after this long as `calm` with `sawZombies: false`. */
  emptyMs?: number;
  /** Combat: a pocket whose zombies are all idle (not close, not closing in, nothing fallen to finish) ends after this long as `calm`. */
  idleMs?: number;
  /** Ends the run with `timeout` after this long. */
  deadlineMs?: number;
}

const notInGame = (error: unknown): boolean => error instanceof BridgeError && error.notInGame;

/** Key-sorted JSON, so two objects compare equal whatever order the bridge wrote their keys in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The bridge's own test for a renewal (`Intent.sameShape`): same kind, stance, anchor and params; seq and lease do not count. */
function sameOrder(live: CtlIntentView, request: CtlIntentRequest): boolean {
  return live.kind === request.kind && (request.stance === undefined || live.stance === request.stance) && canonical(live.anchor ?? {}) === canonical(request.anchor ?? {}) && canonical(live.params ?? {}) === canonical(request.params ?? {});
}

export class BodyLink {
  readonly timing: BodyTiming;
  private readonly clock: Clock;
  private readonly log: LogFn;
  /** Orders and releases leave in the order they were asked for, whatever the network does. */
  private chain: Promise<unknown> = Promise.resolve();
  private heldFlag = false;
  /** Bumped by every `run`: a run that finds a newer one gone past it falls silent without touching the hand. */
  private epoch = 0;

  constructor(private readonly bridge: BridgeApi, options: { timing?: Partial<BodyTiming>; clock?: Clock; log?: LogFn } = {}) {
    this.timing = { ...DEFAULT_BODY_TIMING, ...options.timing };
    this.clock = options.clock ?? systemClock;
    this.log = options.log ?? silentLog;
  }

  /** Whether an order of ours may still hold the hand (set by a run, cleared when the bridge gave the hand back or `release` did). */
  get held(): boolean {
    return this.heldFlag;
  }

  /**
   * Gives the hand back now, if we hold it (a no-op otherwise, so it is cheap to call on every step boundary). Never throws:
   * a bridge that is gone has nothing left to release.
   */
  release(reason: string): Promise<void> {
    if (!this.heldFlag) return Promise.resolve();
    this.heldFlag = false;
    this.log("body_release", { reason });
    const job = this.chain.then(() => this.bridge.ctlRelease(reason)).then(
      () => undefined,
      () => undefined,
    );
    this.chain = job;
    return job;
  }

  private post(intent: CtlIntentRequest): Promise<{ seq: number }> {
    const job = this.chain.then(() => this.bridge.ctlIntent({ ...intent, ttlMs: this.timing.ttlMs }));
    this.chain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  /**
   * Hand the cerebellum `intent` and hold the lease until the order ends. Throws `AbortedError` when `signal` fires (the caller
   * releases or hands over), and lets a `BridgeError` of the very first post through (a faulted component answers 409).
   */
  async run(intent: CtlIntentRequest, signal: AbortSignal, options: RunOptions = {}): Promise<BodyEnd> {
    const end = await this.runOrder(intent, signal, options);
    this.log("body_end", { kind: intent.kind, stance: intent.stance, end: end.kind, ...("reason" in end ? { reason: end.reason } : {}) });
    return end;
  }

  private async runOrder(intent: CtlIntentRequest, signal: AbortSignal, options: RunOptions): Promise<BodyEnd> {
    const epoch = ++this.epoch;
    const stale = (): boolean => epoch !== this.epoch;
    const check = (): void => {
      if (signal.aborted || stale()) throw new AbortedError("body order stopped");
    };
    check();
    const before = await this.bridge.ctlState().catch(() => null);
    check();
    const baseline = { frame: before?.lastRelease?.frame ?? 0, atMs: before?.lastRelease?.atMs ?? 0 };
    const first = await this.post(intent);
    this.heldFlag = true;
    const mine = new Set<number>([first.seq]);
    const startedAt = this.clock.now();
    let lastRenewAt = startedAt;
    let seen = false;
    let calmSince: number | null = null;
    let idleSince: number | null = null;
    let sawZombies = false;
    let failures = 0;
    this.log("body_order", { kind: intent.kind, stance: intent.stance, anchor: intent.anchor, params: intent.params });
    for (;;) {
      await this.clock.sleep(this.timing.pollMs, signal);
      check();
      const now = this.clock.now();
      let state: CtlState;
      try {
        state = await this.bridge.ctlState();
      } catch (error) {
        if (notInGame(error)) throw new AbortedError("the game session ended");
        failures += 1;
        if (failures >= 6) return { kind: "lost", reason: "bridge_unreachable", state: null };
        continue;
      }
      check();
      failures = 0;
      const live = state.intent !== null && state.intent !== undefined;
      // Re-posting the very body that is already the bridge's order only extends its lease (`Intent.sameShape`): the running order
      // keeps the seq it was adopted with, so a live order of the same shape is ours whatever seq it carries (soak-v2: every kite
      // round after a fuse read "replaced" at once and the run never saw the order it was holding).
      if (live && !mine.has(state.intent!.seq) && sameOrder(state.intent!, intent)) mine.add(state.intent!.seq);
      if (live && mine.has(state.intent!.seq)) seen = true;
      else if (live) {
        // another order took the hand (a newer plan, a tool): this run is over and must not touch it
        this.heldFlag = false;
        return { kind: "lost", reason: "replaced", state };
      }
      if (state.faulted) {
        this.heldFlag = false;
        return { kind: "lost", reason: "faulted", state };
      }
      const released = !live && (state.lastRelease.frame > baseline.frame || state.lastRelease.atMs > baseline.atMs);
      // the lease: the same body again, every renewMs, while the order is still ours
      if (live && now - lastRenewAt >= this.timing.renewMs) {
        lastRenewAt = now;
        try {
          const again = await this.post(intent);
          mine.add(again.seq);
          this.log("body_renew", { kind: intent.kind, stance: intent.stance, seq: again.seq });
        } catch (error) {
          if (notInGame(error)) throw new AbortedError("the game session ended");
        }
        check();
      }
      if (intent.kind === "combat") {
        let fuse = state.combat?.fused === true && (seen || released) ? state.combat.fuseReason : "";
        // A retreat is the answer to a fuse, never its victim (soak-v2-final gen 32: the fuse flag of a bleeding retreat stays set until the
        // next order is configured, so every re-posted peel_retreat "fused" again at once, four times in a second, and the body never
        // got far enough away to dress the wound). Only the one thing a retreat cannot do by itself is still news: trapped indoors.
        if (fuse && intent.stance === "peel_retreat" && fuseKindOf(fuse) !== "trapped") fuse = "";
        if (fuse) {
          const kind = fuseKindOf(fuse) ?? "blocked";
          this.log("body_fuse", { fuse: kind, reason: fuse });
          // the body is disengaging on its own: the hand is the bridge's until it says it is clear, the plan answers the event
          if (released) this.heldFlag = false;
          return { kind: "fuse", fuse: kind, reason: fuse, state };
        }
      }
      if (released) {
        this.heldFlag = false;
        const reason = state.lastRelease.reason;
        if (reason === "nav_arrived") return { kind: "arrived", reason: state.navigator?.reason || "reached", state };
        if (reason === "nav_failed") return { kind: "failed", reason: state.navigator?.reason || "failed", state };
        if (reason === "peeled" || reason === "fuse_cleared") return { kind: "peeled", state };
        return { kind: "lost", reason, state };
      }
      if (!live) {
        // not adopted yet (the next rendered frame takes it) — or the game is not running frames
        if (now - startedAt >= this.timing.pendingMs) {
          this.heldFlag = false;
          return { kind: "not_adopted", state };
        }
        continue;
      }
      if (intent.kind === "combat" && options.calmMs !== undefined) {
        // `tracked` is what the bridge can reach: zombies behind a wall or a shut door are not in it (they are `walled`); `active` is
        // what is close, closing in, or lying within reach to finish (an old bridge has no such field: everything tracked counts)
        const pocket = state.pocket;
        const standing = pocket?.standing ?? 0;
        const tracked = pocket?.tracked ?? 0;
        const empty = tracked === 0 && standing === 0;
        const idle = !empty && (pocket?.active ?? tracked) === 0;
        if (!empty) sawZombies = true;
        if (!empty && !idle) {
          calmSince = null;
          idleSince = null;
        } else if (idle) {
          calmSince = null;
          idleSince ??= now;
          if (options.idleMs !== undefined && now - idleSince >= options.idleMs) return { kind: "calm", sawZombies: true, walled: pocket?.walled ?? 0, idle: true, state };
        } else {
          idleSince = null;
          calmSince ??= now;
          const needed = sawZombies ? options.calmMs : (options.emptyMs ?? options.calmMs);
          if (now - calmSince >= needed) return { kind: "calm", sawZombies, walled: pocket?.walled ?? 0, idle: false, state };
        }
      }
      if (options.deadlineMs !== undefined && now - startedAt >= options.deadlineMs) return { kind: "timeout", state };
    }
  }
}
