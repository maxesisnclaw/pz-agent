import { describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { PAIR_RADIUS } from "../src/live-monitor";
import { createGameTools, SUBMIT_PLAN_DESCRIPTION } from "../src/l2-tools";
import { SYSTEM_PROMPT } from "../src/prompt";
import { compilePlan } from "../src/plan-dag";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig(bridge = new FakeBridge({ multiplayer: false })) {
  const wakes: PlanWake[] = [];
  const kills: string[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake), onKill: (kind) => kills.push(kind) });
  return { bridge, exec, wakes, kills };
}

const settled = (exec: DagExecutor): boolean => !exec.planView || exec.planView.nodes.every((node) => node.state === "done" || node.state === "skipped");

const shirt = (id = 41) => item(id, "Tshirt", "旧T恤", "Clothing", 0.3, { clothing: { bodyLocation: "Tshirt" }, rippable: "RipClothing" });
const sheet = (id = 42) => item(id, "Sheet", "床单", "Material", 1, { rippable: "RipSheets" });

describe("bandage: a bleeding character with no bandage tears cloth into rags and dresses the wound", () => {
  test("a bandage step with no dressing tears a spare garment first, then bandages with the rags and the bleeding stops", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true, scratched: true }];
    bridge.inventoryItems = [shirt()];
    exec.load(plan({ title: "止血", nodes: [{ id: "n1", label: "包扎右臂", action: { type: "bandage" } }] }));
    await until(() => settled(exec), 4_000, "the bandage step");
    const names = bridge.calls.map((call) => call.name).filter((name) => ["bandage", "ripClothing"].includes(name));
    expect(names).toEqual(["bandage", "ripClothing", "bandage"]); // refused for lack of dressings → torn → applied
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
    expect(wakes[0]!.event).toBe("ok");
  });

  test("nothing carried can be torn: the step says why, in words, and hands back", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "Head", bleeding: true }];
    exec.load(plan({ title: "止血", nodes: [{ id: "n1", label: "包扎", action: { type: "bandage" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("没有能撕的棉质衣物或床单");
    expect(wakes[0]!.note).not.toMatch(/no_rippable_cloth/);
  });

  test("the plan compiler no longer takes rip_clothing: it points at interact and craft instead", () => {
    const refused = compilePlan({ nodes: [{ action: { type: "rip_clothing" } }] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.issues.join(" ")).toContain("interact");
  });
});
describe("loot_nearby never packs the character past the point it can still walk", () => {
  const crate = (items: ReturnType<typeof item>[]) => container("obj:101,100,0:1:0", "crate", HOME.x + 1, HOME.y, 50, items);

  test("at 85 % load it refuses to take anything and says to go unload", async () => {
    const { bridge, exec, wakes } = rig(new FakeBridge({ multiplayer: false, maxWeight: 20 }));
    bridge.inventoryItems = [item(1, "Brick", "砖", "Misc", 17.5)];
    bridge.containerList = [crate([item(2, "Can", "罐头", "Food", 0.5)])];
    exec.load(plan({ title: "翻柜子", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "obj:101,100,0:1:0" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("负重");
    expect(bridge.called("transferItem")).toHaveLength(0);
  });

  test("an item that would push the pack over its limit is skipped; the light one is taken", async () => {
    const { bridge, exec } = rig(new FakeBridge({ multiplayer: false, maxWeight: 20 }));
    bridge.inventoryItems = [item(1, "Brick", "砖", "Misc", 10)];
    bridge.containerList = [crate([item(2, "Anvil", "铁砧", "Misc", 12), item(3, "Can", "罐头", "Food", 0.5)])];
    exec.load(plan({ title: "翻柜子", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "obj:101,100,0:1:0", take: [2, 3], maxItems: 5 } }] }));
    await until(() => settled(exec), 3_000, "the loot");
    expect(bridge.called("transferItem").map((call) => (call.args as { itemId: number }).itemId)).toEqual([3]);
  });

  test("it stops by itself once the next item would take the pack to 85 %", async () => {
    const { bridge, exec } = rig(new FakeBridge({ multiplayer: false, maxWeight: 20 }));
    bridge.inventoryItems = [item(1, "Brick", "砖", "Misc", 15)];
    bridge.containerList = [crate([item(2, "A", "甲", "Misc", 2), item(3, "B", "乙", "Misc", 1)])];
    exec.load(plan({ title: "翻", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "obj:101,100,0:1:0", take: [2, 3], maxItems: 5 } }] }));
    await until(() => settled(exec), 3_000, "the loot");
    // 15 → 17 kg (85 %) after the first one: the second is not taken
    expect(bridge.called("transferItem")).toHaveLength(1);
  });
});

describe("submit_plan ends the run when the plan is accepted", () => {
  function toolRig() {
    const rigs = makeRig({ playerOverrides: { multiplayer: false } });
    const outbox = new ChatOutbox(rigs.bridge, () => rigs.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 1, jitterMs: 0, maxMs: 5 } });
    const tools = createGameTools({ engine: rigs.engine, bridge: rigs.bridge, policy: rigs.policy, outbox, alerts: new AlertLog(), viewSeq: () => 0 });
    const submit = tools.find((tool) => tool.name === "submit_plan")!;
    return { ...rigs, submit, call: (params: Record<string, unknown>) => submit.execute("c1", params as never, undefined, undefined, undefined as never) as Promise<{ terminate?: boolean; content: Array<{ text: string }> }> };
  }

  test("an accepted plan terminates the run (no second model call just to chat), a refused one does not", async () => {
    const { call, engine } = toolRig();
    await engine.tick();
    const accepted = await call({ title: "等", reason: "先看看", nodes: [{ action: { type: "wait", seconds: 0.05 } }] });
    expect(JSON.parse(accepted.content[0]!.text).ok).toBe(true);
    expect(accepted.terminate).toBe(true);
    const refused = await call({ title: "坏", nodes: [{ action: { type: "dance" } }] });
    expect(JSON.parse(refused.content[0]!.text).ok).toBe(false);
    expect(refused.terminate).toBe(false);
  });

  test("the plan's one-line reason becomes the decision line the overlay shows", async () => {
    const { call, engine } = toolRig();
    await engine.tick();
    await call({ title: "等", reason: "天快黑了先回屋", nodes: [{ action: { type: "wait", seconds: 0.05 } }] });
    expect(engine.feed.recent().some((line) => line.tag === "decision" && line.text.includes("天快黑了先回屋"))).toBe(true);
  });
});

describe("what the model is told", () => {
  test("a bite is a death sentence to spend well, never a reason to sit indoors; torn cloth is a dressing; a pack at 85 % stops", () => {
    expect(SYSTEM_PROMPT).toContain("绝不坐在屋里干等死");
    expect(SYSTEM_PROMPT).toContain("拼到最后一口气");
    expect(SYSTEM_PROMPT).toContain("撕成碎布条");
    expect(SYSTEM_PROMPT).toContain("撕布料候选");
    expect(SYSTEM_PROMPT).toContain("zombie_2plus");
    expect(SYSTEM_PROMPT).toContain("八成五");
    expect(SUBMIT_PLAN_DESCRIPTION).toContain("bandage");
  });
});

describe("a plan loaded while the previous one is still inside a step", () => {
  const frontDoor = (extra: Partial<ReturnType<typeof door>> = {}) => door("door:front", "door", HOME.x + 1, HOME.y, extra);

  test("takes over: the old step is cut and the new plan really runs (not just accepted)", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(plan({ title: "久等", nodes: [{ id: "n1", action: { type: "wait", seconds: 30 } }] }));
    await sleep(40); // mid-step, not suspended
    exec.load(plan({ title: "关门", nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the replacement plan to run");
    await until(() => settled(exec), 2_000, "the replacement plan to finish");
  });

  test("and again, and again: a burst of replacements ends with the last plan running", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    for (let n = 0; n < 4; n++) {
      exec.load(plan({ title: `等${n}`, nodes: [{ id: "n1", action: { type: "wait", seconds: 30 } }] }));
      await sleep(15);
    }
    exec.load(plan({ title: "关门", nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length === 1, 2_000, "the last plan");
  });

  test("stopping cancels a pending restart: nothing runs afterwards", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(plan({ title: "久等", nodes: [{ id: "n1", action: { type: "wait", seconds: 30 } }] }));
    await sleep(30);
    exec.load(plan({ title: "关门", nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await exec.stop("paused");
    await sleep(80);
    expect(bridge.called("doorToggle")).toHaveLength(0);
  });
});
