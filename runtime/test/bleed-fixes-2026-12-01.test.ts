import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { canDressWith } from "../src/items";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { runGate } from "../src/reflex-script/gate";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { ScriptSandbox } from "../src/reflex-script/sandbox";
import { ReflexStore } from "../src/reflex-script/store";
import { emptySectors, type ReflexSnapshot } from "../src/reflex-script/types";
import { compilePlan } from "../src/plan-dag";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { until } from "./harness";
import { scriptedReflex } from "./reflex-helpers";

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

const bleeding = [{ part: "Neck", bleeding: true }];
const dressing = () => item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });
const wornSocks = () => item(80, "Socks_Ankle", "Ankle Socks", "Clothing", 0.1, { equipped: true, rippableWorn: "RipClothing" });
const hunter = (id: number, distance: number, extra: Record<string, unknown> = {}) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra });

function rig(reflex?: ReflexRuntime) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake), log: (event, data) => logs.push({ event, data }), ...(reflex ? { reflex } : {}) });
  return { bridge, exec, wakes, logs };
}

describe("bug 1: v0 bleeding with no dressing never falls into clear_pocket", () => {
  const tick = (snap: ReflexSnapshot) => new ReflexRuntime({ store: ReflexStore.open(null) }).tickReflex(snap).action;
  // the 14:16:20 picture: bleeding, nothing to dress with, a hunter 5 tiles off, full health, armed, the thinking layer still writing
  const picture = (over: Partial<ReflexSnapshot> = {}) => calm({ bleeding: 1, hasBandage: false, zombies: [zombie(1, 5, 0)], nearestAnyDist: 5, zombiesReachable: 1, standingReachable: 1, nearestStandingDist: 5, ...over });

  test("bleeding, no dressing, a hunter around: it peels away (old: clear_pocket every 250 ms into the bridge's bleeding fuse)", () => {
    expect(tick(picture())).toMatchObject({ type: "combat", stance: "peel_retreat" });
    expect(tick(picture({ planKind: "idle" }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
    expect(tick(picture({ planKind: "navigate", planTarget: "E", heading: "E", zombiesAhead: 1, zombies: [zombie(1, 2, 0)] }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("the same picture without a wound still fights, and a wound with nobody around is left alone", () => {
    expect(tick(picture({ bleeding: 0 }))).toEqual({ type: "combat", stance: "clear_pocket" });
    expect(tick(calm({ bleeding: 1, hasBandage: false }))).toBeNull();
  });

  test("the thinking-gap fight branch itself demands bleeding === 0 (the early exit removed, still never clear_pocket)", () => {
    const early = "  if (snap.bleeding > 0 && !snap.hasBandage && threats.length > 0) return peel(snap, mem, threats);\n";
    expect(DEFAULT_SCRIPT_V0).toContain(early);
    const sandbox = ScriptSandbox.load(DEFAULT_SCRIPT_V0.replace(early, ""));
    expect(sandbox.call("reflex", picture()).action).toMatchObject({ type: "combat", stance: "peel_retreat" });
    expect(sandbox.call("reflex", picture({ bleeding: 0 })).action).toEqual({ type: "combat", stance: "clear_pocket" });
  });

  test("the gate still reads 12/12 on the fixed v0", () => {
    const report = runGate(DEFAULT_SCRIPT_V0);
    expect([report.publicPassed, report.publicTotal, report.holdoutPassed, report.holdoutTotal, report.faults]).toEqual([8, 8, 4, 4, 0]);
    expect(report.ok).toBe(true);
  });
});

describe("bug 1: an upgraded builtin v0 reaches the disk", () => {
  const OLD = "// the old factory text\nfunction reflex(snap, mem) { return { type: 'idle' }; }\nfunction dmn(snap, mem) { return null; }\n";
  const tmp = () => mkdtempSync(join(tmpdir(), "pz-v0sync-"));

  test("v0 live: a stale v0.js and active.js are replaced by the current factory script", () => {
    const dir = tmp();
    try {
      ReflexStore.open(dir);
      writeFileSync(join(dir, "history", "v0.js"), OLD);
      writeFileSync(join(dir, "active.js"), OLD);
      const store = ReflexStore.open(dir);
      expect(store.activeVersion).toBe(0);
      expect(store.activeSource()).toBe(DEFAULT_SCRIPT_V0);
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(readFileSync(join(dir, "history", "v0.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(new ReflexRuntime({ store }).tickReflex(calm({ bleeding: 1, zombies: [zombie(1, 5, 0)] })).action).toMatchObject({ stance: "peel_retreat" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an evolved v1 live: v1.js and active.js are never touched, only the v0 fallback copy is refreshed", () => {
    const dir = tmp();
    try {
      const first = ReflexStore.open(dir);
      const v1 = "function reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return null; }\n// evolved\n";
      first.commitEvolved(v1, { summary: "v1", generation: 12, gate: null });
      writeFileSync(join(dir, "history", "v0.js"), OLD);
      const store = ReflexStore.open(dir);
      expect(store.activeVersion).toBe(1);
      expect(store.activeSource()).toBe(v1);
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(v1);
      expect(readFileSync(join(dir, "history", "v1.js"), "utf8")).toBe(v1);
      expect(readFileSync(join(dir, "history", "v0.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(store.rollback("test")).toMatchObject({ from: 1, to: 0 });
      expect(store.activeSource()).toBe(DEFAULT_SCRIPT_V0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bug 2: the emergency dressing tears a worn garment when nothing else is left", () => {
  test("canDressWith is the single definition: a dressing, a carried non-favourite rag source, a worn tearable garment; not shoes, favourites, dirty rags", () => {
    expect(canDressWith(dressing())).toBe(true);
    expect(canDressWith(item(1, "Shirt", "Shirt", "Clothing", 0.2, { rippable: "RipClothing" }))).toBe(true);
    expect(canDressWith(wornSocks())).toBe(true);
    expect(canDressWith({ ...wornSocks(), favorite: true })).toBe(false);
    expect(canDressWith({ ...item(2, "Shirt", "Shirt", "Clothing", 0.2, { rippable: "RipClothing" }), favorite: true })).toBe(false);
    expect(canDressWith(item(3, "Shoes", "Shoes", "Clothing", 0.9, { equipped: true }))).toBe(false);
    expect(canDressWith(item(4, "RippedSheetsDirty", "Dirty Ripped Sheets", "Household", 0.1, { medical: { canBandage: true, bandagePower: 2 } }))).toBe(false);
  });

  test("dressWounds: nothing in the pack, socks on the body, a bleeding wound -> the second ask with allowEquipped:true, the wound is dressed (old: plan_bandage_now_none)", async () => {
    const always = scriptedReflex("function reflex(snap, mem) { return snap.bleeding > 0 ? { type: 'bandage' } : null; }\nfunction dmn(snap, mem) { return null; }\n");
    const { bridge, exec, logs } = rig(always);
    bridge.inventoryItems = [wornSocks()];
    bridge.player.injuries = bleeding;
    bridge.cerebellum.navMs = 3_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 30 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 3_000, "the wound closed");
    const rips = bridge.called("ripClothing").map((call) => (call.args as { allowEquipped?: boolean }).allowEquipped === true);
    expect(rips[0]).toBe(false); // the pack first
    expect(rips).toContain(true); // then the body
    expect(logs.some((entry) => entry.event === "plan_bandage_now_none")).toBe(false);
  });

  test("the script's hasBandage agrees with it: worn tearable clothes and nothing else -> the factory script dresses (old: hasBandage=false, kept bleeding)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.inventoryItems = [wornSocks()];
    bridge.player.injuries = bleeding;
    bridge.cerebellum.navMs = 3_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 30 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", source: "live" });
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 3_000, "the wound closed");
    expect(logs.some((entry) => entry.event === "plan_bandage_now_none")).toBe(false);
  });

  test("a favourite garment on the body is not torn and the script does not claim a dressing it cannot use", async () => {
    const { bridge, exec, logs } = rig();
    bridge.inventoryItems = [{ ...wornSocks(), favorite: true }];
    bridge.player.injuries = bleeding;
    bridge.cerebellum.navMs = 300;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 30 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 3_000, "the plan");
    expect(bridge.called("ripClothing")).toHaveLength(0);
    expect(logs.some((entry) => entry.event === "plan_bandage_now_none")).toBe(false);
  });
});

describe("bug 3: a dressing is not cut by a zombie that has only been noticed far away", () => {
  const bandagePlan = () => plan({ nodes: [{ id: "n1", action: { type: "bandage" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] });

  test("a formal bandage step with a hunter spotted 8.4 tiles off runs to its end, nobody is woken (old: cut by `spotted`)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.actionMs = 400;
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    exec.load(bandagePlan());
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing started");
    bridge.setZombies([hunter(3, 8.36)]);
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 4_000, "the second step");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
    expect(logs.find((entry) => entry.event === "plan_node_done" && entry.data?.id === "n1")?.data).toMatchObject({ event: "ok", source: "result" });
    expect(bridge.player.injuries.every((injury) => !injury.bleeding)).toBe(true);
  });

  test("a far zombie that has not noticed the character (zombie_unaware) does not cut it either", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.actionMs = 400;
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    exec.load(bandagePlan());
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing started");
    bridge.setZombies([hunter(4, 8, { targetsPlayer: false })]);
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 4_000, "the second step");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });

  test("the plan's own interactive tear-into-rags step is covered the same way", async () => {
    const { bridge, exec, wakes, logs } = rig();
    const RIP = "ISInventoryPaneContextMenu.onRipClothing";
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.interactMenus.set("item:91", [{ path: [1], label: "撕成碎布条", fn: RIP, class: "direct", available: true, reason: null, children: [] }]);
    bridge.interactQueues.set(RIP, { type: "ISRipClothing", ms: 500 });
    bridge.interactEffects.set(RIP, () => { bridge.player.injuries = []; });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { itemId: 91 }, path: [1], fn: RIP, label: "撕成碎布条" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => bridge.calls.some((call) => /interact/i.test(call.name)), 2_000, "the rip started");
    bridge.setZombies([hunter(5, 8.36)]);
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 4_000, "the second step");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });

  test("a hunter that has come inside the abort radius still cuts the dressing", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.actionMs = 1_500;
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    exec.load(bandagePlan());
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing started");
    bridge.setZombies([hunter(6, 2.2)]);
    await until(() => wakes.some((wake) => wake.source === "live"), 2_000, "the wake");
    expect(wakes.find((wake) => wake.source === "live")).toBeTruthy();
  });

  test("a hunter on the character (zombie_1, touching) cuts it", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.actionMs = 1_500;
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    exec.load(bandagePlan());
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing started");
    bridge.setZombies([hunter(7, 1.2)]);
    await until(() => wakes.some((wake) => wake.source === "live"), 2_000, "the wake");
    expect(wakes.find((wake) => wake.source === "live")).toBeTruthy();
  });
});
