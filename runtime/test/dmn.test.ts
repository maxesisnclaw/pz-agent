import { describe, expect, test } from "bun:test";
import { DagExecutor, isSurplusLoot, pickWearable, type DagExecutorDeps, type PlanWake } from "../src/dag-executor";
import { PAIR_RADIUS } from "../src/live-monitor";
import { SUBMIT_PLAN_PARAMETERS } from "../src/l2-tools";
import { compilePlan, DMN_ACTIONS, DMN_LABELS, resolveDmn, type DmnAction } from "../src/plan-dag";
import { SYSTEM_PROMPT } from "../src/prompt";
import * as overlay from "../public/overlay.js";
import type { SectorEntry, ZombieSighting } from "../src/bridge-types";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";
import { arm } from "./reflex-helpers";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig(extra: Partial<DagExecutorDeps> = {}) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const wakeWalks: number[] = [];
  const logs: Array<{ event: string; data?: unknown }> = [];
  const exec = new DagExecutor({
    bridge,
    pollMs: 5,
    body: { renewMs: 40, ttlMs: 400, pendingMs: 600 },
    onAskL2: (wake) => {
      wakes.push(wake);
      // how many orders had gone to the cerebellum when the thinking layer was asked
      wakeWalks.push(bridge.called("ctlIntent").length);
    },
    log: (event, data) => logs.push({ event, data }),
    ...extra,
  });
  return { bridge, exec, wakes, wakeWalks, logs };
}

/** One quick step, so the plan ends well and the default-mode action takes over. */
/** One outdoor drift leg is a long smooth walk of 9-12 tiles (the factory script\u0027s own rule), never past what the sector report says is clear. */
const DMN_DRIFT_LEG_MIN = 9;
const DMN_DRIFT_LEG_MAX = 12;
const quick = (dmn?: string, extra: Record<string, unknown> = {}) =>
  plan({ title: "走两步", ...(dmn ? { dmn } : {}), ...extra, nodes: [{ id: "n1", label: "走两步", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] });
const inDmn = (exec: DagExecutor, label?: string): boolean => !!exec.planView?.dmnLabel && (label === undefined || exec.planView.dmnLabel === label);
/** The orders the cerebellum really adopted (a renewal is not a new order), optionally of one stance. */
const adopted = (bridge: FakeBridge, stance?: string) => bridge.cerebellum.adopted.filter((intent) => stance === undefined || intent.stance === stance);
/** The eight sectors of `/sectors` with the given clear distances (N..NW), everything else open. */
const sectorsOf = (clear: number[], zombies: Record<number, { count: number; nearest: number }> = {}): SectorEntry[] =>
  (["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const).map((dir, index) => ({ dir, clearDist: clear[index]!, blockedBy: clear[index]! < 15 ? "wall" : "none", firstWallDist: null, lowFenceDist: null, doorDist: null, doorState: null, windowDist: null, indoorOutdoorToggleDist: null, zombies: zombies[index]?.count ?? 0, nearestZombie: zombies[index]?.nearest ?? null }));
const hunter = (id: number, distance: number, extra: Partial<ZombieSighting> = {}) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra });

describe("dmn: the plan compiles it", () => {
  test("all five primitives are accepted as written, a missing one stays unset, an unknown one is noted", () => {
    for (const action of DMN_ACTIONS) {
      const compiled = compilePlan({ nodes: [{ action: { type: "wait", seconds: 1 } }], dmn: action });
      expect(compiled.ok && compiled.plan.dmn).toBe(action);
    }
    const missing = compilePlan({ nodes: [{ action: { type: "wait", seconds: 1 } }] });
    expect(missing.ok && missing.plan.dmn).toBeNull();
    const unknown = compilePlan({ nodes: [{ action: { type: "wait", seconds: 1 } }], dmn: "dance" });
    expect(unknown.ok && unknown.plan.dmn).toBeNull();
    expect(unknown.ok && unknown.notes.join(" ")).toContain("dmn“dance”不认识");
    const alias = compilePlan({ nodes: [{ action: { type: "wait", seconds: 1 } }], dmn: "tidy" });
    expect(alias.ok && alias.plan.dmn).toBe("tidy_home");
  });

  test("a missing or misplaced one resolves to the safe default for where the body is", () => {
    expect(resolveDmn(null, false)).toBe("tidy_home");
    expect(resolveDmn(null, true)).toBe("cautious_drift");
    expect(resolveDmn("cautious_drift", false)).toBe("tidy_home");
    expect(resolveDmn("loot_more", true)).toBe("cautious_drift");
    expect(resolveDmn("sit_rest", true)).toBe("cautious_drift");
    expect(resolveDmn("stand_still", true)).toBe("stand_still");
    expect(resolveDmn("sit_rest", false)).toBe("sit_rest");
  });

  test("the tool schema carries it, the prompt teaches it, every primitive has a plain label", () => {
    expect(Object.keys(SUBMIT_PLAN_PARAMETERS.properties)).toContain("dmn");
    for (const action of DMN_ACTIONS) {
      expect(SYSTEM_PROMPT).toContain(action);
      expect(DMN_LABELS[action as DmnAction]).toMatch(/^[\u4e00-\u9fa5]+$/);
    }
    // the daytime guidance: no long waits indoors while healthy, explore new houses, evening is when to go home
    expect(SYSTEM_PROMPT).toContain("白天别窝着");
    expect(SYSTEM_PROMPT).toContain("探周边没进过的新屋");
    expect(SYSTEM_PROMPT).toContain("傍晚天黑");
  });
});

describe("dmn: what the body does when the plan ends well", () => {
  test("tidy_home: an open door next to the character is shut while the model is asked; the screen says so", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    exec.load(quick("tidy_home"));
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the door to be shut");
    expect(bridge.called("doorToggle")[0]!.args).toMatchObject({ objectKey: "door:front", op: "close" });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ event: "ok", dmn: "tidy_home" });
    const view = exec.planView!;
    expect(view).toMatchObject({ thinking: true, dmnLabel: "顺手整理", dmnNote: "顺手整理 · 正在规划下一步" });
    // the same door is not worked at again every round
    await sleep(60);
    expect(bridge.called("doorToggle")).toHaveLength(1);
  });

  test("tidy_home in the safehouse: the heavy surplus goes into the box, food and dressings stay on the character", async () => {
    const { bridge, exec } = rig({ inSafehouse: () => true });
    bridge.player.inventoryWeight = 0;
    bridge.inventoryItems = [
      item(1, "Hammer", "Anvil", "Tool", 12),
      item(2, "Apple", "Apple", "Food", 0.5, { food: {} }),
      item(3, "Bandage", "Bandage", "FirstAid", 0.2, { medical: { canBandage: true } }),
    ];
    bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y + 1, 50)];
    exec.load(quick("tidy_home"));
    await until(() => bridge.called("transferItem").length > 0, 2_000, "the surplus to be put away");
    expect(bridge.called("transferItem").map((call) => (call.args as { itemId: number }).itemId)).toEqual([1]);
    expect(bridge.called("transferItem")[0]!.args).toMatchObject({ from: "inventory", to: "obj:crate" });
    expect(isSurplusLoot(item(2, "Apple", "Apple", "Food", 0.5, { food: {} }))).toBe(false);
  });

  test("loot_more: the next unopened box is gone through (only what is worth carrying), and not opened twice", async () => {
    const { bridge, exec } = rig();
    bridge.containerList = [container("obj:drawer", "dresser", HOME.x + 2, HOME.y, 20, [item(10, "Apple", "Apple", "Food", 0.4, { food: {} }), item(11, "Pen", "Pen", "Misc", 0.1), item(12, "Rotten", "Old Meat", "Food", 0.5, { food: { rotten: true } })])];
    exec.load(quick("loot_more"));
    await until(() => bridge.called("transferItem").length > 0, 2_000, "the box to be opened");
    await sleep(80);
    expect(bridge.called("transferItem").map((call) => (call.args as { itemId: number }).itemId)).toEqual([10]);
    expect(bridge.called("transferItem")[0]!.args).toMatchObject({ from: "obj:drawer", to: "inventory" });
    expect(exec.planView?.dmnLabel).toBe("顺手翻找");
  });

  test("loot_more: the garment or bag the character is missing is put on first", async () => {
    const { bridge, exec } = rig();
    const shoes = item(20, "Shoes", "Sneakers", "Clothing", 0.8, { clothing: { bodyLocation: "Shoes" } });
    const shirt = item(21, "Shirt", "Shirt", "Clothing", 0.2, { clothing: { bodyLocation: "Shirt" }, equipped: true });
    bridge.inventoryItems = [shoes, shirt];
    exec.load(quick("loot_more"));
    await until(() => bridge.called("wearItem").length > 0, 2_000, "the shoes");
    expect(bridge.called("wearItem")[0]!.args).toBe(20);
    expect(pickWearable({ backBag: null }, [shoes, shirt], new Set([20]))).toBeNull(); // tried once, never again
    const small = item(30, "Bag", "Small Bag", "Container", 0.5, { bag: { capacity: 8, key: "bag:30", canBeEquipped: "Back" }, equipped: true });
    const big = item(31, "Bag", "Hiking Bag", "Container", 1, { bag: { capacity: 20, key: "bag:31", canBeEquipped: "Back" } });
    expect(pickWearable({ backBag: "x" } as never, [small, big], new Set())?.id).toBe(31);
    expect(pickWearable({ backBag: null }, [big], new Set())?.id).toBe(31);
  });

  test("cautious_drift outdoors: a slow smooth walk along the safest open heading, never a run, never standing in the street", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    // east is where the zombie is, south and south-west are the most open wedges: the drift goes south
    bridge.cerebellum.sectorData = sectorsOf([10, 3, 12, 2, 14, 13, 6, 4], { 2: { count: 1, nearest: 5 } });
    exec.load(quick("cautious_drift"));
    await until(() => inDmn(exec, "戒备移动"), 2_000, "the drift to start");
    bridge.setZombies([hunter(1, 12, { targetsPlayer: false })]); // past sight range: no event, only the drift
    await until(() => adopted(bridge, "head").length > 0, 3_000, "the drift order");
    const order = adopted(bridge, "head").at(-1)!;
    expect(order.kind).toBe("navigate");
    expect(order.anchor).toMatchObject({ dir: "S" });
    expect(order.params).toMatchObject({ run: false });
    expect(bridge.called("walkTo")).toHaveLength(0); // never the blind walk
  });
  test("cautious_drift outdoors with nothing in sight: it still moves, on the best open heading, in one long smooth leg of 8-12 tiles", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    bridge.cerebellum.sectorData = sectorsOf([5, 14, 6, 6, 6, 6, 6, 6]);
    exec.load(quick("cautious_drift"));
    await until(() => adopted(bridge, "head").length > 0, 3_000, "the drift order");
    const order = adopted(bridge, "head")[0]!;
    expect(order.anchor).toMatchObject({ dir: "NE" });
    const dist = (order.anchor as { dist: number }).dist;
    // soak-v2 wrote 112 short heads of 2-6 tiles (2.5-3 s each): a drift leg is 8-12 tiles now, one order the plan interrupts when it arrives
    expect(dist).toBeGreaterThanOrEqual(DMN_DRIFT_LEG_MIN);
    expect(dist).toBeLessThanOrEqual(DMN_DRIFT_LEG_MAX);
    expect(order.params).toMatchObject({ run: false });
  });
  test("cautious_drift never walks a leg past what the sector report says is clear, and prefers a heading with room for a real leg", async () => {
    // only a 6-tile heading and a 14-tile one: the long one wins (minClear 8 first), and a leg is never longer than clear - 1
    const roomy = rig();
    roomy.bridge.player.isOutside = true;
    roomy.bridge.cerebellum.sectorData = sectorsOf([6, 3, 3, 3, 3, 3, 3, 10]);
    roomy.exec.load(quick("cautious_drift"));
    await until(() => adopted(roomy.bridge, "head").length > 0, 3_000, "the drift order");
    expect(adopted(roomy.bridge, "head")[0]!.anchor).toMatchObject({ dir: "NW", dist: 9 });
    // nothing has 8 tiles: the best 4+ heading is taken, for what is clear of it
    const tight = rig();
    tight.bridge.player.isOutside = true;
    tight.bridge.cerebellum.sectorData = sectorsOf([3, 3, 3, 3, 3, 3, 3, 6]);
    tight.exec.load(quick("cautious_drift"));
    await until(() => adopted(tight.bridge, "head").length > 0, 3_000, "the short drift order");
    expect(adopted(tight.bridge, "head")[0]!.anchor).toMatchObject({ dir: "NW", dist: 5 });
  });
  test("cautious_drift outdoors with every heading shut: no standing on the grass — slow watch-walk rounds that turn to a new heading each time", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    bridge.cerebellum.sectorData = sectorsOf([1, 1, 1, 1, 1, 1, 1, 1]);
    exec.load(quick("cautious_drift"));
    await until(() => inDmn(exec, "戒备移动"), 2_000, "the drift to start");
    await until(() => adopted(bridge).filter((order) => order.stance === "head" || order.stance === "goto").length >= 5, 8_000, "the watch walk rounds");
    const heads = adopted(bridge, "head");
    expect(heads.every((order) => (order.params as { run?: boolean }).run === false)).toBe(true); // never a run
    const dirs = new Set(heads.map((order) => (order.anchor as { dir: string }).dir));
    expect(dirs.size).toBeGreaterThan(1); // the facing changes round to round
    expect(heads.every((order) => (order.anchor as { dist: number }).dist <= 4.5)).toBe(true);
  });
  test("the idle watch-walk is on a leash: it turns back toward where the idle began instead of wandering off", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    bridge.cerebellum.sectorData = sectorsOf([1, 1, 1, 1, 1, 1, 1, 1]);
    exec.load(quick("cautious_drift"));
    await until(() => inDmn(exec, "戒备移动"), 2_000, "the drift to start");
    await until(() => adopted(bridge, "head").length >= 6, 15_000, "the watch-walk legs");
    // the factory script walks short legs round the spot and, once it is four tiles out, a leg back toward it: it never ends far from where it began
    const heads = adopted(bridge, "head");
    expect(heads.every((order) => (order.params as { run?: boolean }).run === false && (order.anchor as { dist: number }).dist <= 4.5)).toBe(true);
    expect(Math.hypot(bridge.player.x - HOME.x, bridge.player.y - HOME.y)).toBeLessThan(6);
  }, 30_000);
  test("tidy_home with nothing left to tidy: the character paces the room a little instead of standing", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = false;
    exec.load(quick("tidy_home"));
    await until(() => inDmn(exec, "顺手整理"), 2_000, "the tidy to start");
    await until(() => adopted(bridge, "head").length >= 3, 8_000, "the pacing");
    expect((adopted(bridge, "head").at(-1)!.params as { run: boolean }).run).toBe(false);
  });
  test("the indoor pace reads /sectors: in a small room where every way is under 2.5 squares it sends no head order at all (nothing walked at the corner)", async () => {
    const { bridge, exec, logs } = rig();
    bridge.player.isOutside = false;
    bridge.cerebellum.sectorData = sectorsOf([1, 2, 2.4, 1, 0, 2, 1, 2.4]);
    exec.load(quick("tidy_home"));
    await until(() => inDmn(exec, "顺手整理"), 2_000, "the tidy to start");
    await until(() => logs.filter((entry) => (entry.data as { action?: string } | undefined)?.action === "pace_skip").length >= 2, 4_000, "the skipped rounds");
    expect(bridge.called("sectors").length).toBeGreaterThanOrEqual(2);
    expect(adopted(bridge, "head")).toHaveLength(0);
    expect(logs.some((entry) => (entry.data as { action?: string; reason?: string } | undefined)?.reason === "no_clear_sector")).toBe(true);
  });
  test("the indoor pace only turns to a sector with 2.5+ squares clear and no zombie close, and its step stays a square short of the wall", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = false;
    // E has 3 clear (step <= 2), SW has 2.5 (step 1.5), W has 9 but a zombie 3 squares off, NW has 9 and the nearest zombie is 6 off
    bridge.cerebellum.sectorData = sectorsOf([1, 1, 3, 1, 1, 2.5, 9, 9], { 6: { count: 1, nearest: 3 }, 7: { count: 1, nearest: 6 } });
    exec.load(quick("tidy_home"));
    await until(() => inDmn(exec, "顺手整理"), 2_000, "the tidy to start");
    await until(() => adopted(bridge, "head").length >= 4, 8_000, "the pacing");
    const clear: Record<string, number> = { N: 1, NE: 1, E: 3, SE: 1, S: 1, SW: 2.5, W: 9, NW: 9 };
    for (const order of adopted(bridge, "head")) {
      const anchor = order.anchor as { dir: string; dist: number };
      expect(["E", "SW", "NW"]).toContain(anchor.dir); // never N / NE / SE / S (a wall), never W (a zombie 3 squares off)
      expect(clear[anchor.dir]! >= 2.5).toBe(true);
      expect(anchor.dist).toBeLessThanOrEqual(clear[anchor.dir]! - 1);
      expect(anchor.dist).toBeGreaterThanOrEqual(1.2);
    }
  });
  test("sit_rest sits down; stand_still does nothing at all", async () => {
    const sit = rig();
    sit.bridge.player.endurance = 0.2; // only a truly winded character sits
    sit.exec.load(quick("sit_rest"));
    await until(() => sit.bridge.called("sitRest").length > 0, 2_000, "the sit");
    expect(sit.bridge.called("sitRest")[0]!.args).toBe(true);
    expect(sit.exec.planView?.dmnLabel).toBe("喘口气回耐力");

    const still = rig();
    still.exec.load(quick("stand_still"));
    await until(() => inDmn(still.exec, "原地警戒"), 2_000, "the standing watch");
    const before = still.bridge.calls.length;
    await sleep(80);
    expect(still.bridge.calls.slice(before).filter((call) => ["walkTo", "doorToggle", "transferItem", "sitRest", "wearItem"].includes(call.name))).toHaveLength(0);
  });

  test("left out: indoors the home is tidied, outdoors the body drifts", async () => {
    const indoors = rig();
    indoors.exec.load(quick());
    await until(() => inDmn(indoors.exec), 2_000, "the indoors default");
    expect(indoors.exec.planView?.dmnLabel).toBe("顺手整理");

    const outdoors = rig();
    outdoors.bridge.player.isOutside = true;
    outdoors.exec.load(quick());
    await until(() => inDmn(outdoors.exec), 2_000, "the outdoors default");
    expect(outdoors.exec.planView?.dmnLabel).toBe("戒备移动");
  });

  test("the end of the plan is the one wake: nothing asks for the next plan while the last step is still running, and the wake carries the default-mode action", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    bridge.cerebellum.navMs = 300;
    exec.load(plan({ dmn: "tidy_home", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 3, y: HOME.y } }] }));
    await sleep(120);
    expect(wakes).toHaveLength(0); // the last step is still walking (the cerebellum's lease is renewed meanwhile): no pre-wake, no queued plan
    expect(bridge.called("ctlIntent").length).toBeGreaterThan(1); // renewals, not new orders
    expect(adopted(bridge, "goto")).toHaveLength(1);
    await until(() => wakes.length > 0, 2_000, "the end-of-plan wake");
    expect(wakes[0]).toMatchObject({ event: "ok", nodeId: "n1", dmn: "tidy_home" });
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the body busy while the model thinks");
    expect(wakes).toHaveLength(1);
    expect(logs.map((entry) => entry.event)).not.toContain("plan_tail_wake");
    expect(logs.map((entry) => entry.event)).not.toContain("plan_queued");
  });

  test("a plan that only waited has no default-mode action (nothing to fill)", async () => {
    const { exec, wakes } = rig();
    exec.load(plan({ nodes: [{ action: { type: "wait", seconds: 0.05, sit: true } }] }));
    await until(() => exec.planView === null, 2_000, "the idle plan");
    expect(wakes).toHaveLength(0);
  });
});

describe("dmn: a new plan takes over at once", () => {
  test("the new plan stops the running default-mode action and starts its first step in well under a second", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.endurance = 0.2;
    exec.load(quick("sit_rest"));
    await until(() => bridge.called("sitRest").length > 0, 2_000, "the sit");
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    const at = Date.now();
    exec.load(plan({ title: "关门", nodes: [{ id: "m1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 1_500, "the new plan's first step");
    expect(Date.now() - at).toBeLessThan(600);
    await until(() => bridge.called("sitRest").some((call) => call.args === false), 1_000, "standing up");
    expect(exec.planView?.dmnLabel ?? null).toBeNull();
    // the swap itself woke nobody: the only wake about the first plan is its own end (the new plan's own steps may report later)
    expect(wakes.filter((wake) => wake.nodeId === "n1")).toHaveLength(1);
    expect(wakes.every((wake) => wake.source === "result")).toBe(true);
  });

  test("a plan that arrives in the middle of a drift is not waited for: the drift's order gives the hand back and the new step starts", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    bridge.cerebellum.navMs = 2_000;
    exec.load(quick("cautious_drift"));
    await until(() => inDmn(exec), 3_000, "the drift");
    bridge.setZombies([hunter(1, 12, { targetsPlayer: false })]);
    await until(() => adopted(bridge, "head").length > 0, 3_000, "the long drift walk");
    const at = Date.now();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    exec.load(plan({ nodes: [{ id: "m1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 1_500, "the new plan");
    expect(Date.now() - at).toBeLessThan(700);
    // the timed step does not run with the hand held: the drift's order was released first
    expect(bridge.cerebellum.releases.length).toBeGreaterThan(0);
    expect(bridge.cerebellum.intent).toBeNull();
  });
});

describe("dmn: the emergency floor holds while it runs", () => {
  test("a zombie on the character ends it: the plan's while-thinking action runs and the thinking layer is told again", async () => {
    const { bridge, exec, wakes } = rig();
    arm(bridge); // the factory script fights an armed, healthy character
    bridge.player.endurance = 0.2;
    exec.load(quick("sit_rest", { default_while_thinking: "shove_or_fight" }));
    await until(() => bridge.called("sitRest").length > 0, 2_000, "the sit");
    bridge.player.endurance = 1; // breath back: the fight is on
    bridge.setZombies([hunter(7, 1.2)]);
    await until(() => wakes.length > 1, 2_000, "the second wake");
    expect(wakes[1]).toMatchObject({ event: "zombie_1", source: "live", whileThinking: "shove_or_fight" });
    expect(wakes[1]!.note).toContain("喘口气回耐力");
    await until(() => adopted(bridge, "clear_pocket").length > 0, 2_000, "the body to fight");
    expect(exec.planView?.dmnLabel ?? null).toBeNull();
    expect(bridge.called("sitRest").some((call) => call.args === false)).toBe(true);
  });

  test("fresh bleeding ends it: the plan's hand-over action runs and the model is told again with the wound", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(quick("stand_still"));
    await until(() => inDmn(exec), 2_000, "the DMN");
    await sleep(100);
    expect(wakes).toHaveLength(1);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    await until(() => wakes.length > 1, 2_000, "the new wound");
    expect(wakes[1]).toMatchObject({ event: "bleeding", source: "live" });
    expect(wakes[1]!.note).toContain("原地警戒时遇到“身上在流血”");
    expect(exec.planView?.dmnLabel ?? null).toBeNull();
    expect(exec.planView?.thinking).toBe(true);
  });
  test("a zombie that has only noticed the character, or is walking about, does not end it", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(quick("stand_still"));
    await until(() => inDmn(exec), 2_000, "the DMN");
    bridge.setZombies([hunter(1, 6, { meleeReachable: false }), hunter(2, 8, { targetsPlayer: false })]);
    await sleep(200);
    expect(wakes).toHaveLength(1);
    expect(inDmn(exec)).toBe(true);
  });

  test("two zombies close in during it: a sprint away (the cerebellum retreats far), and the model told once the sprint has started", async () => {
    const { bridge, exec, wakes, wakeWalks } = rig();
    exec.load(quick("stand_still", { default_while_thinking: "kite_away" }));
    await until(() => inDmn(exec), 2_000, "the DMN");
    bridge.setZombies([hunter(1, 1.5), hunter(2, 3.4)]);
    await until(() => wakes.length > 1, 3_000, "the second wake");
    expect(wakes[1]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint" });
    expect(wakeWalks[1]).toBeGreaterThanOrEqual(1); // the sprint was already under way when the model was asked
    const sprint = adopted(bridge, "peel_retreat")[0];
    expect(sprint).toBeDefined();
    expect(sprint!.params).toMatchObject({ distance: 25 });
  });
});

describe("a new plan replaces whatever the body is doing, with no pre-wake and no queue (the only seam is the default-mode action)", () => {
  const next = () => plan({ title: "接着", nodes: [{ id: "m1", action: { type: "door", key: "door:front", op: "close" } }] });

  for (const sit of [false, true]) {
    test(`a long ${sit ? "sit_rest" : "wait"} as the last step: the plan that arrives cuts it at once, and nobody was asked early`, async () => {
      const { bridge, exec, wakes, logs } = rig();
      bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, {})];
      exec.load(plan({ nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "open" } }, { id: "n2", label: "坐着等", action: { type: "wait", seconds: 30, sit } }] }));
      await until(() => exec.planView?.nodes.some((node) => node.id === "n2" && node.state === "current") === true, 2_000, "the last step");
      await sleep(40);
      expect(wakes).toHaveLength(0); // nobody was asked while the last step runs
      const at = Date.now();
      exec.load(next());
      await until(() => bridge.called("doorToggle").some((call) => (call.args as { op: string }).op === "close"), 2_000, "the new plan");
      expect(Date.now() - at).toBeLessThan(500); // not 30 s
      expect(exec.currentPlan?.title).toBe("接着");
      expect(wakes).toHaveLength(0);
      expect(logs.map((entry) => entry.event).filter((event) => event.startsWith("plan_tail") || event.startsWith("plan_queue"))).toEqual([]);
      if (sit) expect(bridge.called("sitRest").some((call) => call.args === false)).toBe(true);
    });
  }

  test("a last step that finishes asks once with the picture of that moment; the plan that answers interrupts the default-mode action at once", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    exec.load(plan({ dmn: "tidy_home", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 3, y: HOME.y } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok", dmn: "tidy_home" });
    await until(() => inDmn(exec, "顺手整理"), 2_000, "the default-mode action");
    const at = Date.now();
    exec.load(next());
    await until(() => exec.planView?.dmnLabel === undefined || exec.planView?.dmnLabel === null, 1_000, "the DMN to end");
    await until(() => bridge.called("doorToggle").some((call) => (call.args as { op: string }).op === "close"), 2_000, "the new plan's first step");
    expect(Date.now() - at).toBeLessThan(600);
    expect(wakes).toHaveLength(1);
  });
});

describe("a crowd is met earlier: the second zombie is answered while it is still about four tiles out", () => {
  test("the pair radius reaches out to about four tiles", () => {
    expect(PAIR_RADIUS).toBeGreaterThanOrEqual(3.8);
    expect(PAIR_RADIUS).toBeLessThanOrEqual(4);
  });

  test("a second standing zombie at 3.6 tiles is zombie_2plus and the retreat is a sprint (it used to be zombie_1 and a stand-up fight)", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "wait", seconds: 5 } }] }));
    await sleep(20);
    bridge.setZombies([hunter(1, 1.2), hunter(2, 3.6)]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", source: "live", whileThinking: "kite_sprint" });
    await until(() => adopted(bridge, "peel_retreat").length > 0, 1_000, "the sprint");
    expect(adopted(bridge, "peel_retreat")[0]!.params).toMatchObject({ distance: 25 });
  });
  test("a second one at 4.3 tiles, or one already on the ground, is still the one-zombie case", async () => {
    for (const second of [hunter(2, 4.3), hunter(2, 3.0, { knockedDown: true })]) {
      const { bridge, exec, wakes } = rig();
      exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 5 } }] }));
      await sleep(20);
      bridge.setZombies([hunter(1, 1.2), second]);
      await until(() => wakes.length > 0, 2_000, "the wake");
      expect(wakes[0]!.event).toBe("zombie_1");
    }
  });

  test("a combat step takes a pair itself (no early hand-over); a crowd past what the cerebellum will take blows its fuse and ends the step as zombie_2plus", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(1, 1.0), hunter(2, PAIR_RADIUS - 0.2, { x: HOME.x, y: HOME.y + PAIR_RADIUS - 0.2 }), hunter(3, 2.5), hunter(4, 3.0)]);
    exec.load(plan({ default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" }, on: { zombie_2plus: "ask_l2:kite_away" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint", source: "result" });
    expect(wakes[0]!.note).toContain("围上来的僵尸太多");
  });
});

describe("the screen says what the body is doing between two plans", () => {
  test("the overlay line reads 「顺手整理 · 正在规划下一步」 with no engine words", () => {
    const plan = { title: "走两步", reason: "r", nodes: [{ id: "n1", label: "走两步", state: "done" }], activeBranches: [], thinking: true, whileThinkingLabel: null, triggerNote: "x", dmnLabel: "戒备移动", dmnNote: "戒备移动 · 正在规划下一步" };
    const line = overlay.planReason({ plan, evolution: null });
    expect(line).toEqual({ chip: "顺手", text: "戒备移动 · 正在规划下一步", subject: false });
    expect(line.text).not.toMatch(/dmn|L1|L2|DAG|node|ask_l2/i);
    // without it the line is what it was
    expect(overlay.planReason({ plan: { ...plan, dmnLabel: null, dmnNote: null, thinking: false }, evolution: null }).chip).toBe("思路");
  });
});
