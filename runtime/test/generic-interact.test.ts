import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import * as overlay from "../public/overlay.js";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { RUNTIME_ROOT } from "../src/config";
import type { InteractOption } from "../src/bridge-types";
import { BANDAGE_ABORT_RADIUS, BANDAGE_SAFE_RADIUS, DagExecutor, PANEL_DWELL_MS, type PlanWake } from "../src/dag-executor";
import { listOptions } from "../src/interact-view";
import { createGameTools, SUBMIT_PLAN_PARAMETERS } from "../src/l2-tools";
import { compilePlan, hasDevWords, planView, WHILE_THINKING_LABELS } from "../src/plan-dag";
import { SYSTEM_PROMPT } from "../src/prompt";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const opt = (path: number[], label: string, fn: string, extra: Partial<InteractOption> = {}): InteractOption => ({ path, label, fn, class: "direct", available: true, reason: null, children: [], ...extra });
const group = (path: number[], label: string, children: InteractOption[]): InteractOption => ({ path, label, fn: null, class: "group", available: true, reason: null, children });

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
  return { bridge, exec, wakes };
}

const WINDOW_TARGET = { kind: "world", x: 102, y: 100 } as const;
const CURTAIN = "ISWorldObjectContextMenu.onOpenCloseCurtain";
const INSPECT = "ISInventoryPaneContextMenu.onInspectClothing";
const settled = (exec: DagExecutor): boolean => exec.planView?.nodes.every((node) => node.state === "done" || node.state === "skipped") ?? true;

/** A fake game with a window (curtain entry) and a pair of trousers (panel entry). */
function world(bridge: FakeBridge) {
  let curtainOpen = true;
  bridge.interactMenus.set("world:102,100", [group([1], "窗户", [opt([1, 1], "打开窗户", "ISWorldObjectContextMenu.onOpenCloseWindow"), opt([1, 3], "关闭窗帘", CURTAIN)]), opt([2], "移动至", "ISWorldObjectContextMenu.onWalkTo")]);
  bridge.interactMenus.set("item:41", [opt([1], "穿上", "ISInventoryPaneContextMenu.onWearItems"), opt([2], "检查", INSPECT, { class: "panel" }), opt([3], "放置物品", "ISInventoryPaneContextMenu.onPlaceItemOnGround", { class: "needs_cursor" })]);
  bridge.interactQueues.set(CURTAIN, { type: "ISOpenCloseCurtain", ms: 30 });
  bridge.interactEffects.set(CURTAIN, () => {
    curtainOpen = false;
  });
  bridge.interactWindows.set(INSPECT, { className: "ISGarmentUI", title: "长裤 (西装)" });
  return { curtainOpen: () => curtainOpen };
}

describe("interact / craft steps in a plan", () => {
  test("an interact step compiles from the shapes a model writes: nested target, flat target, a path written as text", () => {
    const nested = plan({ nodes: [{ action: { type: "interact", target: { x: 102.7, y: 100.2, z: 0 }, path: [1, 3], fn: CURTAIN, label: "关窗帘" } }] });
    expect(nested.nodes[0]!.action).toEqual({ type: "interact", target: { kind: "world", x: 102, y: 100, z: 0 }, path: [1, 3], fn: CURTAIN, label: "关窗帘" });
    expect(nested.nodes[0]!.label).toBe("关窗帘");
    const flat = plan({ nodes: [{ action: { type: "interact", itemId: "41", path: "2", fn: INSPECT } }] });
    expect(flat.nodes[0]!.action).toMatchObject({ type: "interact", target: { kind: "item", itemId: 41 }, path: [2] });
    const text = plan({ nodes: [{ action: { type: "interact", target: { itemId: 41 }, path: "1.2", fn: INSPECT } }] });
    expect(text.nodes[0]!.action).toMatchObject({ path: [1, 2] });
  });

  test("a broken interact or craft step is refused with the field to fix", () => {
    const refuse = (action: unknown) => {
      const result = compilePlan({ nodes: [{ action }] });
      if (result.ok) throw new Error("accepted");
      return result.issues.join(" / ");
    };
    expect(refuse({ type: "interact", path: [1], fn: CURTAIN })).toContain("target");
    expect(refuse({ type: "interact", target: { itemId: 1 }, fn: CURTAIN })).toContain("path");
    expect(refuse({ type: "interact", target: { itemId: 1 }, path: [0], fn: CURTAIN })).toContain("path");
    expect(refuse({ type: "interact", target: { itemId: 1 }, path: [1] })).toContain("fn");
    expect(refuse({ type: "craft" })).toContain("recipe");
  });

  test("a craft step carries the recipe, the key item and the recipe's own name for the screen", () => {
    const crafted = plan({ nodes: [{ action: { type: "craft", recipe: "RipClothing", keyItemId: 41, label: "撕开衣服" } }] });
    expect(crafted.nodes[0]!.action).toEqual({ type: "craft", recipe: "RipClothing", keyItemId: 41, label: "撕开衣服" });
    expect(crafted.nodes[0]!.label).toBe("制作撕开衣服");
    expect(plan({ nodes: [{ action: { type: "craft", recipe: "RipClothing" } }] }).nodes[0]!.label).toBe("动手制作");
  });

  test("engine names never become a step label: a function, a recipe id or a dotted name falls back to plain words", () => {
    const compiled = plan({
      nodes: [
        { label: "ISWorldObjectContextMenu.onOpenCloseCurtain", action: { type: "interact", target: { x: 1, y: 1 }, path: [1], fn: CURTAIN } },
        { label: "MakeNewspaperHat", action: { type: "craft", recipe: "MakeNewspaperHat" } },
        { action: { type: "interact", target: { x: 1, y: 1 }, path: [1], fn: CURTAIN, label: "onToggleLight" } },
        { label: "关窗帘", action: { type: "interact", target: { x: 1, y: 1 }, path: [1], fn: CURTAIN } },
      ],
    });
    expect(compiled.nodes.map((node) => node.label)).toEqual(["动手操作一下", "动手制作", "动手操作一下", "关窗帘"]);
    for (const node of compiled.nodes) expect(hasDevWords(node.label)).toBe(false);
  });

  test("bandage_now is a while-thinking word with the label 先原地止血, spoken by its aliases, and the screen says 先 once", () => {
    expect(WHILE_THINKING_LABELS.bandage_now).toBe("先原地止血");
    const compiled = plan({ title: "守门", nodes: [{ id: "n1", action: { type: "wait", seconds: 5 }, on: { bleeding: "ask_l2:bandage_now", zombie_1: "ask_l2:bandage" } }, { id: "n2", action: { type: "wait", seconds: 1 } }] });
    expect(compiled.nodes[0]!.on).toEqual({ bleeding: "ask_l2:bandage_now", zombie_1: "ask_l2:bandage_now" });
    const view = planView(compiled, { currentNodeId: "n1" });
    expect(view.activeBranches.map((branch) => branch.targetLabel)).toEqual(["先原地止血再决定", "先原地止血再决定"]);
    expect(JSON.stringify(view)).not.toMatch(/先先|bandage_now|ask_l2/);
  });

  test("/overlay draws the route with the game's own words and none of the engine's", () => {
    const compiled = plan({
      title: "关好窗帘再歇歇",
      nodes: [
        { id: "n1", action: { type: "interact", target: { x: 102, y: 100 }, path: [1, 3], fn: CURTAIN, label: "关闭窗帘" }, on: { bleeding: "ask_l2:bandage_now" } },
        { id: "n2", action: { type: "craft", recipe: "RipClothing", label: "撕开衣服" } },
      ],
    });
    const view = planView(compiled, { currentNodeId: "n1" });
    expect(view.nodes.map((node) => node.label)).toEqual(["关闭窗帘", "制作撕开衣服"]);
    const win = new Window();
    win.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(readFileSync(join(RUNTIME_ROOT, "public", "overlay.html"), "utf8"))![1]!.replace(/<script[\s\S]*?<\/script>/g, "");
    overlay.renderDag(win.document as unknown as Document, { plan: view });
    const shown = win.document.body.textContent ?? "";
    expect(shown).toContain("关闭窗帘");
    expect(shown).toContain("制作撕开衣服");
    expect(shown).toContain("先原地止血再决定");
    expect(shown).not.toMatch(/interact|craft|bandage_now|ask_l2|onOpenClose|ISWorld|path|uiToken|RipClothing/);
  });
});

describe("running interact and craft steps", () => {
  test("interact presses the listed entry (target, path, fn), waits for the queued action, and the window token is closed when the step ends", async () => {
    const { bridge, exec } = rig();
    const state = world(bridge);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: WINDOW_TARGET, path: [1, 3], fn: CURTAIN, label: "关闭窗帘" } }] }));
    await until(() => settled(exec), 3_000, "the step");
    expect(bridge.called("interactInvoke")[0]!.args).toEqual({ target: WINDOW_TARGET, path: [1, 3], expectFn: CURTAIN });
    expect(state.curtainOpen()).toBe(false); // the step waited for the queued action to run out
    expect(bridge.closedTokens).toEqual(["ui-1"]);
    expect(exec.planView?.nodes[0]!.state).toBe("done");
  });

  test("a panel entry keeps its window up while the step runs and for a readable moment, then only that window goes", async () => {
    const { bridge, exec } = rig();
    world(bridge);
    // somebody else's panel and the HUD: never touched
    bridge.openWindows.push({ className: "ISRadioWindow", title: "电视", token: null });
    const hud = bridge.openWindows.map((window) => window.className);
    const startedAt = Date.now();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [2], fn: INSPECT, label: "检查衣服" } }] }));
    await until(() => bridge.openWindows.some((window) => window.className === "ISGarmentUI"), 1_000, "the panel");
    await sleep(PANEL_DWELL_MS / 4);
    expect(bridge.openWindows.some((window) => window.className === "ISGarmentUI")).toBe(true); // still up, readable
    expect(bridge.closedTokens).toEqual([]);
    await until(() => settled(exec), 4_000, "the step");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(PANEL_DWELL_MS - 100);
    expect(bridge.closedTokens).toEqual(["ui-1"]);
    expect(bridge.openWindows.map((window) => window.className)).toEqual(hud); // HUD + the other panel, exactly as before
  });

  test("a step that is cut by an event closes only its own window, not the HUD and not another step's", async () => {
    const { bridge, exec, wakes } = rig();
    world(bridge);
    bridge.interactQueues.set(INSPECT, { type: "ISInspectAction", ms: 600 });
    bridge.openWindows.push({ className: "ISRadioWindow", title: "电视", token: null });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [2], fn: INSPECT, label: "检查衣服" }, on: { zombie_1: "ask_l2:stand_still" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => bridge.openWindows.some((window) => window.className === "ISGarmentUI"), 1_000, "the panel");
    bridge.setZombies([{ id: 5, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    await until(() => bridge.closedTokens.length > 0, 1_000, "the close");
    expect(bridge.closedTokens).toEqual(["ui-1"]);
    expect(bridge.openWindows.map((window) => window.className)).toEqual(["ISInventoryPage", "ISEquippedItem", "ISHotbar", "ISRadioWindow"]);
  });

  test("a new plan closes the window the old plan's step opened; a stop closes whatever is left", async () => {
    const { bridge, exec } = rig();
    world(bridge);
    bridge.interactQueues.set(INSPECT, { type: "ISInspectAction", ms: 600 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [2], fn: INSPECT } }] }));
    await until(() => bridge.openWindows.some((window) => window.className === "ISGarmentUI"), 1_000, "the panel");
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => bridge.closedTokens.length > 0, 1_000, "the close");
    expect(bridge.closedTokens).toEqual(["ui-1"]);
    expect(bridge.openWindows.some((window) => window.className === "ISGarmentUI")).toBe(false);

    // a plan that is stopped while a second panel is up
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [2], fn: INSPECT } }] }));
    await until(() => bridge.openWindows.some((window) => window.className === "ISGarmentUI"), 1_000, "the second panel");
    await exec.stop("test");
    expect(bridge.closedTokens).toEqual(["ui-1", "ui-2"]);
    expect(bridge.openWindows.map((window) => window.className)).toEqual(["ISInventoryPage", "ISEquippedItem", "ISHotbar"]);
  });

  test("a menu that moved on is searched again by what the entry does and pressed at its new path", async () => {
    const { bridge, exec } = rig();
    world(bridge);
    // the plan was written when the curtain entry was the 3rd of the window group; now the group has one more entry in front
    bridge.interactMenus.set("world:102,100", [group([1], "窗户", [opt([1, 1], "打开窗户", "ISWorldObjectContextMenu.onOpenCloseWindow"), opt([1, 2], "打破玻璃", "ISWorldObjectContextMenu.onSmashWindow", { class: "destructive" }), opt([1, 3], "关闭窗帘", CURTAIN)])]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: WINDOW_TARGET, path: [5, 1], fn: CURTAIN, label: "关闭窗帘" } }] }));
    await until(() => settled(exec), 3_000, "the step");
    expect(bridge.called("interactOptions")).toHaveLength(1);
    expect(bridge.called("interactInvoke").map((call) => (call.args as { path: number[] }).path)).toEqual([[5, 1], [1, 3]]);
    expect(exec.planView?.nodes[0]!.state).toBe("done");
  });

  test("an entry that is greyed out blocks the step with the game's reason; the thinking layer reads it", async () => {
    const { bridge, exec, wakes } = rig();
    world(bridge);
    bridge.interactMenus.set("world:102,100", [opt([1], "拆解", "ISDisassembleMenu.disassemble", { available: false, reason: "工具要求: 丙烷喷灯" })]);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "interact", target: WINDOW_TARGET, path: [1], fn: "ISDisassembleMenu.disassemble", label: "拆掉" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("丙烷喷灯");
  });

  test("an entry that needs the mouse or the keyboard is refused by the bridge and says so in plain words", async () => {
    const { bridge, exec, wakes } = rig();
    world(bridge);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "interact", target: { kind: "item", itemId: 41 }, path: [3], fn: "ISInventoryPaneContextMenu.onPlaceItemOnGround", label: "放地上" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.note).toContain("鼠标键盘");
    expect(bridge.closedTokens).toEqual([]);
  });

  test("craft starts the recipe by name with its key item, waits the work out, and an unmakeable recipe blocks", async () => {
    const { bridge, exec, wakes } = rig();
    let torn = 0;
    bridge.craftRecipeList = [
      { name: "RipClothing", displayName: "撕开衣服", category: "Miscellaneous", timeTicks: 40, canPerform: true, inputsSummary: "Trousers x1", outputsSummary: "Ripped Sheets x2" },
      { name: "MakeNewspaperHat", displayName: "报纸帽", category: "Clothing", timeTicks: 40, canPerform: false, inputsSummary: "Newspaper", outputsSummary: "Newspaper Hat" },
    ];
    bridge.craftEffects.set("RipClothing", () => {
      torn += 1;
      bridge.inventoryItems.push(item(900 + torn, "RippedSheets", "Ripped Sheets", "Household", 0.1));
    });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "craft", recipe: "RipClothing", keyItemId: 41, label: "撕开衣服" } }] }));
    await until(() => settled(exec), 3_000, "the craft");
    expect(bridge.called("craftStart")[0]!.args).toEqual({ recipe: "RipClothing", keyItemId: 41 });
    expect(torn).toBe(1);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "craft", recipe: "MakeNewspaperHat", label: "报纸帽" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the block");
    expect(wakes.find((wake) => wake.event === "blocked")!.note).toContain("材料或工具不够");
  });
});

describe("bandage_now: dress the wound in the thinking gap", () => {
  const bleeding = [{ part: "Neck", bleeding: true }];
  const dressing = () => item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });
  const hunter = (id: number, distance: number) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true });

  test("nothing standing within reach and a dressing in the pack: the wound is dressed at once, without waiting for the model", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "bandage_now" });
    await until(() => bridge.called("bandage").length > 0, 1_500, "the bandage");
    expect(bridge.called("walkTo")).toHaveLength(0);
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 1_500, "the wound dressed");
    expect(exec.planView?.whileThinkingLabel === null || exec.planView?.whileThinkingLabel === "先原地止血").toBe(true);
  });

  test("a standing zombie inside two and a half tiles: no dressing, a short sprint away first", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:bandage_now", bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, BANDAGE_SAFE_RADIUS - 1.2)]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]!.whileThinking).toBe("bandage_now");
    await until(() => bridge.cerebellum.adopted.some((order) => order.stance === "peel_retreat"), 1_500, "the sprint");
    expect(bridge.cerebellum.adopted.find((order) => order.stance === "peel_retreat")!.params).toMatchObject({ distance: 25 });
    expect(bridge.called("bandage")).toHaveLength(0);
  });

  test("a zombie on the ground does not count as standing within reach", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:bandage_now", bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([{ ...hunter(9, 1.0), knockedDown: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("bandage").length > 0, 1_500, "the bandage");
    expect(bridge.called("walkTo")).toHaveLength(0);
  });

  test("a zombie in reach defers the dressing and the body keeps backing off for as long as it hunts (soak-v2 gen 20: one second of sprint, then twelve seconds standing bitten)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.peelLeavesZombies = false;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:bandage_now", bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([{ id: 9, distance: 1.3, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]!.whileThinking).toBe("bandage_now");
    await until(() => bridge.cerebellum.adopted.filter((order) => order.stance === "peel_retreat").length >= 3, 3_000, "the body backing off again and again");
    expect(bridge.called("bandage")).toHaveLength(0);
  });

  test("a dressing under way is dropped when a standing zombie closes inside bite reach: the action is stopped and the body backs off", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.actionMs = 800;
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("bandage").length > 0, 1_500, "the bandage");
    bridge.setZombies([{ id: 9, distance: BANDAGE_ABORT_RADIUS - 0.5, targetsPlayer: true, meleeReachable: true }]);
    await until(() => bridge.called("stop").length > 0, 1_500, "the dressing dropped");
    await until(() => bridge.cerebellum.adopted.some((order) => order.stance === "peel_retreat"), 1_500, "the sprint");
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(true);
  });

  test("a hunter in sight beyond the safe dressing distance while the wound is dressed: the dressing is done first, then the body backs off for as long as it still hunts", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.peelLeavesZombies = false;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([{ id: 9, distance: BANDAGE_SAFE_RADIUS + 1, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 1_500, "the wound dressed");
    await until(() => bridge.cerebellum.adopted.filter((order) => order.stance === "peel_retreat").length >= 2, 3_000, "the body backing off after the dressing");
  });

  test("no dressing at all: nothing is torn up while the model is already on its way, the body just holds", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { bleeding: "ask_l2:bandage_now" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    await until(() => wakes.length > 0, 1_500, "the wake");
    await sleep(150);
    expect(bridge.called("bandage")).toHaveLength(0);
    expect(bridge.called("ripClothing")).toHaveLength(0); // nothing to dress with and nothing to tear: the script does not even start a dressing
    expect(bridge.called("walkTo")).toHaveLength(0);
  });
});

describe("the two look-up tools", () => {
  function toolRig() {
    const rig = makeRig({ playerOverrides: { multiplayer: false } });
    const tools = createGameTools({ engine: rig.engine, bridge: rig.bridge, policy: rig.policy, outbox: new ChatOutbox(rig.bridge, () => rig.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 1, jitterMs: 0, maxMs: 5 } }), alerts: new AlertLog(), viewSeq: () => 0 });
    const run = async (name: string, params: Record<string, unknown> = {}) => {
      if (!rig.engine.isOnline) await rig.engine.tick();
      const tool = tools.find((candidate) => candidate.name === name)!;
      const result = await tool.execute("call-1", params as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    return { ...rig, run, tools };
  }

  test("discover_interactions lists what a plan can use: flat, denoised, with path / label / fn / available / reason", async () => {
    const { bridge, run } = toolRig();
    bridge.interactMenus.set("world:102,100", [
      group([1], "窗户", [opt([1, 1], "打开窗户", "ISWorldObjectContextMenu.onOpenCloseWindow"), opt([1, 2], "打破玻璃", "ISWorldObjectContextMenu.onSmashWindow", { class: "destructive" }), opt([1, 3], "关闭窗帘", CURTAIN)]),
      opt([2], "拆解", "ISDisassembleMenu.disassemble", { available: false, reason: "工具要求: 丙烷喷灯", class: "destructive" }),
      opt([3], "坐在地上", "ISWorldObjectContextMenu.onSitOnGround"),
      opt([4], "移动至", "ISWorldObjectContextMenu.onWalkTo"),
      opt([5], "放置物品", "ISInventoryPaneContextMenu.onPlaceItemOnGround", { class: "needs_cursor" }),
      group([6], "更多", [opt([6, 4], "重命名", "ISInventoryPaneContextMenu.onRenameBag", { class: "needs_input" })]),
    ]);
    const reply = await run("discover_interactions", { x: "102", y: 100 });
    expect(reply.ok).toBe(true);
    expect(reply.options.map((option: { label: string }) => option.label)).toEqual(["窗户 > 打开窗户", "窗户 > 打破玻璃", "窗户 > 关闭窗帘", "拆解"]);
    expect(reply.options[2]).toEqual({ path: [1, 3], label: "窗户 > 关闭窗帘", fn: CURTAIN, available: true });
    expect(reply.options[1]).toMatchObject({ kind: "destructive" });
    expect(reply.options[3]).toEqual({ path: [2], label: "拆解", fn: "ISDisassembleMenu.disassemble", available: false, reason: "工具要求: 丙烷喷灯", kind: "destructive" });
    expect(reply.skippedNeedingMouseOrKeyboard).toBe(1); // the rename box; the cursor shortcut is plain noise
    expect(bridge.called("interactOptions")[0]!.args).toMatchObject({ target: { kind: "world", x: 102, y: 100 } });
  });

  test("discover_interactions takes an item, asks for a target when none is named, and hands a bridge refusal back as data", async () => {
    const { bridge, run } = toolRig();
    bridge.interactMenus.set("item:41", [opt([1], "穿上", "ISInventoryPaneContextMenu.onWearItems"), opt([2], "检查", INSPECT, { class: "panel" })]);
    const reply = await run("discover_interactions", { itemId: 41 });
    expect(reply.options.map((option: { fn: string }) => option.fn)).toEqual(["ISInventoryPaneContextMenu.onWearItems", INSPECT]);
    expect(reply.options[1].kind).toBe("panel");
    expect(await run("discover_interactions", {})).toMatchObject({ ok: false, error: "target_required" });
    expect(await run("discover_interactions", { itemId: 99 })).toMatchObject({ ok: false, error: "target_not_found" });
  });

  test("a long menu is cut to a short list with the unavailable ones last and few", () => {
    const many = Array.from({ length: 20 }, (_, index) => opt([index + 1], `选项${index}`, `ISX.on${index}`));
    const unavailable = Array.from({ length: 6 }, (_, index) => opt([30 + index], `灰${index}`, `ISY.on${index}`, { available: false, reason: "不行" }));
    const view = listOptions([...unavailable, ...many]);
    expect(view.options).toHaveLength(14);
    expect(view.truncated).toBe(true);
    expect(view.options.every((entry) => entry.available)).toBe(true);
    const few = listOptions([...unavailable, ...many.slice(0, 3)]);
    expect(few.options.map((entry) => entry.available)).toEqual([true, true, true, false, false, false, false]);
  });

  test("list_craft_recipes answers what can be made now, with name / displayName / needs / makes for the model to write a craft step", async () => {
    const { bridge, run } = toolRig();
    bridge.craftRecipeList = [
      { name: "RipClothing", displayName: "撕开衣服", category: "Miscellaneous", timeTicks: 40, canPerform: true, inputsSummary: "Trousers/Shorts/... x1", outputsSummary: "Ripped Sheets x2" },
      { name: "MakeNewspaperHat", displayName: "报纸帽", category: "Clothing", timeTicks: 40, canPerform: false, inputsSummary: "Newspaper", outputsSummary: "Newspaper Hat" },
    ];
    const now = await run("list_craft_recipes", {});
    expect(now).toMatchObject({ ok: true, scope: "canPerform", count: 1, canPerformNow: 1 });
    expect(now.recipes[0]).toEqual({ name: "RipClothing", displayName: "撕开衣服", category: "Miscellaneous", timeTicks: 40, canPerform: true, needs: "Trousers/Shorts/... x1", makes: "Ripped Sheets x2" });
    const all = await run("list_craft_recipes", { scope: "available", limit: "5" });
    expect(all.count).toBe(2);
    expect(bridge.called("craftRecipes").map((call) => call.args)).toEqual([{ scope: "canPerform", limit: 20 }, { scope: "available", limit: 5 }]);
  });

  test("a plan written with the new step shapes goes through submit_plan's schema and runs against the game", async () => {
    const { bridge, run, engine } = toolRig();
    world(bridge);
    // the schema the model sees carries the new fields
    const schema = JSON.stringify(SUBMIT_PLAN_PARAMETERS);
    for (const field of ["interact", "craft", "path", "fn", "recipe", "keyItemId", "target"]) expect(schema).toContain(`"${field}`);
    const reply = await run("submit_plan", {
      title: "关好窗帘",
      nodes: [{ id: "n1", label: "关闭窗帘", action: { type: "interact", target: { x: 102, y: 100 }, path: [1, 3], fn: CURTAIN, label: "关闭窗帘" } }],
    });
    expect(reply.ok).toBe(true);
    expect(JSON.stringify(reply.plan)).not.toMatch(/interact|onOpenClose|ISWorld/);
    await until(() => bridge.called("interactInvoke").length > 0, 2_000, "the step");
    void engine;
  });

  test("the prompt teaches discovery, the rag stock-up and the bandage branch, with no clock or counters in it", () => {
    for (const must of ["discover_interactions", "list_craft_recipes", "interact", "craft", "2 条碎布条", "bandage_now", "水槽", "destructive"]) expect(SYSTEM_PROMPT).toContain(must);
    expect(SYSTEM_PROMPT).not.toMatch(/\d{3,}/);
  });
});
