import type { ActiveMove, BridgeApi, ContainersOptions, DoorEntry, GameItem, PlayerState } from "../bridge-types";
import { BridgeError } from "../bridge-client";
import type { ExploredBuildings } from "../explored";
import { AbortedError, type Clock, type CooldownLedger, type LogFn } from "../infra";
import type { L2Event } from "../events";
import type { Policy, Safehouse } from "../policy";
import type { OpportunisticScanner } from "../opportunistic";
import { distance2d, inSafehouse } from "../world";

export type TaskKind = "shelter_and_lock" | "scavenge_nearby" | "scavenge_neighborhood" | "unload_to_base" | "maintain_needs" | "read_book" | "watch_tv" | "opportunistic_grab" | "sleep" | "fight";

export interface SkillResult {
  /** `escalate` = L1 could not finish and needs L2 (locked container, nothing fits, no safehouse…). */
  status: "done" | "escalate" | "failed" | "aborted";
  summary: string;
  detail?: Record<string, unknown>;
}

export interface SkillContext {
  bridge: BridgeApi;
  clock: Clock;
  signal: AbortSignal;
  ledger: CooldownLedger;
  scanner: OpportunisticScanner;
  /** Which buildings the neighbourhood scavenger has been through. */
  explored: ExploredBuildings;
  log: LogFn;
  policy(): Policy;
  /** Fresh /state (also refreshes the engine's cached snapshot). */
  refresh(): Promise<PlayerState>;
  /** Latest cached state from the engine tick. */
  cached(): PlayerState | null;
  /** A carried or vehicle item went into a base box (feeds the shift report). */
  stored?(item: GameItem): void;
  /** A zombie died at the character's hands: solo (1–2 around) or crowded (a third one was already close). */
  kill?(kind: "solo" | "crowded"): void;
  emit(event: Omit<L2Event, "stateSeq" | "at">): void;
  report(progress: string): void;
  /** One plain-Chinese line for the owner's action feed (control surface / WebUI), not just the log. */
  feed?(text: string): void;
  /** Poll interval for waiting on game actions. */
  pollMs: number;
}

export function checkAborted(ctx: Pick<SkillContext, "signal">): void {
  if (ctx.signal.aborted) throw new AbortedError();
}

/**
 * Path-finding only works inside the map area the client has loaded (a few cells around the character); a target
 * farther away than this fails after a long, pointless walk, so skills refuse and hand the problem to L2.
 */
export const MAX_WALK_DISTANCE = 150;

export const tooFarToWalk = (from: { x: number; y: number }, to: { x: number; y: number }): boolean => Math.hypot(from.x - to.x, from.y - to.y) > MAX_WALK_DISTANCE;

/** Waits until the game's action queue is empty and no walk is running (two consecutive idle polls). */
export async function waitForActionsIdle(ctx: SkillContext, timeoutMs: number): Promise<{ idle: boolean; state: PlayerState }> {
  const deadline = ctx.clock.now() + timeoutMs;
  let idlePolls = 0;
  let state = await ctx.refresh();
  for (;;) {
    checkAborted(ctx);
    const busy = state.currentActions.length > 0 || state.activeMove.status === "moving";
    idlePolls = busy ? 0 : idlePolls + 1;
    if (idlePolls >= 2) return { idle: true, state };
    if (ctx.clock.now() >= deadline) return { idle: false, state };
    await ctx.clock.sleep(ctx.pollMs, ctx.signal);
    state = await ctx.refresh();
  }
}

export interface WalkOutcome {
  move: ActiveMove;
  arrived: boolean;
}

/** Non-blocking walk_to followed by polling, so an L0 abort (stop + signal) interrupts it immediately. */
export async function walkTo(
  ctx: SkillContext,
  target: { x: number; y: number; z: number },
  options: { clearance: number; timeoutMs?: number; run?: boolean; arrivalRadius?: number },
): Promise<WalkOutcome> {
  checkAborted(ctx);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const started = await ctx.bridge.walkTo({ ...target, minZombieClearance: options.clearance, run: options.run ?? false, timeoutMs, wait: false, arrivalRadius: options.arrivalRadius });
  const moveId = started.moveId;
  let move: ActiveMove = started;
  const deadline = ctx.clock.now() + timeoutMs + 2_000;
  while (move.status === "moving") {
    if (ctx.clock.now() >= deadline) {
      await ctx.bridge.stop();
      return { move: { ...move, status: "failed", reason: "walk supervisor timeout" }, arrived: false };
    }
    await ctx.clock.sleep(ctx.pollMs, ctx.signal);
    const state = await ctx.refresh();
    move = state.activeMove;
    if (moveId !== undefined && move.moveId !== undefined && move.moveId !== moveId) {
      return { move: { ...move, status: "failed", reason: "superseded by another move" }, arrived: false };
    }
  }
  return { move, arrived: move.status === "arrived" };
}

export interface TransferOutcome {
  ok: boolean;
  reason?: "no_room" | "not_allowed" | "unreachable" | "item_not_found" | "container_not_found" | "vehicle_locked" | "error" | "timeout";
  message?: string;
}

/** One native transfer: queue it, wait for the game to finish the action. */
export async function transferItem(ctx: SkillContext, args: { itemId: number; from: string; to: string }, timeoutMs = 30_000): Promise<TransferOutcome> {
  checkAborted(ctx);
  try {
    const reply = await ctx.bridge.transferItem(args);
    if (reply.accepted === false) return { ok: false, reason: "error", message: String(reply.note ?? "not accepted") };
  } catch (error) {
    if (error instanceof BridgeError && error.kind === "http") {
      const known = ["no_room", "not_allowed", "unreachable", "item_not_found", "container_not_found", "vehicle_locked"] as const;
      const reason = known.find((code) => code === error.code) ?? "error";
      return { ok: false, reason, message: error.message };
    }
    throw error;
  }
  const { idle } = await waitForActionsIdle(ctx, timeoutMs);
  return idle ? { ok: true } : { ok: false, reason: "timeout" };
}

/** Container list with the bridge's lazy server fetch settled (itemsPending → ask again). */
export async function readContainers(ctx: SkillContext, radius: number, attempts = 4, options: ContainersOptions = {}) {
  for (let attempt = 0; ; attempt++) {
    checkAborted(ctx);
    const reply = await ctx.bridge.containers(radius, options);
    const pending = reply.containers.some((container) => container.itemsPending);
    if (!pending || attempt + 1 >= attempts) return reply.containers;
    await ctx.clock.sleep(Math.max(ctx.pollMs, 300), ctx.signal);
  }
}

/**
 * The house's exterior doors and windows: the whole building when its map-stable id is known (`buildingDefId`, bridge
 * 0.4.2 — the id that survives a client restart), then the legacy `buildingId` query, and only then the 12-tile scan.
 */
export async function homeOpenings(ctx: SkillContext, safehouse: Safehouse): Promise<DoorEntry[]> {
  const usable = (doors: DoorEntry[]) => doors.filter((door) => door.z === safehouse.z && door.exterior !== false && !door.barricaded);
  const httpRefusal = (error: unknown) => error instanceof BridgeError && error.kind === "http" && !error.notInGame;
  if (safehouse.buildingDefId) {
    try {
      const reply = await ctx.bridge.doors(12, { buildingDefId: safehouse.buildingDefId });
      if (reply.doors.length > 0) return usable(reply.doors);
    } catch (error) {
      // an older bridge answers 400 for the buildingDefId query: fall through to the next lookup
      if (!httpRefusal(error)) throw error;
      ctx.log("home_openings_def_query_refused", { buildingDefId: safehouse.buildingDefId, message: (error as BridgeError).message });
    }
  }
  if (safehouse.buildingId != null) {
    try {
      const reply = await ctx.bridge.doors(12, { buildingId: safehouse.buildingId });
      if (reply.doors.length > 0) return usable(reply.doors);
    } catch (error) {
      // same for a stale buildingId: the radius scan below still works
      if (!httpRefusal(error)) throw error;
    }
  }
  return usable((await ctx.bridge.doors(12)).doors);
}

export interface ReturnOutcome {
  ok: boolean;
  /** How the character got in: it was already home, the plain walk worked, a door was unlocked and opened, or a window was climbed. */
  via: "already" | "walk" | "door" | "window" | "none";
  /** The opening that was actually used (a door opened with the key, or a window climbed through). */
  opening?: string;
  reason?: "too_far" | "unreachable";
  /** Every attempt in order, for the task detail and the log. */
  attempts: string[];
  /** Fresh state at the end (inside when ok). */
  state: PlayerState;
}

/**
 * Home in the sense the return helper verifies: strictly inside the safehouse's building, or — the walk demonstrably
 * reached the recorded point while the game says the character is not outside — inside the house too. The second half
 * keeps a policy whose `buildingId` is stale (written before a client restart, no `buildingDefId` yet) usable;
 * `isOutside` stays authoritative either way, so a walk that stopped on the street side never counts.
 */
export function reachedSafehouse(
  here: Pick<PlayerState, "x" | "y" | "z" | "buildingId" | "isOutside"> & { buildingDefId?: string | null },
  safehouse: Safehouse,
): boolean {
  return inSafehouse(here, safehouse) || (!here.isOutside && here.z === safehouse.z && distance2d(here.x, here.y, safehouse.x, safehouse.y) <= 1);
}

/**
 * Polls the building's opening list until one opening is in the wanted state. Found live (2026-11-28): an unlock that
 * the bridge accepted is confirmed by the server a moment later, and an `open` sent right behind it was answered
 * `locked; unlock it first` — the door was already unlocked, the client just did not know yet.
 */
async function waitForOpening(
  ctx: SkillContext,
  safehouse: Safehouse,
  objectKey: string,
  wanted: "unlocked" | "open",
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = ctx.clock.now() + timeoutMs;
  for (;;) {
    const fresh = (await homeOpenings(ctx, safehouse)).find((entry) => entry.objectKey === objectKey);
    if (!fresh) return false;
    if (wanted === "unlocked" ? !fresh.locked : fresh.open) return true;
    if (ctx.clock.now() >= deadline) return false;
    await ctx.clock.sleep(Math.max(200, Math.min(ctx.pollMs * 2, 600)), ctx.signal);
  }
}

/** Climb and wait: the climb is an animation that never appears in `currentActions`, so only the position tells. */
async function climbInside(ctx: SkillContext, windows: DoorEntry[], safehouse: Safehouse, attempts: string[]): Promise<ReturnOutcome | null> {
  for (const window of windows) {
    checkAborted(ctx);
    try {
      await ctx.bridge.climbWindow(window.objectKey);
      const deadline = ctx.clock.now() + 20_000;
      for (;;) {
        await ctx.clock.sleep(ctx.pollMs, ctx.signal);
        const state = await ctx.refresh();
        if (reachedSafehouse(state, safehouse)) {
          ctx.log("safehouse_return_entered", { key: window.objectKey, via: "window" });
          return { ok: true, via: "window", opening: window.objectKey, attempts, state };
        }
        if (ctx.clock.now() >= deadline) break;
      }
      attempts.push(`window ${window.objectKey}: climbed but still outside`);
    } catch (error) {
      if (!(error instanceof BridgeError && error.kind === "http" && !error.notInGame)) throw error;
      attempts.push(`window ${window.objectKey}: ${error.code ?? error.message}`);
      ctx.log("safehouse_return_window_refused", { key: window.objectKey, code: error.code, message: error.message });
    }
  }
  return null;
}

/**
 * Coming home leaves the way in open behind the character: the plain walk enters through a door the shelter pass left
 * ajar, and an opened door/window used to get back in is never pulled shut. Found live 2026-11-29: a zombie followed
 * that open front door into the safehouse's living room. Once inside, the opening just used is closed from the interior
 * side; a failure only costs a log line, and the character is never left standing outside a door it just shut.
 */
async function closeBehind(ctx: SkillContext, safehouse: Safehouse, outcome: ReturnOutcome): Promise<void> {
  const keys: string[] = [];
  if (outcome.via === "window") {
    if (outcome.opening) keys.push(outcome.opening);
  } else if (outcome.via === "door" || outcome.via === "walk") {
    // the door it came through first, then the other exterior doors still standing open (two at most)
    const open = (await homeOpenings(ctx, safehouse)).filter((entry) => entry.type === "door" && entry.open);
    const ordered = [...open].sort(
      (a, b) => Number(b.objectKey === outcome.opening) - Number(a.objectKey === outcome.opening) || a.distance - b.distance,
    );
    for (const entry of ordered) if (!keys.includes(entry.objectKey)) keys.push(entry.objectKey);
  }
  for (const objectKey of keys.slice(0, 2)) {
    checkAborted(ctx);
    try {
      await ctx.bridge.doorToggle({ objectKey, op: "close", preferSide: "inside" });
      await waitForActionsIdle(ctx, 10_000);
      ctx.log("safehouse_return_closed_behind", { key: objectKey, via: outcome.via });
    } catch (error) {
      ctx.log("safehouse_return_close_behind_failed", { key: objectKey, code: (error as BridgeError).code, message: (error as Error).message });
    }
  }
  // a close that ran from the wrong side must never end with the character outside its own door: step back in
  const after = await ctx.refresh().catch(() => null);
  if (after && after.isOutside) {
    ctx.log("safehouse_return_outside_after_close", { at: { x: after.x, y: after.y }, keys });
    try {
      if (outcome.opening) await ctx.bridge.doorToggle({ objectKey: outcome.opening, op: "open", preferSide: "inside" });
      await walkTo(ctx, safehouse, { clearance: 0, timeoutMs: 30_000 });
    } catch (error) {
      ctx.log("safehouse_return_reentry_failed", { message: (error as Error).message });
    }
  }
}

/**
 * Back into the safehouse from wherever the character stands, whatever state the house's own openings are in.
 *
 * The order is: plain walk to the recorded point → the house's own exterior doors (nearest locked one first: unlocked
 * with the key ring from the street, then opened, then walked through to its interior tile) → an unlocked, unbarricaded
 * window climbed through → give up and say so. Glass is never smashed: only `climbable` windows are candidates.
 *
 * Found live (2026-11-28): `shelter_and_lock` locks the safehouse's front door, and a scavenger coming home then
 * stopped «4 tiles short» in front of it — `could not get back to home` — although the key was in its pack. Every skill
 * that walks home goes through this helper so that cannot happen again.
 */
export async function returnToSafehouse(
  ctx: SkillContext,
  safehouse: Safehouse,
  options: { clearance?: number; timeoutMs?: number } = {},
): Promise<ReturnOutcome> {
  const attempts: string[] = [];
  let state = await ctx.refresh();
  if (reachedSafehouse(state, safehouse)) return { ok: true, via: "already", attempts, state };
  if (tooFarToWalk(state, safehouse)) return { ok: false, via: "none", reason: "too_far", attempts, state };

  /** Something to shut behind a character that has just come in; never turns a successful return into a failure. */
  const entered = async (outcome: ReturnOutcome): Promise<ReturnOutcome> => {
    if (outcome.ok && (outcome.via === "walk" || outcome.via === "door" || outcome.via === "window")) {
      try {
        await closeBehind(ctx, safehouse, outcome);
      } catch (error) {
        ctx.log("safehouse_return_close_behind_error", { via: outcome.via, message: (error as Error).message });
      }
    }
    return outcome;
  };

  ctx.report(`heading back to ${safehouse.name}`);
  const walked = await walkTo(ctx, safehouse, { clearance: options.clearance ?? 0, timeoutMs: options.timeoutMs ?? 90_000 });
  state = await ctx.refresh();
  if (reachedSafehouse(state, safehouse)) return entered({ ok: true, via: "walk", attempts, state });
  attempts.push(`walk ${walked.move.status}${walked.move.reason ? ` (${walked.move.reason})` : ""}`);
  ctx.log("safehouse_return_walk_short", {
    move: walked.move.status,
    reason: walked.move.reason,
    at: { x: state.x, y: state.y },
    isOutside: state.isOutside,
    buildingDefId: state.buildingDefId ?? null,
  });

  // the house's own openings: a locked exterior door is the normal case here (shelter_and_lock just locked them)
  const doors = (await homeOpenings(ctx, safehouse))
    .filter((door) => door.type === "door" && door.insideSquare)
    .sort((a, b) => Number(b.locked) - Number(a.locked) || a.distance - b.distance)
    .slice(0, 3);
  for (const door of doors) {
    checkAborted(ctx);
    try {
      if (door.locked) {
        // the key ring is in the pack: the game only needs the character next to the door (ISLockDoor with lock=false).
        // The unlock is confirmed by the server a moment later, so the state is re-read before the open.
        let unlocked = false;
        for (let attempt = 0; attempt < 2 && !unlocked; attempt++) {
          await ctx.bridge.doorToggle({ objectKey: door.objectKey, op: "unlock", preferSide: "any" });
          await waitForActionsIdle(ctx, 15_000);
          ctx.log("safehouse_return_unlock_sent", { key: door.objectKey, attempt: attempt + 1 });
          unlocked = await waitForOpening(ctx, safehouse, door.objectKey, "unlocked", attempt === 0 ? 8_000 : 5_000);
        }
        if (!unlocked) {
          attempts.push(`door ${door.objectKey}: still locked after unlocking`);
          ctx.log("safehouse_return_still_locked", { key: door.objectKey });
          continue;
        }
        ctx.log("safehouse_return_unlocked", { key: door.objectKey });
      }
      if (!door.open) {
        await ctx.bridge.doorToggle({ objectKey: door.objectKey, op: "open", preferSide: "any" });
        await waitForActionsIdle(ctx, 15_000);
        if (!(await waitForOpening(ctx, safehouse, door.objectKey, "open", 5_000))) {
          attempts.push(`door ${door.objectKey}: did not open`);
          ctx.log("safehouse_return_not_opened", { key: door.objectKey });
          continue;
        }
      }
      const inside = door.insideSquare!;
      await walkTo(ctx, { x: inside.x + 0.5, y: inside.y + 0.5, z: inside.z }, { clearance: 0, timeoutMs: 45_000 });
      state = await ctx.refresh();
      if (reachedSafehouse(state, safehouse)) {
        ctx.log("safehouse_return_entered", { key: door.objectKey, via: "door" });
        return entered({ ok: true, via: "door", opening: door.objectKey, attempts, state });
      }
      attempts.push(`door ${door.objectKey}: opened, but the inside tile was not reached`);
    } catch (error) {
      if (!(error instanceof BridgeError && error.kind === "http" && !error.notInGame)) throw error;
      // no key, or a door that refuses to open: the next door, then the windows
      attempts.push(`door ${door.objectKey}: ${error.code ?? error.message}`);
      ctx.log("safehouse_return_door_refused", { key: door.objectKey, code: error.code, message: error.message });
    }
  }

  // no door usable (no key, every one barricaded): through the house's own unlocked window — never through the glass
  const windows = (await homeOpenings(ctx, safehouse))
    .filter((window) => window.type === "window" && window.climbable && window.insideSquare)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3);
  const climbed = await climbInside(ctx, windows, safehouse, attempts);
  if (climbed) return entered(climbed);

  state = await ctx.refresh();
  return { ok: false, via: "none", reason: "unreachable", attempts, state };
}
