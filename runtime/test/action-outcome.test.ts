/**
 * Bridge 0.6.2: the engine's own verdict on every timed action (`/state.actionSeq` + `recentActions`) is what ends a step —
 * not an empty action queue, which is also what a silent `isValid()` kick-out, a wall in the way or a hit looks like.
 */
import { describe, expect, test } from "bun:test";
import type { InteractOption } from "../src/bridge-types";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { compilePlan, type InteractionMap } from "../src/plan-dag";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";

const plan = (raw: unknown, context?: Parameters<typeof compilePlan>[1]) => {
  const result = compilePlan(raw, context);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const logs: string[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake), log: (event) => logs.push(event) });
  return { bridge, exec, wakes, logs };
}

const settled = (exec: DagExecutor): boolean => exec.planView?.nodes.every((node) => node.state === "done" || node.state === "skipped") ?? true;
const stop = { blocked: "ask_l2:stand_still" } as const;
const cancelledLogged = (logs: string[]): boolean => logs.includes("plan_action_cancelled");

/** The game's "wear it" entry for item `id` (`#1` of the picture L2 was shown). */
const wearMenu = (id: number): { fn: string; entry: InteractOption; refs: InteractionMap } => {
  const fn = "ISInventoryPaneContextMenu.onWearItems";
  const entry: InteractOption = { path: [1], label: "穿上", fn, class: "direct", available: true, reason: null, children: [] };
  return { fn, entry, refs: new Map([["#1", { target: { kind: "item" as const, itemId: id }, path: [1], fn, label: "穿上", class: "direct" }]]) };
};

/** A shirt that is put on by the menu entry; `worn()` tells whether the game really did it. */
function wearing(bridge: FakeBridge): { refs: InteractionMap; worn: () => boolean } {
  const shirt = item(2, "Shirt", "Shirt", "Clothing", 0.2, { clothing: { bodyLocation: "Torso" } });
  bridge.inventoryItems = [shirt];
  const wear = wearMenu(2);
  bridge.interactMenus.set("item:2", [wear.entry]);
  bridge.interactQueues.set(wear.fn, { type: "ISWearClothing", ms: 40 });
  bridge.interactEffects.set(wear.fn, () => {
    shirt.equipped = true;
  });
  return { refs: wear.refs, worn: () => shirt.equipped === true };
}

describe("interact: the engine's verdict, not an empty queue", () => {
  test("the control: an action the engine performed is an ok step", async () => {
    const { bridge, exec, wakes } = rig();
    const wear = wearing(bridge);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" } }] }, { interactions: wear.refs }));
    await until(() => settled(exec), 2_000, "the step");
    expect(wear.worn()).toBe(true);
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
  });

  test("a generic interact the engine silently kicks out of the queue (isValid false) is an honest blocked step", async () => {
    const { bridge, exec, wakes, logs } = rig();
    const wear = wearing(bridge);
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" }, on: stop }] }, { interactions: wear.refs }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    const blocked = wakes.find((wake) => wake.event === "blocked")!;
    expect(blocked.note).toContain("悄悄");
    expect(blocked.note).not.toMatch(/IS[A-Z]/); // no engine class names on the screen
    expect(wear.worn()).toBe(false);
    expect(cancelledLogged(logs)).toBe(true);
  });

  test("an interrupted one (stop, a hit) says it was interrupted", async () => {
    const { bridge, exec, wakes } = rig();
    const wear = wearing(bridge);
    bridge.silentCancel = "cancelled";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" }, on: stop }] }, { interactions: wear.refs }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("打断");
  });

  test("an older bridge (no recentActions) keeps the old behaviour: the empty queue ends the step, the caller's own read-back decides", async () => {
    const { bridge, exec, wakes, logs } = rig();
    const wear = wearing(bridge);
    bridge.reportActions = false;
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" }, on: stop }] }, { interactions: wear.refs }));
    await until(() => settled(exec), 2_000, "the step");
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
    expect(cancelledLogged(logs)).toBe(false);
  });

  test("an action the step's own abort cancelled is not blamed on the game: the new plan takes over, nobody is woken for it", async () => {
    const { bridge, exec, wakes, logs } = rig();
    const wear = wearing(bridge);
    bridge.interactQueues.set("ISInventoryPaneContextMenu.onWearItems", { type: "ISWearClothing", ms: 400 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" }, on: stop }] }, { interactions: wear.refs }));
    await until(() => bridge.called("interactInvoke").length > 0, 1_000, "the click");
    exec.load(plan({ title: "别的", nodes: [{ id: "m1", action: { type: "wait", seconds: 0.3 } }] }));
    await sleep(150);
    expect(wakes).toHaveLength(0);
    expect(cancelledLogged(logs)).toBe(false);
  });

  test("actions that ended before the step queued its own (stopped earlier) do not count against it", async () => {
    const { bridge, exec, wakes } = rig();
    const wear = wearing(bridge);
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, {})];
    await bridge.doorToggle({ objectKey: "door:front", op: "open", preferSide: "any" });
    await bridge.stop(); // a cancelled entry now sits in the engine's list, from before the step
    expect((await bridge.state()).recentActions?.at(-1)?.outcome).toBe("cancelled");
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", ref: "#1" } }] }, { interactions: wear.refs }));
    await until(() => settled(exec), 2_000, "the step after an old cancel");
    expect(wear.worn()).toBe(true);
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
  });
});

describe("craft: a craft the engine dropped is blocked as cancelled, before the pack read-back", () => {
  const recipes = (bridge: FakeBridge) => {
    bridge.craftRecipeList = [{ name: "RipClothing", displayName: "撕开衣服", category: "Miscellaneous", timeTicks: 10, canPerform: true, inputsSummary: "Trousers x1", outputsSummary: "Ripped Sheets x2" }];
    bridge.craftEffects.set("RipClothing", () => {
      bridge.inventoryItems.push(item(900, "RippedSheets", "Ripped Sheets", "Household", 0.1));
    });
  };

  test("silently dropped: blocked, the engine's reason is said", async () => {
    const { bridge, exec, wakes, logs } = rig();
    recipes(bridge);
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "craft", recipe: "RipClothing", label: "撕开衣服" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("悄悄");
    expect(cancelledLogged(logs)).toBe(true);
  });

  test("an older bridge falls back to the pack read-back: nothing changed means nothing was made", async () => {
    const { bridge, exec, wakes, logs } = rig();
    recipes(bridge);
    bridge.reportActions = false;
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "craft", recipe: "RipClothing", label: "撕开衣服" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("背包里什么都没变");
    expect(cancelledLogged(logs)).toBe(false);
  });

  test("performed: made", async () => {
    const { bridge, exec, wakes } = rig();
    recipes(bridge);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "craft", recipe: "RipClothing", label: "撕开衣服" } }] }));
    await until(() => settled(exec), 2_000, "the craft");
    expect(bridge.inventoryItems.some((entry) => entry.id === 900)).toBe(true);
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
  });
});

describe("door, climb_window, loot_nearby, store_loot, bandage use the same verdict", () => {
  test("door: dropped by the engine → blocked as cancelled (not the door read-back's wording)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, {})];
    bridge.silentCancel = "cancelled";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "open" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("打断");
    expect(cancelledLogged(logs)).toBe(true);
  });

  test("door: performed, and the door read-back still has to agree", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, {})];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "open" } }] }));
    await until(() => settled(exec), 2_000, "the door");
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
  });

  test("climb_window: the engine drops the climb → blocked as cancelled at once, the position was never crossed", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.player.isOutside = true;
    bridge.doorList = [door("window:side", "window", HOME.x, HOME.y - 1, { climbable: true, open: true })];
    bridge.windowDestinations.set("window:side", { x: HOME.x, y: HOME.y - 3, buildingId: 8 });
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:side" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(cancelledLogged(logs)).toBe(true);
    expect(wakes.find((wake) => wake.event === "blocked")!.note).not.toContain("没翻过去");
  });

  test("climb_window: performed → the position proves it", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.isOutside = true;
    bridge.doorList = [door("window:side", "window", HOME.x, HOME.y - 1, { climbable: true, open: true })];
    bridge.windowDestinations.set("window:side", { x: HOME.x, y: HOME.y - 3, buildingId: 8 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:side" } }] }));
    await until(() => settled(exec), 2_000, "the climb");
    expect(bridge.player.isOutside).toBe(false);
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
  });

  test("loot_nearby: every grab cancelled → blocked as cancelled; the item stayed in the box", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 50, [item(10, "Apple", "Apple", "Food", 0.4, { food: {} })])];
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "obj:crate" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("取消");
    expect(cancelledLogged(logs)).toBe(true);
    expect(bridge.inventoryItems).toHaveLength(0);
  });

  test("store_loot: every transfer cancelled → blocked as cancelled", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.inventoryItems = [item(5, "Hammer", "Hammer", "Tool", 1.5)];
    bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 50)];
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "store_loot", containerKey: "obj:crate" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("取消");
    expect(cancelledLogged(logs)).toBe(true);
  });

  test("bandage: a dressing the engine dropped is not 'wounds did not ease', it is cancelled", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.inventoryItems = [item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } })];
    bridge.player.injuries = [{ part: "Neck", bleeding: true }];
    bridge.silentCancel = "invalid";
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "bandage" }, on: stop }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("被游戏取消");
    expect(cancelledLogged(logs)).toBe(true);
    expect(bridge.player.injuries.every((injury) => injury.bleeding)).toBe(true);
  });
});
