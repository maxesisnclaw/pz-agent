import { BridgeError } from "../bridge-client";
import type { BedEntry, DoorEntry, PlayerState } from "../bridge-types";
import type { Safehouse } from "../policy";
import { inSafehouse, zombiesWithin } from "../world";
import { checkAborted, homeOpenings, returnToSafehouse, waitForActionsIdle, type SkillContext, type SkillResult } from "./context";

/**
 * sleep — single-player rest: go home, shut the house, lie down in a real bed and sleep until the character wakes up on
 * its own, unless something comes close enough to matter.
 *
 * Only runs without a server: in multiplayer a sleeping character cannot act and cannot be woken by its own rules fast
 * enough, so the engine never starts this there (`state.multiplayer`).
 */

/** How tired the character has to be before going to bed (the game's own "tired" moodle starts around 0.75). */
export const SLEEP_FATIGUE = 0.75;
/** The character is considered rested when fatigue drops below this. */
export const AWAKE_FATIGUE = 0.25;
/** A zombie this close to a sleeping character wakes it and sends it back to work. */
export const SLEEP_THREAT_RADIUS = 3;
export const BED_SEARCH_RADIUS = 16;

const BED_QUALITY: Record<string, number> = { goodBed: 3, averageBed: 2, badBed: 1, badChair: 0, floor: 0 };

const qualityOf = (bedType: string): number => {
  const key = Object.keys(BED_QUALITY).find((name) => bedType.startsWith(name));
  return key ? BED_QUALITY[key]! : 2;
};

/** Shut every open exterior opening of the house, standing on the interior side. Best effort: a window that cannot be
 *  closed is reported, not fatal — the bed is what this task is for. */
async function shutTheHouse(ctx: SkillContext, safehouse: Safehouse): Promise<string[]> {
  const notes: string[] = [];
  let doors: DoorEntry[];
  try {
    doors = (await homeOpenings(ctx, safehouse)).filter((door) => door.exterior !== false && door.open && !door.barricaded);
  } catch (error) {
    ctx.log("sleep_openings_failed", { error: (error as Error).message });
    return notes;
  }
  for (const door of doors) {
    checkAborted(ctx);
    try {
      await ctx.bridge.doorToggle({ objectKey: door.objectKey, op: "close", preferSide: "inside" });
      await waitForActionsIdle(ctx, 15_000);
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      notes.push(`${door.objectKey}: ${error.code ?? error.message}`);
    }
  }
  return notes;
}

/** Beds inside the safehouse's own building first, then by quality, then by distance. */
export function rankBeds(beds: BedEntry[], safehouse: Safehouse): BedEntry[] {
  return beds
    .filter((bed) => bed.inside && bed.z === safehouse.z && Math.hypot(bed.x - safehouse.x, bed.y - safehouse.y) <= safehouse.radius + 8)
    .sort((a, b) => {
      const sameBuilding = Number(b.buildingDefId === safehouse.buildingDefId) - Number(a.buildingDefId === safehouse.buildingDefId);
      return sameBuilding || qualityOf(b.bedType) - qualityOf(a.bedType) || a.distance - b.distance;
    });
}

const threatAtBed = (state: PlayerState): boolean => zombiesWithin(state, SLEEP_THREAT_RADIUS).length > 0;

/** Waits for the game to put the character to sleep; returns the state it saw. */
async function waitAsleep(ctx: SkillContext, timeoutMs: number): Promise<{ asleep: boolean; state: PlayerState }> {
  const deadline = ctx.clock.now() + timeoutMs;
  let state = await ctx.refresh();
  while (!state.isAsleep && ctx.clock.now() < deadline) {
    checkAborted(ctx);
    await ctx.clock.sleep(ctx.pollMs, ctx.signal);
    state = await ctx.refresh();
  }
  return { asleep: state.isAsleep === true, state };
}

export async function sleepAtHome(ctx: SkillContext): Promise<SkillResult> {
  const safehouse = ctx.policy().safehouse;
  let state = await ctx.refresh();
  if (state.multiplayer !== false) {
    return { status: "failed", summary: "single-player only: the character is on a server", detail: { reason: "multiplayer" } };
  }
  if (!safehouse) return { status: "escalate", summary: "no safehouse to sleep in", detail: { reason: "no_safehouse" } };
  if (threatAtBed(state)) {
    return { status: "aborted", summary: `not going to bed: ${zombiesWithin(state, SLEEP_THREAT_RADIUS).length} zombie(s) within ${SLEEP_THREAT_RADIUS} tiles`, detail: { reason: "threat" } };
  }

  ctx.report("going home to sleep");
  const back = await returnToSafehouse(ctx, safehouse, { clearance: 0 });
  if (!back.ok) {
    return {
      status: back.reason === "too_far" ? "escalate" : "failed",
      summary: `could not get back to ${safehouse.name} to sleep`,
      detail: { reason: back.reason === "too_far" ? "safehouse_too_far" : "left_outside", attempts: back.attempts },
    };
  }
  const closed = await shutTheHouse(ctx, safehouse);
  ctx.log("sleep_house_shut", { closed, notes: closed.length });

  let beds: BedEntry[];
  try {
    beds = (await ctx.bridge.beds(BED_SEARCH_RADIUS, safehouse.buildingDefId ?? null)).beds;
  } catch (error) {
    if (!(error instanceof BridgeError)) throw error;
    return { status: "failed", summary: `could not look for a bed: ${error.code ?? error.message}`, detail: { reason: "no_beds" } };
  }
  const ranked = rankBeds(beds, safehouse);
  if (ranked.length === 0) {
    return { status: "escalate", summary: `no bed or sofa in ${safehouse.name} (${beds.length} found, none indoors in the house)`, detail: { reason: "no_bed", seen: beds.length } };
  }

  const tried: string[] = [];
  for (const bed of ranked.slice(0, 3)) {
    checkAborted(ctx);
    state = await ctx.refresh();
    if (threatAtBed(state)) return { status: "aborted", summary: "a zombie came close; not lying down", detail: { reason: "threat", tried } };
    ctx.report(`lying down in ${bed.name ?? bed.bedType}`);
    try {
      await ctx.bridge.sleep(bed.objectKey);
    } catch (error) {
      if (!(error instanceof BridgeError) || error.kind !== "http") throw error;
      ctx.log("sleep_refused", { bed: bed.objectKey, code: error.code, message: error.message });
      tried.push(`${bed.objectKey}: ${error.code ?? error.message}`);
      if (error.code === "not_safe" || error.code === "pain_blocks_sleep" || error.code === "panic_blocks_sleep") {
        return { status: "failed", summary: `the game refused to sleep: ${error.message}`, detail: { reason: error.code, tried } };
      }
      continue;
    }
    const fall = await waitAsleep(ctx, 90_000);
    if (!fall.asleep) {
      tried.push(`${bed.objectKey}: never fell asleep`);
      continue;
    }

    ctx.report("asleep");
    const startedAt = ctx.clock.now();
    const startedDay = state.gameTime.slice(0, 10);
    for (;;) {
      checkAborted(ctx);
      await ctx.clock.sleep(Math.max(ctx.pollMs, 1_000), ctx.signal);
      state = await ctx.refresh();
      if (threatAtBed(state)) {
        // a sleeping character cannot defend itself: getting up is the whole point of the interrupt
        await ctx.bridge.stop().catch(() => undefined);
        ctx.log("sleep_interrupted", { bed: bed.objectKey, zombies: zombiesWithin(state, SLEEP_THREAT_RADIUS).length });
        return {
          status: "aborted",
          summary: `woken by a zombie within ${SLEEP_THREAT_RADIUS} tiles after ${Math.round((ctx.clock.now() - startedAt) / 60_000)} min`,
          detail: { reason: "threat", bed: bed.objectKey, tried },
        };
      }
      if (state.isAsleep !== true) break; // the game woke the character: natural end of the night
      if ((state.fatigue ?? 1) <= AWAKE_FATIGUE) break; // rested enough: the character would wake up anyway
      if (ctx.clock.now() - startedAt > 12 * 3_600_000) break; // a long sleep is still a sleep
    }
    const rested = state.fatigue < SLEEP_FATIGUE;
    return {
      status: "done",
      summary: `slept in ${bed.name ?? bed.bedType}${startedDay !== state.gameTime.slice(0, 10) ? " overnight" : ""}; fatigue ${state.fatigue.toFixed(2)}${rested ? "" : " (still tired)"}`,
      detail: { bed: bed.objectKey, bedType: bed.bedType, minutes: Math.round((ctx.clock.now() - startedAt) / 60_000), fatigue: state.fatigue, tried },
    };
  }

  return { status: "failed", summary: `no bed in ${safehouse.name} accepted the character`, detail: { reason: "no_bed", tried } };
}

/** True when the character is at home, tired, unhurt enough and alone: what the engine asks before starting the task. */
export function shouldSleep(state: PlayerState, safehouse: Safehouse | null): boolean {
  if (state.multiplayer !== false || !safehouse) return false;
  if ((state.fatigue ?? 0) < SLEEP_FATIGUE) return false;
  if (state.isAsleep === true) return false;
  if (zombiesWithin(state, SLEEP_THREAT_RADIUS).length > 0) return false;
  if (state.bodyHealth <= 35) return false;
  return inSafehouse(state, safehouse);
}
