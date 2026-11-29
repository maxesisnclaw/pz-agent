import { describe, expect, test } from "bun:test";
import { compilePlan, DAG_EVENTS, planView, type CompiledPlan } from "../src/plan-dag";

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
        step({ type: "equip_weapon" }, { id: "n1", label: "拿撬棍", on: { blocked: "ask_l2:shove_or_fight" } }),
        step({ type: "wear_clothing" }, { id: "n2", label: "穿上衣" }),
        step({ type: "move_to", x: 112, y: 98, run: true }, { id: "n3", label: "走到门口", on: { zombie_1: "ask_l2:shove_or_fight", low_endurance: "ask_l2:hold_and_finish" } }),
      ],
    });
    expect(plan.nodes.map((node) => node.id)).toEqual(["n1", "n2", "n3"]);
    expect(plan.defaultWhileThinking).toBe("kite_away");
    // explicit branches survive, implicit ones are filled in
    expect(plan.nodes[0]!.on).toEqual({ blocked: "ask_l2:shove_or_fight" });
    expect(plan.nodes[0]!.branches.ok).toBe("n2");
    expect(plan.nodes[0]!.branches.bleeding).toBe("ask_l2:kite_away");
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
      nodes: [step({ type: "wait" }, { id: "n1", on: { blocked: "n2" } }), step({ type: "wait" }, { id: "n2", on: { ok: "n1" } })],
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
    expect(refused({ nodes: [step({ type: "equip_weapon", itemId: 99 })] }, { knownKeys }).issues[0]).toContain("99");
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
    expect(hitBranch).toEqual({ conditionLabel: "一只僵尸贴脸", targetLabel: "我再看一眼（背向拉开）", isAskL2: true, hit: true });
    expect(view.activeBranches.find((branch) => branch.conditionLabel === "被挡住")).toMatchObject({ isAskL2: true, hit: false });
    expect(view.thinking).toBe(true);
    expect(view.whileThinkingLabel).toBe("背向拉开");
    const shown = [view.title, view.reason, ...view.nodes.map((node) => node.label), ...view.activeBranches.flatMap((branch) => [branch.conditionLabel, branch.targetLabel]), view.whileThinkingLabel ?? "", view.triggerNote ?? ""].join(" ");
    for (const word of ["L1", "L2", "DAG", "ask_l2", "node"]) expect(shown).not.toContain(word);
  });
});
