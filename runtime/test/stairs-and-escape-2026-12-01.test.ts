import { describe, expect, test } from "bun:test";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import type { PlayerState } from "../src/bridge-types";
import { silentLog, type Clock } from "../src/infra";
import { compilePlan } from "../src/plan-dag";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { runGate } from "../src/reflex-script/gate";
import { BANDAGE_COOLDOWN_MS, ReflexPilot } from "../src/reflex-script/pilot";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { buildSnapshot, onStairsAt } from "../src/reflex-script/snapshot";
import { ReflexStore } from "../src/reflex-script/store";
import { emptySectors, type ReflexSnapshot } from "../src/reflex-script/types";
import { FakeBridge, item } from "./fake-bridge";
import { until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

const calm = (over: Partial<ReflexSnapshot> = {}): ReflexSnapshot => ({
  t: 1_000, hp: 100, bleeding: 0, bleedingRate: 0, endurance: 1, panic: 0, hasBandage: false, weaponBroken: false, hasSpareWeapon: false, indoors: false, room: "", z: 0, onStairs: false, x: 0, y: 0, busy: false,
  planKind: "waiting_plan", planStance: "", planTarget: "", bodyOrder: "", fusedReason: "", dmnHint: "", heading: "", zombies: [], zombiesReachable: 0, standingReachable: 0, zombiesAhead: 0,
  nearestAnyDist: 99, nearestStandingDist: 99, shoveReady: true, sectors: emptySectors(), nearestFence: null, ...over,
});
const zombie = (id: number, dx: number, dy: number, over: Partial<ReflexSnapshot["zombies"][number]> = {}) => ({ id, dx, dy, dist: Math.hypot(dx, dy), speed: 1.3, down: false, crawling: false, walled: false, dormant: false, targetPlayer: true, ...over });
const hunter = (id: number, distance: number, extra: Record<string, unknown> = {}) => ({ id, distance, x: 100 + distance, y: 100, targetsPlayer: true, meleeReachable: true, ...extra });

const bleeding = [{ part: "Neck", bleeding: true }];
const dressing = () => item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });
const v0 = () => new ReflexRuntime({ store: ReflexStore.open(null) });

function rig(reflex?: ReflexRuntime) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake), log: (event, data) => logs.push({ event, data }), ...(reflex ? { reflex } : {}) });
  return { bridge, exec, wakes, logs };
}

describe("fix A: a character on a flight of stairs is never answered with a dressing in place", () => {
  test("onStairsAt: a fractional z is the slope, a whole floor (within 0.02) is not", () => {
    expect(onStairsAt(0.5)).toBe(true);
    expect(onStairsAt(1.37)).toBe(true);
    expect(onStairsAt(0.9)).toBe(true);
    expect(onStairsAt(0)).toBe(false);
    expect(onStairsAt(1)).toBe(false);
    expect(onStairsAt(0.99)).toBe(false);
    expect(onStairsAt(1.01)).toBe(false);
  });

  test("buildSnapshot exposes onStairs, and keeps the zombies of the floor below the slope in the picture (old: z === floor dropped them all)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const base: PlayerState = await bridge.state();
    const onSlope: PlayerState = { ...base, z: 0.5, nearestZombies: [{ x: base.x + 1, y: base.y, floor: 0, distance: 1, targetsPlayer: true }] };
    const snap = buildSnapshot({ now: 1, state: onSlope, ctl: null, sectors: null, plan: { kind: "waiting_plan", stance: "", target: "", dmnHint: "" }, hasBandage: true, hasSpareWeapon: false });
    expect(snap.onStairs).toBe(true);
    expect(snap.zombies).toHaveLength(1);
    const flat = buildSnapshot({ now: 1, state: { ...onSlope, z: 1 }, ctl: null, sectors: null, plan: { kind: "waiting_plan", stance: "", target: "", dmnHint: "" }, hasBandage: true, hasSpareWeapon: false });
    expect(flat.onStairs).toBe(false);
    expect(flat.zombies).toHaveLength(0); // the zombie is on floor 0, the character on floor 1
  });

  const bleedingWithDressing = (over: Partial<ReflexSnapshot> = {}) => calm({ bleeding: 1, hasBandage: true, ...over });

  test("v0: bleeding, a dressing in the pack, nobody near, on the stairs -> hands off (null); on a whole floor -> bandage", () => {
    expect(v0().tickReflex(bleedingWithDressing({ onStairs: true, z: 0.5 })).action).toBeNull();
    expect(v0().tickReflex(bleedingWithDressing({ onStairs: true, z: 0.5, planKind: "navigate", planStance: "go_room", planTarget: "kitchen" })).action).toBeNull();
    expect(v0().tickReflex(bleedingWithDressing()).action).toEqual({ type: "bandage" });
  });

  test("v0: on the stairs with a hunter near it still peels (never null with the zombie on the character)", () => {
    const near = bleedingWithDressing({ onStairs: true, z: 0.5, zombies: [zombie(1, 2, 0)], nearestAnyDist: 2, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 2 });
    expect(v0().tickReflex(near).action).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("v0: the 'pursuers keep following, dress at 2.5 tiles' branch is held on the stairs too", () => {
    // three finished retreats in a row (mem.peels = 3), the hunter still 3 tiles off
    const warm = (runtime: ReflexRuntime): void => {
      for (let i = 0; i < 3; i++) {
        runtime.tickReflex(calm({ bleeding: 1, hasBandage: true, bodyOrder: "combat/peel_retreat", zombies: [zombie(1, 5, 0)], nearestAnyDist: 5 }));
        runtime.tickReflex(calm({ bleeding: 1, hasBandage: true, zombies: [zombie(1, 5, 0)], nearestAnyDist: 5 }));
      }
    };
    const picture = (onStairs: boolean) => calm({ bleeding: 1, hasBandage: true, onStairs, z: onStairs ? 0.5 : 0, zombies: [zombie(1, 3, 0)], nearestAnyDist: 3, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 3 });
    const flat = v0();
    warm(flat);
    expect(flat.tickReflex(picture(false)).action).toEqual({ type: "bandage" });
    const slope = v0();
    warm(slope);
    expect(slope.tickReflex(picture(true)).action).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("executor: a walk down the stairs with a bleeding wound and a dressing is not cut by the 4 Hz bandage (old: 'bleeding' pre-emption, the plan woken, the character never left the stairs)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.player.z = 0.5;
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.cerebellum.navMs = 500;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 8 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 4_000, "the second step");
    expect(logs.find((entry) => entry.event === "plan_node_done" && entry.data?.id === "n1")?.data).toMatchObject({ event: "ok", source: "result" });
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
    expect(bridge.called("bandage")).toHaveLength(0);
  });
});

describe("fix A: the game's refusal of a dressing (ISApplyBandage cancelled) holds the script's bandage answer back", () => {
  function pilotRig() {
    let now = 10_000;
    const clock: Clock = { now: () => now, sleep: async () => undefined };
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    const pilot = new ReflexPilot({ bridge, clock, log: silentLog, runtime: v0(), pollMs: 5, prims: { run: async () => true, haltQueue: async () => undefined, standStill: async () => undefined } });
    const ctx = { kind: "navigate" as const, stance: "go_room", target: "kitchen", dmnHint: "" };
    const at = async (x: number, y: number, z = 0, recentActions: PlayerState["recentActions"] = []) => ({ ...(await bridge.state()), x, y, z, recentActions });
    return { bridge, pilot, ctx, at, advance: (ms: number) => (now += ms) };
  }
  const cancelled = (seq: number) => ({ seq, type: "ISApplyBandage", outcome: "cancelled" as const, tick: seq });

  test("after a cancelled dressing the bandage answer is held until the character has moved 1.2 tiles, then comes back", async () => {
    const { pilot, ctx, at } = pilotRig();
    expect((await pilot.guard(ctx, await at(50, 50)))?.action).toEqual({ type: "bandage" }); // nothing cancelled yet
    expect(await pilot.guard(ctx, await at(50, 50, 0, [cancelled(1)]))).toBeNull();
    expect(await pilot.guard(ctx, await at(50.5, 50))).toBeNull(); // 0.5 tiles: same square, still held
    expect((await pilot.guard(ctx, await at(51.4, 50)))?.action).toEqual({ type: "bandage" }); // 1.4 tiles away
  });

  test("the hold ends after the cool-down even when the character did not move", async () => {
    const { pilot, ctx, at, advance } = pilotRig();
    await pilot.guard(ctx, await at(50, 50));
    expect(await pilot.guard(ctx, await at(50, 50, 0, [cancelled(2)]))).toBeNull();
    advance(BANDAGE_COOLDOWN_MS - 1_000);
    expect(await pilot.guard(ctx, await at(50, 50))).toBeNull();
    advance(1_500);
    expect((await pilot.guard(ctx, await at(50, 50)))?.action).toEqual({ type: "bandage" });
  });

  test("a changed floor ends it, and a completed dressing or a cancelled other action never starts it", async () => {
    const { pilot, ctx, at } = pilotRig();
    await pilot.guard(ctx, await at(50, 50));
    expect((await pilot.guard(ctx, await at(50, 50, 0, [{ seq: 3, type: "ISApplyBandage", outcome: "completed", tick: 3 }, { seq: 4, type: "ISEquipWeaponAction", outcome: "cancelled", tick: 4 }])))?.action).toEqual({ type: "bandage" });
    expect(await pilot.guard(ctx, await at(50, 50, 0, [cancelled(5)]))).toBeNull();
    expect((await pilot.guard(ctx, await at(50, 50, 1)))?.action).toEqual({ type: "bandage" }); // upstairs: another square altogether
  });

  test("the thinking-gap loop never starts a dressing in place while it is held", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.silentCancel = "cancelled";
    bridge.actionMs = 30;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "bandage" } }] }));
    await until(() => wakes.length > 0, 3_000, "the first wake");
    expect(logs.some((entry) => entry.event === "plan_action_cancelled")).toBe(true);
    // the game refused it once: the gap's own 4 Hz answer must not keep asking for the same dressing on the same square
    await new Promise((resolve) => setTimeout(resolve, 400));
    // the first thing the gap does after the refusal is walk away (a dressing is asked for again only from another square), never the same dressing at once
    const events = logs.map((entry) => (entry.event === "reflex_action" ? `${entry.event}:${String(entry.data?.action)}` : entry.event));
    const next = events.slice(events.indexOf("plan_action_cancelled")).find((name) => name.startsWith("reflex_action:"));
    expect(next).toBe("reflex_action:dmn_tidy");
    expect(logs.some((entry) => entry.event === "reflex_bandage_held")).toBe(true);
  });
});

describe("fix B: the 4 Hz peel_retreat does not shoot down the thinking layer's own escape", () => {
  const withHunter = (bridge: FakeBridge) => {
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(1, 1.0)]);
  };

  test("a plan step 'head with run: true' runs to its end under a bleeding character with a zombie on it (old: cut 1 ms in, the model woken for nothing)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    withHunter(bridge);
    bridge.cerebellum.navMs = 400;
    const started = Date.now();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "S", distance: 22, run: true } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n1"), 4_000, "the first step's end");
    // the walk ran for its whole length (400 ms), the retreat never replaced it: only once it was over (the zombie left far behind) did the dressing start
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(bridge.cerebellum.posts.some((post) => post.kind === "combat" && post.stance === "peel_retreat")).toBe(false);
    expect(wakes.length).toBeLessThanOrEqual(1);
    const head = bridge.cerebellum.posts.find((post) => post.kind === "navigate" && post.stance === "head");
    expect(head?.params).toMatchObject({ run: true, threatGuard: false, bleedGuard: false });
  });

  test("the same head without run: true is still pre-empted (a walk is not a rescue) and keeps the cerebellum's guards", async () => {
    const { bridge, exec, wakes } = rig();
    withHunter(bridge);
    bridge.cerebellum.navMs = 2_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "S", distance: 22 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => wakes.some((wake) => wake.source === "live"), 3_000, "the pre-emption");
    const head = bridge.cerebellum.posts.find((post) => post.kind === "navigate" && post.stance === "head");
    expect(head?.params?.threatGuard).toBeUndefined();
  });

  test("a peel_retreat step is the script's own answer when it names the same direction", async () => {
    const { bridge, exec, wakes } = rig(
      new ReflexRuntime({ store: (() => { const store = ReflexStore.open(null); store.commitEvolved("function reflex(snap, mem) { return { type: 'combat', stance: 'peel_retreat', dir: 'S' }; }\nfunction dmn(snap, mem) { return null; }\n", { summary: "t", generation: null, gate: null }); return store; })() }),
    );
    bridge.setZombies([hunter(1, 1.0)]);
    bridge.cerebellum.peelMs = 300;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "peel_retreat", direction: "S" } }] }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });
});

describe("fix B: v0's peel() does not lock a retreat direction a zombie is now standing in", () => {
  const north = () => calm({ bleeding: 1, hasBandage: true, zombies: [zombie(1, 0, -3)], nearestAnyDist: 3, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 3 });

  test("the first retreat goes away from the hunter; once it has moved into that way, 2 s later, the way is picked again", () => {
    const runtime = v0();
    expect(runtime.tickReflex(north()).action).toMatchObject({ type: "combat", stance: "peel_retreat", dir: "S" });
    // the hunter ran round to the south: the old "S" is shut
    const ahead = calm({ t: 3_000, bleeding: 1, hasBandage: true, bodyOrder: "combat/peel_retreat", zombies: [zombie(1, 0, 2)], nearestAnyDist: 2, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 2 });
    const second = runtime.tickReflex(ahead).action;
    expect(second).toMatchObject({ type: "combat", stance: "peel_retreat" });
    expect((second as { dir?: string }).dir).not.toBe("S");
  });

  test("inside 1.5 s of the last pick the direction is kept (no flip every tick)", () => {
    const runtime = v0();
    runtime.tickReflex(north());
    const ahead = calm({ t: 1_800, bleeding: 1, hasBandage: true, bodyOrder: "combat/peel_retreat", zombies: [zombie(1, 0, 2)], nearestAnyDist: 2, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 2 });
    expect(runtime.tickReflex(ahead).action).toMatchObject({ dir: "S" });
  });

  test("an open way is kept for as long as it is open", () => {
    const runtime = v0();
    runtime.tickReflex(north());
    const same = calm({ t: 5_000, bleeding: 1, hasBandage: true, bodyOrder: "combat/peel_retreat", zombies: [zombie(1, 0, -2.5)], nearestAnyDist: 2.5, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 2.5 });
    expect(runtime.tickReflex(same).action).toMatchObject({ dir: "S" });
  });
});

describe("the offline gate still reads 12/12 on the factory script", () => {
  test("v0: 8/8 public, 4/4 held out, no faults", () => {
    const report = runGate(DEFAULT_SCRIPT_V0);
    expect([report.publicPassed, report.publicTotal, report.holdoutPassed, report.holdoutTotal, report.faults]).toEqual([8, 8, 4, 4, 0]);
    expect(report.ok).toBe(true);
  });
});
