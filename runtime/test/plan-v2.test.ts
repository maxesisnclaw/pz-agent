import { describe, expect, test } from "bun:test";
import { SUBMIT_PLAN_DESCRIPTION, SUBMIT_PLAN_PARAMETERS } from "../src/l2-tools";
import { actionLabel, BODY_ACTION_TYPES, compilePlan, DAG_ACTION_TYPES, hasDevWords, isBodyAction, normalizeDirection, planView } from "../src/plan-dag";
import { SYSTEM_PROMPT } from "../src/prompt";

const first = (raw: Record<string, unknown>, context?: Parameters<typeof compilePlan>[1]) => {
  const result = compilePlan({ nodes: [{ action: raw }] }, context);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan.nodes[0]!;
};
const refused = (raw: Record<string, unknown>, context?: Parameters<typeof compilePlan>[1]) => {
  const result = compilePlan({ nodes: [{ action: raw }] }, context);
  if (result.ok) throw new Error("expected a refusal");
  return result.issues.join(" / ");
};

describe("plan actions of V2: semantic navigation and combat stances", () => {
  test("enter_building / go_room / go_home / approach / head compile with their fields, numbers written as strings included", () => {
    expect(first({ type: "enter_building", buildingDefId: "4151", allowWindow: "true" }).action).toEqual({ type: "enter_building", buildingDefId: "4151", allowWindow: true });
    expect(first({ type: "enter_building", buildingDefId: 4151 }).action).toEqual({ type: "enter_building", buildingDefId: "4151" });
    expect(first({ type: "go_room", room: "kitchen", buildingDefId: "4151" }).action).toEqual({ type: "go_room", room: "kitchen", buildingDefId: "4151" });
    expect(first({ type: "go_room", roomName: "bedroom" }).action).toEqual({ type: "go_room", room: "bedroom" });
    expect(first({ type: "go_home" }).action).toEqual({ type: "go_home" });
    expect(first({ type: "approach", target: { kind: "container", key: "obj:1,2,0:c" } }).action).toEqual({ type: "approach", target: { kind: "container", key: "obj:1,2,0:c" } });
    expect(first({ type: "approach", target: { kind: "point", x: "10", y: 12.5 } }).action).toEqual({ type: "approach", target: { kind: "point", x: 10, y: 12.5 } });
    expect(first({ type: "approach", target: { kind: "window", key: "window:1" } }).action).toEqual({ type: "approach", target: { kind: "door", key: "window:1" } });
    expect(first({ type: "head", direction: "ne", distance: "9", run: true }).action).toEqual({ type: "head", direction: "NE", distance: 9, run: true });
    expect(first({ type: "head", dir: "north" }).action).toEqual({ type: "head", direction: "N" });
  });

  test("the four stances compile with the fields the cerebellum needs; a stance written loosely lands on the right one", () => {
    expect(first({ type: "combat", stance: "clear_pocket", maxZombies: 2, staminaFloor: "0.3" }).action).toEqual({ type: "combat", stance: "clear_pocket", maxZombies: 2, staminaFloor: 0.3 });
    expect(first({ type: "combat", stance: "lure_to_fence", fence: { x: "2150.4", y: 6088 } }).action).toEqual({ type: "combat", stance: "lure_to_fence", fence: { x: 2150, y: 6088 } });
    expect(first({ type: "combat", stance: "hold_doorway", doorKey: "door:front" }).action).toEqual({ type: "combat", stance: "hold_doorway", doorKey: "door:front" });
    expect(first({ type: "combat", stance: "peel_retreat", direction: "西", distance: 20 }).action).toEqual({ type: "combat", stance: "peel_retreat", direction: "W", distance: 20 });
    expect(first({ type: "combat" }).action).toEqual({ type: "combat", stance: "clear_pocket" });
    expect(first({ type: "combat", stance: "lure" }).action).toMatchObject({ stance: "lure_to_fence" });
    expect(first({ type: "combat", stance: "retreat" }).action).toMatchObject({ stance: "peel_retreat" });
  });

  test("what is wrong is refused with the way to say it", () => {
    expect(refused({ type: "enter_building" })).toContain("buildingDefId");
    expect(refused({ type: "enter_building", buildingDefId: "the white house" })).toContain("buildingDefId");
    expect(refused({ type: "go_room" })).toContain("需要 room");
    expect(refused({ type: "approach", target: { kind: "wardrobe", key: "x" } })).toContain("container、door、fixture、bed、point");
    expect(refused({ type: "approach", target: { kind: "container" } })).toContain("要写 key");
    expect(refused({ type: "approach", target: { kind: "point", x: 3 } })).toContain("x 和 y");
    expect(refused({ type: "head" })).toContain("direction");
    expect(refused({ type: "head", direction: "up" })).toContain("direction");
    expect(refused({ type: "head", direction: "N", distance: 500 })).toContain("1 到 60");
    expect(refused({ type: "combat", stance: "dance" })).toContain("clear_pocket");
    // a fence that is not a coordinate is ignored, not refused
    expect(first({ type: "combat", stance: "lure_to_fence", fence: { x: 1 } }).action).toMatchObject({ type: "combat", stance: "lure_to_fence" });
    expect(refused({ type: "combat", maxZombies: 99 })).toContain("1 到 8");
    expect(refused({ type: "combat", staminaFloor: 2 })).toContain("0 到 0.9");
    expect(refused({ type: "move_to", y: 3 })).toContain("需要 x 和 y");
  });

  test("the action list is the V2 one: no blind-walk flee, no single-blow fight; body steps are the ones that hold the cerebellum", () => {
    expect([...DAG_ACTION_TYPES]).not.toContain("flee");
    expect([...DAG_ACTION_TYPES]).not.toContain("fight_nearest");
    expect([...BODY_ACTION_TYPES].sort()).toEqual(["approach", "combat", "enter_building", "go_home", "go_room", "head", "move_to"]);
    for (const type of BODY_ACTION_TYPES) expect(DAG_ACTION_TYPES).toContain(type);
    expect(isBodyAction({ type: "head", direction: "N" })).toBe(true);
    expect(isBodyAction({ type: "door", key: "door:x", op: "open" })).toBe(false);
    expect(isBodyAction({ type: "bandage" })).toBe(false);
  });

  test("direction words: letters, words and Chinese all land on one of the eight", () => {
    for (const [word, want] of [["N", "N"], ["se", "SE"], ["South-West", "SW"], ["north_east", "NE"], ["东", "E"], ["西北", "NW"], [" w ", "W"]] as const) expect(normalizeDirection(word)).toBe(want);
    for (const bad of ["up", "", "270", 3, null]) expect(normalizeDirection(bad)).toBeNull();
  });

  test("every step reads in plain Chinese on the screen (no engine words, no ids) and the route box shows it", () => {
    const plan = compilePlan({
      nodes: [
        { action: { type: "enter_building", buildingDefId: "4151" } },
        { action: { type: "go_room", room: "kitchen" } },
        { action: { type: "approach", target: { kind: "container", key: "obj:1,1,0:c" } } },
        { action: { type: "head", direction: "NE" } },
        { action: { type: "combat", stance: "lure_to_fence" } },
        { action: { type: "go_home" } },
      ],
    });
    if (!plan.ok) throw new Error(plan.error);
    const labels = plan.plan.nodes.map((node) => node.label);
    expect(labels).toEqual(["走进那栋屋子", "走到屋里的房间", "走到箱子旁", "向东北走", "借护栏打僵尸", "回安全屋"]);
    for (const label of labels) {
      expect(label).not.toMatch(/[A-Za-z]/);
      expect(hasDevWords(label)).toBe(false);
    }
    expect(actionLabel({ type: "enter_building", buildingDefId: "1", allowWindow: true })).toBe("进屋（门锁了就翻窗）");
    expect(actionLabel({ type: "combat", stance: "peel_retreat" })).toBe("撤离脱战");
    const view = planView(plan.plan, { currentNodeId: plan.plan.nodes[0]!.id });
    expect(view.nodes.map((node) => node.label)).toEqual(labels);
  });
});

describe("what the model is told about V2: the time scales, the stances, the ledger", () => {
  test("the prompt teaches a slow brain over a 60 Hz body: 30–60 s orders, the four stances and when each is for, the fuses, the ledger", () => {
    for (const must of [
      "10–20 秒才醒一次",
      "每秒 60 帧的小脑",
      "保质期 30–60 秒",
      "enter_building",
      "go_room",
      "go_home",
      "approach",
      "head",
      "clear_pocket",
      "lure_to_fence",
      "hold_doorway",
      "peel_retreat",
      "矮护栏",
      "1–3 只",
      "熔断",
      "已搜空",
      "全锁",
      "地图账本",
      "#编号 原生交互",
    ]) expect(SYSTEM_PROMPT).toContain(must);
  });

  test("the old advice that papered over the blind walk is gone: no six-tile steps, no hand-written coordinates, no picture, no stairs by z", () => {
    for (const gone of ["别每隔 6 格拆成碎步", "实时画面", "屏幕左上", "角色在画面正中", "z:1", "fight_nearest", "手填坐标"]) expect(SYSTEM_PROMPT).not.toContain(gone);
  });

  test("the tool the model calls lists the new actions and their fields, and not the retired ones", () => {
    const text = SUBMIT_PLAN_DESCRIPTION;
    for (const must of ["enter_building{buildingDefId,allowWindow?}", "go_room{room,buildingDefId?}", "go_home{}", "approach{target:{kind,key?,x?,y?}}", "head{direction,distance?,run?}", "combat{stance,fence?,doorKey?,direction?,maxZombies?,staminaFloor?,distance?}", "60Hz"]) expect(text).toContain(must);
    expect(text).not.toContain("fight_nearest{");
    expect(text).not.toContain("flee{");
    const action = (SUBMIT_PLAN_PARAMETERS as unknown as { properties: { nodes: { items: { properties: { action: { properties: Record<string, unknown> } } } } } }).properties.nodes.items.properties.action.properties;
    for (const field of ["buildingDefId", "allowWindow", "room", "direction", "stance", "fence", "doorKey", "maxZombies", "staminaFloor", "target"]) expect(Object.keys(action)).toContain(field);
    expect(Object.keys(action)).not.toContain("maxSwings");
  });
});
