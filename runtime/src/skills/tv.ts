import { BridgeError } from "../bridge-client";
import type { PlayerState, TvEntry } from "../bridge-types";
import type { Policy } from "../policy";
import { distance2d, gameDayOf, inSafehouse } from "../world";
import { checkAborted, waitForActionsIdle, type SkillContext, type SkillResult } from "./context";
import { goHome } from "./scavenge";

export interface TvSlot {
  /** 0 = morning, 1 = noon, 2 = evening. */
  index: 0 | 1 | 2;
  /** Game hours (fractional). */
  start: number;
  end: number;
}

/** "Life and Living" airs around 06:00, 12:00 and 18:00: the character tunes in 10 minutes early and stays 35 minutes after. */
export const TV_SLOTS: readonly TvSlot[] = [
  { index: 0, start: 5 + 50 / 60, end: 6 + 35 / 60 },
  { index: 1, start: 11 + 50 / 60, end: 12 + 35 / 60 },
  { index: 2, start: 17 + 50 / 60, end: 18 + 35 / 60 },
];

/** Minimum time left in a slot for it to be worth walking home and switching the set on. */
const MIN_SLOT_REMAINING_H = 0.15;

export function currentTvSlot(hour: number): TvSlot | undefined {
  return TV_SLOTS.find((slot) => hour >= slot.start && hour < slot.end);
}

export interface TvDue {
  slot: TvSlot;
  day: number;
  /** One viewing per slot per day. */
  key: string;
}

/** Is a viewing due right now? Only while the schedule is on, within the first days, inside a slot with time left. */
export function tvDue(policy: Policy, state: Pick<PlayerState, "timeOfDay" | "gameDay" | "daysSurvived">): TvDue | null {
  const schedule = policy.tvSchedule;
  if (!schedule.enabled) return null;
  const day = gameDayOf(state);
  if (day > schedule.untilDay) return null;
  const slot = currentTvSlot(state.timeOfDay);
  if (!slot || slot.end - state.timeOfDay < MIN_SLOT_REMAINING_H) return null;
  return { slot, day, key: `tv:${day}:${slot.index}` };
}

/** The television inside the safehouse nearest to `from`, or undefined. */
export function pickTv(tvs: TvEntry[], safehouse: { x: number; y: number; z: number; radius: number }): TvEntry | undefined {
  return tvs
    .filter((tv) => tv.z === safehouse.z && distance2d(tv.x, tv.y, safehouse.x, safehouse.y) <= safehouse.radius + 2)
    .sort((a, b) => a.distance - b.distance)[0];
}

const wantsChannel = (tv: TvEntry, channel: string): boolean => {
  const wanted = channel.trim().toLowerCase();
  return String(tv.frequency) === wanted || (tv.channelName ?? "").toLowerCase().includes(wanted);
};

const failure = (reason: string, summary: string): SkillResult => ({ status: "failed", summary, detail: { reason } });

/**
 * watch_tv — go home, find a TV in the safehouse, switch it on at low volume, tune "Life and Living", stay until the
 * slot is over, then switch it off again. Lower priority than the escape and housekeeping reflexes (they abort it).
 */
export async function watchTv(ctx: SkillContext, due: TvDue): Promise<SkillResult> {
  const policy = ctx.policy();
  const safehouse = policy.safehouse;
  if (!safehouse) return { status: "escalate", summary: "no safehouse configured in policy", detail: { reason: "no_safehouse" } };

  let state = await ctx.refresh();
  if (!inSafehouse(state, safehouse)) {
    ctx.report("回安全屋找电视");
    if (!(await goHome(ctx))) return failure("unreachable", `could not get back to ${safehouse.name} for the TV`);
    state = await ctx.refresh();
  }

  const tvs = (await ctx.bridge.tvs(24)).tvs;
  const tv = pickTv(tvs, safehouse);
  if (!tv) return failure("no_tv", `no television in ${safehouse.name}`);
  if (!tv.powered) return failure("no_power", "the television has no electricity");

  const schedule = policy.tvSchedule;
  ctx.report("打开电视，调到《生活与居住》");
  try {
    await ctx.bridge.tv({ objectKey: tv.objectKey, power: true, channel: schedule.channel, volume: schedule.volume });
    await waitForActionsIdle(ctx, 40_000);
  } catch (error) {
    if (error instanceof BridgeError && error.kind === "http" && !error.notInGame) return failure(error.code === "no_power" ? "no_power" : "tv_failed", `tv refused: ${error.message}`);
    throw error;
  }
  const tuned = (await ctx.bridge.tvs(24)).tvs.find((entry) => entry.objectKey === tv.objectKey);
  if (!tuned || !tuned.on || !wantsChannel(tuned, schedule.channel)) {
    await ctx.bridge.tv({ objectKey: tv.objectKey, power: false }).catch(() => undefined);
    return failure("tv_failed", `the television did not tune to ${schedule.channel}`);
  }

  ctx.report("看节目");
  const watchFrom = state.timeOfDay;
  for (;;) {
    checkAborted(ctx);
    await ctx.clock.sleep(Math.max(1_000, ctx.pollMs * 5), ctx.signal);
    state = await ctx.refresh();
    // past the end of the slot, or the clock wrapped around midnight
    if (state.timeOfDay >= due.slot.end || state.timeOfDay < watchFrom - 1) break;
  }

  ctx.report("关电视");
  try {
    await ctx.bridge.tv({ objectKey: tv.objectKey, power: false });
    await waitForActionsIdle(ctx, 30_000);
  } catch (error) {
    if (!(error instanceof BridgeError)) throw error;
    return { status: "done", summary: `watched ${schedule.channel} until ${due.slot.end.toFixed(2)}h but could not switch the TV off (${error.message})`, detail: { watched: true, switchedOff: false } };
  }
  return { status: "done", summary: `watched ${schedule.channel} (day ${due.day}, slot ${due.slot.index + 1}) and switched the TV off`, detail: { watched: true, switchedOff: true, day: due.day, slot: due.slot.index } };
}
