import { describe, expect, test } from "bun:test";
import { compilePlan, DAG_ACTION_TYPES, DAG_EVENTS, keyFloor, planView, type CompiledPlan } from "../src/plan-dag";

const compile = (raw: unknown, context?: Parameters<typeof compilePlan>[1]) => compilePlan(raw, context);
const ok = (raw: unknown, context?: Parameters<typeof compilePlan>[1]): CompiledPlan => {
  const result = compile(raw, context);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

const step = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ action, ...extra });

describe("plan graph: what a model wrote becoming a walkable plan", () => {
  test("a legal multi-step plan with branches compiles and every event gets a destination", () => {
    const plan = ok({
      title: "拿武器再出门",
      reason: "空手不敢出去",
      default_while_thinking: "kite_away",
      nodes: [
        step({ type: "loot_nearby" }, { id: "n1", label: "翻柜子找撬棍", on: { blocked: "ask_l2:shove_or_fight" } }),
        step({ type: "bandage" }, { id: "n2", label: "包好伤口" }),
        step({ type: "move_to", x: 112, y: 98, run: true }, { id: "n3", label: "走到门口", on: { zombie_1: "ask_l2:shove_or_fight", low_endurance: "ask_l2:hold_and_finish" } }),
      ],
    });
    expect(plan.nodes.map((node) => node.id)).toEqual(["n1", "n2", "n3"]);
    expect(plan.defaultWhileThinking).toBe("kite_away");
    // explicit branches survive, implicit ones are filled in
    expect(plan.nodes[0]!.on).toEqual({ blocked: "ask_l2:shove_or_fight" });
    expect(plan.nodes[0]!.branches.ok).toBe("n2");
    // an unwritten bleeding exit is first aid whatever the default is
    expect(plan.nodes[0]!.branches.bleeding).toBe("ask_l2:bandage_now");
    expect(plan.nodes[0]!.branches.zombie_1).toBe("ask_l2:kite_away");
    expect(plan.nodes[2]!.branches.ok).toBe("ask_l2:stand_still");
    expect(plan.nodes[2]!.branches.low_endurance).toBe("ask_l2:hold_and_finish");
    expect(plan.nodes[2]!.branches.blocked).toBe("ask_l2:kite_away");
    expect(Object.keys(plan.nodes[1]!.branches).sort()).toEqual([...DAG_EVENTS].sort());
  });

  test("missing ids, string numbers, a bare while-thinking action and an over-long label are normalised, not refused", () => {
    const plan = ok({
      nodes: [
        step({ type: "move_to", x: "110.5", y: "100" }, { label: "走到隔壁那栋房子的后门旁边停下来听一听里面有没有动静" }),
        step({ type: "wait", seconds: "2" }, { on: { zombie_1: "kite_away" } }),
      ],
    });
    expect(plan.nodes.map((node) => node.id)).toEqual(["n1", "n2"]);
    expect(plan.nodes[0]!.action).toEqual({ type: "move_to", x: 110.5, y: 100 });
    expect(plan.nodes[1]!.action).toEqual({ type: "wait", seconds: 2 });
    expect(plan.nodes[1]!.branches.zombie_1).toBe("ask_l2:kite_away");
    expect(plan.nodes[0]!.label.length).toBeLessThanOrEqual(24);
    expect(plan.notes.join(" ")).toContain("n1");
  });

  test("ask_l2 without an action falls back to the plan's default, and an unknown one is refused", () => {
    const plan = ok({ default_while_thinking: "hold_and_finish", nodes: [step({ type: "wait" }, { on: { spotted: "ask_l2" } })] });
    expect(plan.nodes[0]!.branches.spotted).toBe("ask_l2:hold_and_finish");
    const bad = compile({ nodes: [step({ type: "wait" }, { on: { spotted: "ask_l2:teleport" } })] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]).toContain("不认识");
  });

  test("the words a model reaches for are mapped onto the seven while-thinking actions", () => {
    const plan = ok({ nodes: [step({ type: "wait" }, { on: { zombie_2plus: "ask_l2:flee", spotted: "fight", blocked: "close_door" } })] });
    expect(plan.nodes[0]!.branches.zombie_2plus).toBe("ask_l2:kite_sprint");
    expect(plan.nodes[0]!.branches.spotted).toBe("ask_l2:shove_or_fight");
    expect(plan.nodes[0]!.branches.blocked).toBe("ask_l2:close_nearest_door");
  });

  test("a bare action type on the step itself is accepted", () => {
    const plan = ok({ nodes: [{ type: "door", key: "door:front", op: "close" }] });
    expect(plan.nodes[0]!.action).toEqual({ type: "door", key: "door:front", op: "close", preferSide: undefined });
    expect(plan.nodes[0]!.label).toBe("关门");
  });
});

describe("plan graph: what is actually broken is refused with a reason", () => {
  const refused = (raw: unknown, context?: Parameters<typeof compilePlan>[1]) => {
    const result = compile(raw, context);
    expect(result.ok).toBe(false);
    return result.ok ? { issues: [] as string[], hint: "" } : { issues: result.issues, hint: result.hint, error: result.error };
  };

  test("an empty plan and a plan over six steps", () => {
    expect(refused({ nodes: [] }).issues[0]).toContain("至少写一步");
    const seven = Array.from({ length: 7 }, () => step({ type: "wait" }));
    expect(refused({ nodes: seven }).error).toContain("最多 6 步");
  });

  test("an edge pointing back is refused: the graph may never loop", () => {
    const result = refused({
      nodes: [step({ type: "wait" }, { id: "n1", on: { blocked: "n2" } }), step({ type: "sleep" }, { id: "n2", on: { ok: "n1" } })],
    });
    expect(result.issues[0]).toContain("只能往后跳");
    const self = refused({ nodes: [step({ type: "wait" }, { id: "n1", on: { ok: "n1" } })] });
    expect(self.issues[0]).toContain("只能往后跳");
  });

  test("an edge pointing at a step that does not exist", () => {
    expect(refused({ nodes: [step({ type: "wait" }, { on: { ok: "n9" } })] }).issues[0]).toContain("不存在");
  });

  test("an unknown action, an unknown event and a missing required field", () => {
    expect(refused({ nodes: [step({ type: "fly" })] }).issues[0]).toContain("不认识");
    expect(refused({ nodes: [step({ type: "wait" }, { on: { hungry: "n1" } })] }).issues[0]).toContain("不是能识别的事件");
    expect(refused({ nodes: [step({ type: "move_to", y: 3 })] }).issues[0]).toContain("需要 x 和 y");
    expect(refused({ nodes: [step({ type: "door", key: "door:front" })] }).issues[0]).toContain("door.op");
    expect(refused({ nodes: [step({ type: "climb_window", op: "open" })] }).issues[0]).toContain("climb_window 需要 key");
  });

  test("a missing nodes array is not a plan", () => {
    expect(refused({ title: "x" }).issues[0]).toContain("nodes");
    expect(refused(null).issues[0]).toContain("对象");
  });

  test("keys shaped like engine keys are checked against the live situation", () => {
    const knownKeys = { doors: ["door:front"], windows: ["window:kitchen"], containers: ["obj:fridge"], items: [11, 12] };
    expect(compile({ nodes: [step({ type: "door", key: "door:front", op: "lock" })] }, { knownKeys }).ok).toBe(true);
    const wrongDoor = refused({ nodes: [step({ type: "door", key: "door:back", op: "lock" })] }, { knownKeys });
    expect(wrongDoor.issues[0]).toContain("door:back");
    expect(wrongDoor.issues[0]).toContain("door:front");
    // a door is not a window
    expect(refused({ nodes: [step({ type: "climb_window", key: "door:front" })] }, { knownKeys }).issues[0]).toContain("门不是窗");
    expect(compile({ nodes: [step({ type: "climb_window", key: "window:kitchen" })] }, { knownKeys }).ok).toBe(true);
    expect(refused({ nodes: [step({ type: "loot_nearby", containerKey: "obj:cupboard" })] }, { knownKeys }).issues[0]).toContain("obj:cupboard");
    expect(refused({ nodes: [step({ type: "loot_nearby", take: [99] })] }, { knownKeys }).issues[0]).toContain("99");
    // a key that does not look like an engine key is left alone (it may be outside the scanned radius)
    expect(compile({ nodes: [step({ type: "door", key: "front door", op: "close" })] }, { knownKeys }).ok).toBe(true);
  });
});

describe("plan graph: the snapshot the screen draws", () => {
  test("steps, states, the branches of the current step and the thinking state, in the viewer's words", () => {
    const plan = ok({
      title: "回屋关门",
      reason: "外面有拍门声",
      nodes: [
        step({ type: "move_to", x: 100, y: 100 }, { id: "n1", label: "走回家" }),
        step({ type: "door", key: "door:front", op: "lock" }, { id: "n2", label: "锁门", on: { zombie_1: "ask_l2:kite_away", blocked: "ask_l2:climb_escape_window" } }),
      ],
    });
    const view = planView(plan, { currentNodeId: "n2", states: { n1: "done", n2: "current" }, hitEvent: "zombie_1", thinking: true, whileThinking: "kite_away", triggerNote: "第 2 步「锁门」遇到“一只僵尸贴脸”" });
    expect(view.title).toBe("回屋关门");
    expect(view.nodes).toEqual([{ id: "n1", label: "走回家", state: "done" }, { id: "n2", label: "锁门", state: "current" }]);
    expect(view.activeBranches.length).toBe(2);
    const hitBranch = view.activeBranches.find((branch) => branch.conditionLabel === "一只僵尸贴脸")!;
    expect(hitBranch).toEqual({ conditionLabel: "一只僵尸贴脸", targetLabel: "先背向拉开再决定", isAskL2: true, hit: true });
    expect(view.activeBranches.find((branch) => branch.conditionLabel === "被挡住")).toMatchObject({ isAskL2: true, hit: false });
    expect(view.thinking).toBe(true);
    expect(view.whileThinkingLabel).toBe("背向拉开");
    const shown = [view.title, view.reason, ...view.nodes.map((node) => node.label), ...view.activeBranches.flatMap((branch) => [branch.conditionLabel, branch.targetLabel]), view.whileThinkingLabel ?? "", view.triggerNote ?? ""].join(" ");
    for (const word of ["L1", "L2", "DAG", "ask_l2", "node"]) expect(shown).not.toContain(word);
  });
});

describe("route A: the life-side buttons are gone, the game's own menu entries are written as #numbers", () => {
  const refs = new Map([
    ["#1", { target: { kind: "item" as const, itemId: 88 }, path: [1], fn: "ISInventoryPaneContextMenu.onEat", label: "开罐", class: "direct" }],
    ["#2", { target: { kind: "world" as const, x: 2156, y: 6089 }, path: [1, 1], fn: "ISWorldObjectContextMenu.onDrink", label: "饮用", class: "direct" }],
    ["#3", { target: { kind: "world" as const, x: 2160, y: 6090 }, path: [1, 2], fn: "ISWorldObjectContextMenu.onStoveSetting", label: "设置", class: "panel", needs: "oven" as const }],
    ["#4", { target: { kind: "world" as const, x: 2160, y: 6092 }, path: [1], fn: "ISWorldObjectContextMenu.onToggleMicrowave", label: "开启", class: "direct" }],
    ["#5", { target: { kind: "world" as const, x: 2150, y: 6086 }, path: [4], fn: "ISWorldObjectContextMenu.onSleep", label: "睡觉", class: "needs_input", needs: "confirm" as const }],
    ["#6", { target: { kind: "item" as const, itemId: 7 }, path: [4], fn: "ISInventoryPaneContextMenu.onPlaceItemOnGround", label: "放置物品", class: "needs_cursor", needs: "placeAt" as const }],
  ]);

  test("every retired life-side action type is refused with the way to say it, and the action list has shrunk to the physical primitives", () => {
    for (const gone of ["wear_clothing", "rip_clothing", "equip_weapon", "watch_tv", "maintain_needs"]) {
      const result = compile({ nodes: [step({ type: gone })] }, { interactions: refs });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues[0]).toContain("已经撤掉");
        expect(result.issues[0]).toContain("interact");
      }
    }
    expect(DAG_ACTION_TYPES).toEqual(["enter_building", "go_room", "go_home", "approach", "head", "move_to", "combat", "door", "climb_window", "loot_nearby", "store_loot", "bandage", "sleep", "wait", "interact", "craft"]);
  });

  test("interact{ref} compiles to the real target / path / fn / label the number stood for, with the game's own word as the step label", () => {
    const plan = ok({ nodes: [step({ type: "interact", ref: "#1" }), step({ type: "interact", ref: 2 }, { label: "喝口水" })] }, { interactions: refs });
    expect(plan.nodes[0]!.action).toEqual({ type: "interact", ref: "#1", target: { kind: "item", itemId: 88 }, path: [1], fn: "ISInventoryPaneContextMenu.onEat", label: "开罐" });
    expect(plan.nodes[0]!.label).toBe("开罐");
    expect(plan.nodes[1]!.action).toMatchObject({ ref: "#2", target: { kind: "world", x: 2156, y: 6089 }, path: [1, 1], label: "饮用" }); // the step's own label is the author's, the entry keeps the game's word
    expect(plan.nodes[1]!.label).toBe("喝口水");
  });

  test("a number that is not in the picture is refused with the numbers that are; no picture at all says so", () => {
    const refusedRef = compile({ nodes: [step({ type: "interact", ref: "#99" })] }, { interactions: refs });
    expect(refusedRef.ok).toBe(false);
    if (!refusedRef.ok) {
      expect(refusedRef.issues[0]).toContain("#99");
      expect(refusedRef.issues[0]).toContain("#1");
    }
    const none = compile({ nodes: [step({ type: "interact", ref: "#1" })] });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.issues[0]).toContain("discover_interactions");
    expect(compile({ nodes: [step({ type: "interact", ref: "abc" })] }, { interactions: refs }).ok).toBe(false);
  });

  test("the explicit target / path / fn spelling still works (a box's item, a far square)", () => {
    const plan = ok({ nodes: [step({ type: "interact", target: { itemId: 5 }, path: "2.1", fn: "ISInventoryPaneContextMenu.onEat", label: "吃掉" })] });
    expect(plan.nodes[0]!.action).toMatchObject({ type: "interact", target: { kind: "item", itemId: 5 }, path: [2, 1], fn: "ISInventoryPaneContextMenu.onEat", label: "吃掉" });
    expect(plan.nodes[0]!.action).not.toHaveProperty("ref");
  });

  test("feeds: placeAt is required by a placement entry, oven values are checked, the bed's dialog is answered by itself, the microwave is never used", () => {
    expect(compile({ nodes: [step({ type: "interact", ref: "#6" })] }, { interactions: refs }).ok).toBe(false);
    const placed = ok({ nodes: [step({ type: "interact", ref: "#6", placeAt: { x: "2153", y: 6091.4 } })] }, { interactions: refs });
    expect(placed.nodes[0]!.action).toMatchObject({ placeAt: { x: 2153, y: 6091 } });
    const oven = ok({ nodes: [step({ type: "interact", ref: "#3", oven: { want: "on", temp: 200, timer: "30" } })] }, { interactions: refs });
    expect(oven.nodes[0]!.action).toMatchObject({ oven: { want: "on", temp: 200, timer: 30 } });
    expect(compile({ nodes: [step({ type: "interact", ref: "#3", oven: { temp: 900 } })] }, { interactions: refs }).ok).toBe(false);
    expect(compile({ nodes: [step({ type: "interact", ref: "#3", oven: { want: "maybe" } })] }, { interactions: refs }).ok).toBe(false);
    const sleep = ok({ nodes: [step({ type: "interact", ref: "#5" })] }, { interactions: refs });
    expect(sleep.nodes[0]!.action).toMatchObject({ confirm: true });
    const microwave = compile({ nodes: [step({ type: "interact", ref: "#4" })] }, { interactions: refs });
    expect(microwave.ok).toBe(false);
    if (!microwave.ok) expect(microwave.issues[0]).toContain("微波炉");
    expect(compile({ nodes: [step({ type: "interact", target: { x: 1, y: 2 }, path: [1], fn: "ISWorldObjectContextMenu.onToggleMicrowave" })] }).ok).toBe(false);
  });

  test("bleeding with nothing written is ask_l2:bandage_now under every default (soak-060: a character with a rag in the pocket bled out waiting for the model)", () => {
    for (const fallback of ["kite_away", "kite_sprint", "shove_or_fight", "stand_still", "hold_and_finish", undefined]) {
      const plan = ok({ default_while_thinking: fallback, nodes: [step({ type: "move_to", x: 1, y: 2 })] });
      expect(plan.nodes[0]!.branches.bleeding).toBe("ask_l2:bandage_now");
    }
    // spelled out, the author's word stands
    const own = ok({ nodes: [step({ type: "move_to", x: 1, y: 2 }, { on: { bleeding: "ask_l2:kite_sprint" } })] });
    expect(own.nodes[0]!.branches.bleeding).toBe("ask_l2:kite_sprint");
  });
});
describe("keys of the other floor: not in the picture, not made up either (soak 2026-11-30: a character that went up the stairs was refused for naming the wardrobe up there)", () => {
  const knownKeys = { doors: ["door:front,0"], windows: [], containers: ["obj:2149,6105,0:1:0"], items: [], floor: 0 };
  test("a box or a door that names another floor is accepted; one on this floor that is not in the picture is still refused", () => {
    expect(keyFloor("obj:2155,6086,1:2:0")).toBe(1);
    expect(keyFloor("door:2152,6094,-1:3")).toBe(-1);
    expect(keyFloor("floor:2160,6094,0")).toBe(0);
    expect(keyFloor("front door")).toBeNull();
    expect(compile({ nodes: [step({ type: "loot_nearby", containerKey: "obj:2155,6086,1:2:0" })] }, { knownKeys }).ok).toBe(true);
    expect(compile({ nodes: [step({ type: "door", key: "door:2152,6094,1:3", op: "open" })] }, { knownKeys }).ok).toBe(true);
    expect(compile({ nodes: [step({ type: "loot_nearby", containerKey: "obj:2155,6086,0:2:0" })] }, { knownKeys }).ok).toBe(false);
    // without a known floor nothing changes
    expect(compile({ nodes: [step({ type: "loot_nearby", containerKey: "obj:2155,6086,1:2:0" })] }, { knownKeys: { ...knownKeys, floor: undefined } }).ok).toBe(false);
  });
});