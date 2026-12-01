import { describe, expect, test } from "bun:test";
import type { InteractOption } from "../src/bridge-types";
import { ACTION_FROZEN_MS, DagExecutor, INTERACT_MAX_WAIT_MS, INTERACT_REACH_TILES, type PlanWake } from "../src/dag-executor";
import { isTimingNoise, PUBLIC_SCENARIOS, runScenario, TIMING_NOISE_TICKS, type ScenarioResult } from "../src/reflex-script/gate";
import { systemClock, type Clock } from "../src/infra";
import { compilePlan } from "../src/plan-dag";
import { readSituation } from "../src/situation";
import { FakeBridge, HOME } from "./fake-bridge";
import { sleep, until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

const opt = (path: number[], label: string, fn: string): InteractOption => ({ path, label, fn, class: "direct", available: true, reason: null, children: [] });

/** Pain, in the L2 `[现场]` picture. */
describe("the situation picture says why the character cannot sleep", () => {
  const injury = (part: string, extra: Record<string, unknown>) => ({ part, ...extra }) as never;
  const lines = async (setup: (bridge: FakeBridge) => void) => {
    const bridge = new FakeBridge();
    setup(bridge);
    const text = (await readSituation(bridge, { radius: 8, prefetch: false })).text;
    return { vitals: text.split("\n").find((line) => line.startsWith("体征：")) ?? "", wounds: text.split("\n").find((line) => line.startsWith("伤势：")) ?? "" };
  };

  test("pain below 10 is not mentioned; from 10 it is a figure; from 25 it says the character is too sore to sleep", async () => {
    expect((await lines((bridge) => { bridge.player.pain = 9; })).vitals).not.toContain("疼痛");
    const sore = (await lines((bridge) => { bridge.player.pain = 12.4; })).vitals;
    expect(sore).toContain("／疼痛 12／负重");
    expect(sore).not.toContain("睡不着");
    const cannotSleep = (await lines((bridge) => { bridge.player.pain = 55.6; })).vitals;
    expect(cannotSleep).toContain("／疼痛 56（疼得睡不着）／负重");
    expect((await lines((bridge) => { bridge.player.pain = 25; })).vitals).toContain("疼痛 25（疼得睡不着）");
    expect((await lines((bridge) => { bridge.player.pain = 24; })).vitals).not.toContain("睡不着");
  });

  test("a dressed wound that still hurts (pain 15 or more) is named with its pain; a dressed one that does not stays out of the list", async () => {
    const hurting = await lines((bridge) => {
      bridge.player.pain = 56;
      bridge.player.injuries = [injury("左脚", { bandaged: true, scratched: true, pain: 56 }), injury("右手", { bandaged: true, cut: true, pain: 14 })];
    });
    expect(hurting.wounds).toBe("伤势：左脚(已包扎，痛56)");
    const mixed = await lines((bridge) => {
      bridge.player.injuries = [injury("头部", { bleeding: true, scratched: true }), injury("左腿", { scratched: true }), injury("左脚", { bandaged: true, pain: 40 })];
    });
    expect(mixed.wounds).toContain("流血：头部");
    expect(mixed.wounds).toContain("左腿（抓伤，未包扎）");
    expect(mixed.wounds).toContain("左脚(已包扎，痛40)");
    const healed = await lines((bridge) => {
      bridge.player.injuries = [injury("右手", { bandaged: true, cut: true, pain: 14 })];
    });
    expect(healed.wounds).toBe("伤势：没有伤口");
  });
});

/** A clock that runs `scale` times faster than the wall clock, so 90 game-side seconds take under half a real second. */
function fastClock(scale: number): Clock {
  const origin = Date.now();
  return {
    now: () => origin + (Date.now() - origin) * scale,
    sleep: (ms, signal) => systemClock.sleep(Math.max(1, ms / scale), signal),
  };
}

const SCALE = 200; // 1 real ms = 200 ms of the clock the executor sees
const WASH = "ISWorldObjectContextMenu.onWashYourself";
const BASIN = { kind: "world", x: HOME.x + 8, y: HOME.y, z: 0 } as const;

function washRig(options: { ms: number; standingAt?: { x: number; y: number; z?: number } }) {
  const bridge = new FakeBridge({ multiplayer: false });
  const clock = fastClock(SCALE);
  const wakes: PlanWake[] = [];
  const exec = new DagExecutor({ bridge, clock, pollMs: 1_000, onAskL2: (wake) => wakes.push(wake) });
  bridge.interactMenus.set(`world:${BASIN.x},${BASIN.y}`, [opt([1], "洗手", WASH)]);
  bridge.interactQueues.set(WASH, { type: "ISWashYourself", ms: Math.round(options.ms / SCALE) });
  // by default the character already stands on the tile next to the basin: the walk-up is not under test
  const at = options.standingAt ?? { x: BASIN.x - 0.5, y: BASIN.y + 0.5, z: 0 };
  Object.assign(bridge.player, at);
  const washPlan = plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "洗手", action: { type: "interact", target: BASIN, path: [1], fn: WASH, label: "洗手" }, on: { blocked: "ask_l2:stand_still" } }] });
  const settled = (): boolean => exec.planView?.nodes.every((node) => node.state === "done" || node.state === "skipped") ?? true;
  return { bridge, clock, wakes, exec, washPlan, settled };
}

describe("a long native action (washing) is not cut at 30 s halfway through", () => {
  test("a 45 s wash runs to its end: the step is done, nobody is told it was blocked", async () => {
    const { bridge, exec, washPlan, wakes, settled } = washRig({ ms: 45_000 });
    exec.load(washPlan);
    await until(() => settled() || wakes.length > 0, 4_000, "the wash done");
    expect(wakes.filter((wake) => wake.event !== "ok").map((wake) => wake.note)).toEqual([]);
    expect(bridge.called("interactInvoke")).toHaveLength(1);
    expect((await bridge.state()).currentActions).toHaveLength(0);
  });

  test("a 100 s action is let go at the 90 s limit, with words about time and never about a wall", async () => {
    const { clock, exec, washPlan, wakes } = washRig({ ms: 100_000 });
    const started = clock.now();
    exec.load(washPlan);
    await until(() => wakes.length > 0, 4_000, "the wake");
    const waited = clock.now() - started;
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("「洗手」耗时太久先停手");
    expect(wakes[0]!.note).not.toMatch(/挡|遮/);
    expect(INTERACT_MAX_WAIT_MS).toBe(90_000);
    expect(waited).toBeGreaterThan(85_000);
    expect(waited).toBeLessThan(105_000);
  });

  test("an action whose own progress was moving and then froze is given up well before the limit", async () => {
    const { bridge, clock, exec, washPlan, wakes } = washRig({ ms: 100_000 });
    const begun = Date.now();
    // progress climbs for 40 s of the executor's time, then stands still
    const timer = setInterval(() => {
      const pending = (bridge as unknown as { pending: Array<{ action: { progress?: number } }> }).pending[0];
      if (pending) pending.action.progress = Math.min(0.4, ((Date.now() - begun) * SCALE) / 100_000);
    }, 3);
    try {
      const started = clock.now();
      exec.load(washPlan);
      await until(() => wakes.length > 0, 4_000, "the wake");
      const waited = clock.now() - started;
      expect(wakes[0]!.note).toContain("耗时太久先停手");
      expect(waited).toBeLessThan(80_000);
      expect(ACTION_FROZEN_MS).toBe(15_000);
    } finally {
      clearInterval(timer);
    }
  });

  test("a cancelled action still ends the wait at once, as a block, not as slow", async () => {
    const { bridge, exec, washPlan, wakes } = washRig({ ms: 100_000 });
    exec.load(washPlan);
    await until(() => bridge.called("interactInvoke").length > 0, 2_000, "the click");
    await sleep(20);
    await bridge.stop();
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.note).not.toContain("耗时太久");
  });
});

describe("a world target is walked up to first, on the reachable side, before the menu entry is clicked", () => {
  const walkAt = (bridge: FakeBridge) => bridge.calls.findIndex((call) => call.name === "ctlIntent" && (call.args as { stance?: string }).stance === "approach");
  const clickAt = (bridge: FakeBridge) => bridge.calls.findIndex((call) => call.name === "interactInvoke");

  test("far from the basin: the navigator is sent with `approach`, released, then the entry is clicked from in front of it", async () => {
    const { bridge, exec, washPlan, wakes, settled } = washRig({ ms: 1_000, standingAt: { x: HOME.x, y: HOME.y, z: 0 } });
    exec.load(washPlan);
    await until(() => settled(), 4_000, "the wash done");
    expect(wakes.filter((wake) => wake.event !== "ok").map((wake) => wake.note)).toEqual([]);
    const approach = bridge.cerebellum.adopted.find((view) => view.stance === "approach");
    expect(approach?.anchor).toMatchObject({ x: BASIN.x, y: BASIN.y });
    expect(approach?.params).toMatchObject({ standoff: 1 });
    // the walk came first, the click only after it; the hand was given back before the click
    expect(walkAt(bridge)).toBeGreaterThanOrEqual(0);
    expect(walkAt(bridge)).toBeLessThan(clickAt(bridge));
    expect(bridge.player.x).toBe(BASIN.x);
    expect(bridge.cerebellum.eventTypes()[1]).toBe("nav_arrived"); // the walk ended and gave the hand back before the click
  });

  test("already next to it: no walk, just the click", async () => {
    const { bridge, exec, washPlan, settled } = washRig({ ms: 1_000 });
    exec.load(washPlan);
    await until(() => settled(), 4_000, "the wash done");
    expect(bridge.cerebellum.adopted.filter((view) => view.stance === "approach")).toHaveLength(0);
    expect(INTERACT_REACH_TILES).toBe(1.5);
    expect(walkAt(bridge)).toBe(-1);
    expect(clickAt(bridge)).toBeGreaterThanOrEqual(0);
  });

  test("a walk that fails (a locked door) is the answer: the click is never sent and the reason is the walk's", async () => {
    const { bridge, exec, washPlan, wakes } = washRig({ ms: 1_000, standingAt: { x: HOME.x, y: HOME.y, z: 0 } });
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "unreachable", ms: 10 });
    exec.load(washPlan);
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("「洗手」");
    expect(wakes[0]!.note).toContain("隔着墙、锁着的门");
    expect(bridge.called("interactInvoke")).toHaveLength(0);
  });

  test("a target on another floor is walked to as well, with the floor in the order", async () => {
    const { bridge, exec, settled } = washRig({ ms: 1_000, standingAt: { x: BASIN.x - 0.5, y: BASIN.y + 0.5, z: 0 } });
    const upstairs = { kind: "world", x: BASIN.x, y: BASIN.y, z: 1 } as const;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: upstairs, path: [1], fn: WASH, label: "洗手" } }] }));
    await until(() => settled(), 4_000, "the wash done");
    expect(bridge.cerebellum.adopted.find((view) => view.stance === "approach")?.anchor).toMatchObject({ x: BASIN.x, y: BASIN.y, z: 1 });
  });

  test("an item target (something carried) is never walked to", async () => {
    const { bridge, exec, settled } = washRig({ ms: 1_000, standingAt: { x: HOME.x, y: HOME.y, z: 0 } });
    bridge.interactMenus.set("item:41", [opt([1], "穿上", "ISInventoryPaneContextMenu.onWearItems")]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [1], fn: "ISInventoryPaneContextMenu.onWearItems", label: "穿上" } }] }));
    await until(() => settled(), 4_000, "the step done");
    expect(bridge.cerebellum.adopted.filter((view) => view.stance === "approach")).toHaveLength(0);
  });
});

/** The CI flake of 8c6eaea: one 5 ms tick budget broken by a noisy runner failed a good script. */
describe("the gate measures a timing-only failure again", () => {
  const result = (over: Partial<Omit<ScenarioResult, "faults">> & { faults?: Partial<ScenarioResult["faults"]> }): ScenarioResult => ({
    id: "S1", title: "t", klass: "bleeding", pass: false, reason: "r", faultNotes: [], slowTicks: 0, ticks: 100, maxUs: 1, meanUs: 1, replay: "",
    ...over,
    faults: { exception: 0, timeout: 0, invalid: 0, ...(over.faults ?? {}) },
  });

  test("a handful of slow ticks is noise; many slow ticks, an exception or an invalid output never is", () => {
    expect(isTimingNoise(result({ slowTicks: 1 }))).toBe(true);
    expect(isTimingNoise(result({ slowTicks: TIMING_NOISE_TICKS }))).toBe(true);
    expect(isTimingNoise(result({ faults: { timeout: 1 }, slowTicks: 1 }))).toBe(true);
    expect(isTimingNoise(result({ slowTicks: TIMING_NOISE_TICKS + 1 }))).toBe(false);
    expect(isTimingNoise(result({ faults: { timeout: 50 }, slowTicks: 50 }))).toBe(false);
    expect(isTimingNoise(result({ slowTicks: 1, faults: { exception: 1 } }))).toBe(false);
    expect(isTimingNoise(result({ slowTicks: 1, faults: { invalid: 1 } }))).toBe(false);
    expect(isTimingNoise(result({ slowTicks: 0 }))).toBe(false); // a behavioural failure is final
    expect(isTimingNoise(result({ pass: true, slowTicks: 1 }))).toBe(false);
  });

  test("a script that really is slow on every tick still fails, and a silent one still fails on behaviour", () => {
    const slow = runScenario(PUBLIC_SCENARIOS[0]!, "function reflex(snap, mem) { var i = 0; while (i < 1e12) { i++; } return null; }\nfunction dmn(snap, mem) { return null; }");
    expect(slow.pass).toBe(false);
    expect(slow.faults.timeout).toBeGreaterThan(TIMING_NOISE_TICKS);
    const silent = runScenario(PUBLIC_SCENARIOS[0]!, "function reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return null; }");
    expect(silent.pass).toBe(false);
    expect(silent.faults.timeout).toBe(0);
  });
});
