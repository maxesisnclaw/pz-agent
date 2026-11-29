import { BridgeError } from "../bridge-client";
import type { GameItem, PlayerState } from "../bridge-types";
import { describeItem, isCleanDrink, isSafeFood, isUsableBandage } from "../items";
import { distance2d, untreatedWounds } from "../world";
import { checkAborted, readContainers, tooFarToWalk, transferItem, waitForActionsIdle, walkTo, type SkillContext, type SkillResult } from "./context";

export interface NeedsRequest {
  eat: boolean;
  drink: boolean;
  bandage: boolean;
}

export interface NeedsAssessment extends NeedsRequest {
  urgent: boolean;
}

/** Which needs call for action right now, judged against the policy thresholds. */
export function assessNeeds(state: PlayerState, thresholds: { hungerSoft: number; hungerUrgent: number; thirstSoft: number; thirstUrgent: number }): NeedsAssessment {
  const bleeding = state.injuries.some((injury) => injury.bleeding && !injury.bandaged);
  const wounded = untreatedWounds(state).length > 0;
  const eat = state.hunger >= thresholds.hungerSoft;
  const drink = state.thirst >= thresholds.thirstSoft;
  return {
    eat,
    drink,
    bandage: wounded,
    urgent: bleeding || state.hunger >= thresholds.hungerUrgent || state.thirst >= thresholds.thirstUrgent,
  };
}

type Step = { need: "eat" | "drink" | "bandage"; ok: boolean; how: string };

/**
 * maintain_needs — the degrade chain: what the character carries first, then the safest food/water in base
 * containers. Every failed step is written to the cooldown ledger; the caller decides about escalation.
 */
export async function maintainNeeds(ctx: SkillContext, request: NeedsRequest): Promise<SkillResult> {
  const steps: Step[] = [];
  if (request.bandage) steps.push(await handleNeed(ctx, "bandage"));
  if (request.drink) steps.push(await handleNeed(ctx, "drink"));
  if (request.eat) steps.push(await handleNeed(ctx, "eat"));
  const failed = steps.filter((step) => !step.ok);
  const summary = steps.map((step) => `${step.need}: ${step.ok ? "ok" : "FAILED"} (${step.how})`).join("; ") || "nothing needed";
  if (failed.length === 0) return { status: "done", summary, detail: { steps } };
  const stuck = failed.filter((step) => ctx.ledger.shouldEscalate(`needs:${step.need}`, 3));
  return { status: stuck.length > 0 ? "escalate" : "failed", summary, detail: { steps, stuck: stuck.map((step) => step.need) } };
}

async function handleNeed(ctx: SkillContext, need: Step["need"]): Promise<Step> {
  const key = `needs:${need}`;
  if (!ctx.ledger.ready(key)) return { need, ok: false, how: "cooling down after earlier failures" };
  try {
    const how = await attempt(ctx, need);
    if (how) {
      ctx.ledger.succeed(key);
      return { need, ok: true, how };
    }
  } catch (error) {
    if (!(error instanceof BridgeError)) throw error;
    ctx.log("needs_error", { need, error: error.message });
  }
  ctx.ledger.fail(key);
  return { need, ok: false, how: "nothing usable on the character or in nearby containers" };
}

/** Returns a description of what was done, or null when the need could not be met. */
async function attempt(ctx: SkillContext, need: Step["need"]): Promise<string | null> {
  const direct = await doAction(ctx, need);
  if (direct) return `carried ${direct}`;

  await goHomeIfAway(ctx);
  const containers = await readContainers(ctx, 12);
  const pick = findInContainers(need, containers.flatMap((container) => container.items.map((item) => ({ item, container }))));
  if (!pick) return null;
  ctx.report(`fetching ${describeItem(pick.item)} from ${pick.container.type}`);
  const moved = await transferItem(ctx, { itemId: pick.item.id, from: pick.container.containerKey, to: "inventory" });
  if (!moved.ok) return null;
  const done = await doAction(ctx, need, pick.item.id);
  return done ? `base ${describeItem(pick.item)}` : null;
}

function findInContainers<T extends { item: GameItem }>(need: Step["need"], entries: T[]): T | undefined {
  if (need === "eat") return entries.filter(({ item }) => isSafeFood(item)).sort((a, b) => (a.item.food?.hungerChange ?? 0) - (b.item.food?.hungerChange ?? 0))[0];
  if (need === "drink") return entries.find(({ item }) => isCleanDrink(item));
  return entries.find(({ item }) => isUsableBandage(item));
}

/** Queues the native eat/drink/bandage action. Returns the label when it was queued and ran, null on refusal. */
async function doAction(ctx: SkillContext, need: Step["need"], itemId?: number): Promise<string | null> {
  checkAborted(ctx);
  try {
    if (need === "eat") await ctx.bridge.eat(itemId === undefined ? {} : { itemId });
    else if (need === "drink") await ctx.bridge.drink(itemId === undefined ? {} : { itemId });
    else await ctx.bridge.bandage();
  } catch (error) {
    if (error instanceof BridgeError && error.kind === "http") return null;
    throw error;
  }
  const { idle } = await waitForActionsIdle(ctx, 60_000);
  return idle ? need : null;
}

async function goHomeIfAway(ctx: SkillContext): Promise<void> {
  const safehouse = ctx.policy().safehouse;
  const state = ctx.cached();
  if (!safehouse || !state) return;
  if (distance2d(state.x, state.y, safehouse.x, safehouse.y) <= safehouse.radius && state.z === safehouse.z) return;
  if (tooFarToWalk(state, safehouse)) return;
  ctx.report("heading home to find supplies");
  await walkTo(ctx, safehouse, { clearance: ctx.policy().minZombieClearance, timeoutMs: 90_000 });
}
