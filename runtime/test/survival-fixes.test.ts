import { describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { describeMove, DagExecutor, PAIR_RADIUS, type PlanWake } from "../src/dag-executor";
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

describe("rip_clothing: a bleeding character with no bandage tears cloth into rags and dresses the wound", () => {
  test("the step tears the named sheet into rags that can bandage", async () => {
    const { bridge, exec } = rig();
    bridge.inventoryItems = [sheet(42)];
    exec.load(plan({ title: "撕床单", nodes: [{ action: { type: "rip_clothing", itemId: 42 }, label: "撕床单" }] }));
    await until(() => settled(exec), 3_000, "the rip");
    expect(bridge.called("ripClothing")[0]!.args).toEqual({ itemId: 42, allowEquipped: true });
    expect(bridge.inventoryItems.filter((entry) => entry.fullType === "Base.RippedSheets" && entry.medical?.canBandage)).toHaveLength(10);
    expect(bridge.inventoryItems.some((entry) => entry.id === 42)).toBe(false);
  });

  test("maintain_needs with no dressing tears a spare garment first, then bandages with the rags and the bleeding stops", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true, scratched: true }];
    bridge.inventoryItems = [shirt()];
    exec.load(plan({ title: "止血", nodes: [{ id: "n1", label: "包扎右臂", action: { type: "maintain_needs", bandage: true, eat: false, drink: false } }] }));
    await until(() => settled(exec), 4_000, "the bandage step");
    const names = bridge.calls.map((call) => call.name).filter((name) => ["bandage", "ripClothing"].includes(name));
    expect(names).toEqual(["bandage", "ripClothing", "bandage"]); // refused for lack of dressings → torn → applied
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
    expect(wakes[0]!.event).toBe("ok");
  });

  test("nothing carried can be torn: the step says why, in words, and hands back", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "Head", bleeding: true }];
    exec.load(plan({ title: "止血", nodes: [{ id: "n1", label: "包扎", action: { type: "maintain_needs", bandage: true, eat: false, drink: false } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("没有能撕的棉质衣物或床单");
    expect(wakes[0]!.note).not.toMatch(/no_rippable_cloth/);
  });

  test("a worn garment is refused by the game and the step reports it", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [{ ...shirt(43), equipped: true }];
    exec.load(plan({ title: "撕", nodes: [{ id: "n1", action: { type: "rip_clothing", itemId: 43 } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("撕不了");
  });

  test("the plan compiler accepts rip_clothing and checks its item id against the situation", () => {
    expect(compilePlan({ nodes: [{ action: { type: "rip_clothing" } }] }).ok).toBe(true);
    const bad = compilePlan({ nodes: [{ action: { type: "rip_clothing", itemId: 999 } }] }, { knownKeys: { items: [41, 42] } });
    expect(bad.ok).toBe(false);
  });
});

describe("fight_nearest: the doorway rhythm", () => {
  test("a zombie that is already coming is waited for at the spot, then shoved the moment it is in reach and stomped at once", async () => {
    const { bridge, exec, kills } = rig();
    bridge.setZombies([{ id: 5, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    exec.load(plan({ title: "守点", nodes: [{ action: { type: "fight_nearest" }, label: "打倒它" }] }));
    await sleep(120);
    expect(bridge.called("walkTo")).toHaveLength(0); // not walked into
    expect(bridge.attacks).toHaveLength(0);
    bridge.setZombies([{ id: 5, distance: 0.9, x: HOME.x + 0.9, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => settled(exec), 4_000, "the fight");
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
    expect(kills).toEqual(["solo"]);
    // the step into stomp range comes after the shove, with the tight 0.45 radius, and no pause for thinking
    const order = bridge.calls.map((call) => call.name);
    expect(order.indexOf("attack")).toBeLessThan(order.indexOf("walkTo"));
    expect((bridge.called("walkTo")[0]!.args as { arrivalRadius: number }).arrivalRadius).toBe(0.45);
  });

  test("a standing zombie that is not coming at us is walked up to, not waited for forever", async () => {
    const { bridge, exec } = rig();
    bridge.setZombies([{ id: 6, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: false, meleeReachable: false }]);
    exec.load(plan({ title: "上前", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 4_000, "the fight");
    expect(bridge.called("walkTo").length).toBeGreaterThan(0);
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
  });

  test("the approach is cut the moment the zombie is inside striking distance: the first blow does not wait for the walk to end", async () => {
    const { bridge, exec } = rig();
    bridge.walkMs = 600; // a slow walk: it would end long after the zombie is within reach
    bridge.setZombies([{ id: 30, distance: 2.4, x: HOME.x + 2.4, y: HOME.y, targetsPlayer: false, meleeReachable: false }]);
    exec.load(plan({ title: "上前", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => bridge.called("walkTo").length > 0, 1_000, "the approach walk");
    const walkAt = Date.now();
    bridge.setZombies([{ id: 30, distance: 0.8, x: HOME.x + 0.8, y: HOME.y, targetsPlayer: true, meleeReachable: true }]); // it comes to us meanwhile
    await until(() => bridge.attacks.length > 0, 1_500, "the first blow");
    expect(Date.now() - walkAt).toBeLessThan(450);
    expect(bridge.called("stop").length).toBeGreaterThan(0);
    await until(() => settled(exec), 4_000, "the fight");
  });

  test("a prone zombie that keeps shuffling out of stomp range is stepped up to again and again, not given up on after three tries", async () => {
    const { bridge, exec, kills } = rig();
    bridge.tooFarStomps = 4;
    bridge.setZombies([{ id: 40, distance: 0.7, x: HOME.x + 0.7, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    exec.load(plan({ title: "踩", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 6_000, "the fight");
    expect(kills).toEqual(["solo"]);
    expect(bridge.attacks.map((attack) => attack.mode).filter((mode) => mode === "stomp").length).toBeGreaterThanOrEqual(5);
  });

  test("armed, a zombie inside weapon reach is swung at; one too close for a swing is shoved first", async () => {
    const { bridge, exec } = rig();
    const crowbar = item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
    bridge.inventoryItems = [crowbar];
    bridge.setZombies([{ id: 7, distance: 3.2, x: HOME.x + 3.2, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    exec.load(plan({ title: "拿撬棍", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => bridge.called("equipWeapon").length > 0, 2_000, "the equip");
    expect(bridge.player.equippedWeapon?.name).toBe("Crowbar"); // verified in the hands, not assumed
    bridge.setZombies([{ id: 7, distance: 1, x: HOME.x + 1, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => settled(exec), 4_000, "the fight");
    expect(bridge.attacks[0]!.mode).toBe("melee");

    const close = rig();
    close.bridge.inventoryItems = [crowbar];
    close.bridge.setZombies([{ id: 8, distance: 0.6, x: HOME.x + 0.6, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    close.exec.load(plan({ title: "贴脸", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => settled(close.exec), 4_000, "the close fight");
    expect(close.bridge.attacks[0]!.mode).toBe("shove");
  });

  test("no weapon is equipped while a zombie is already at arm's length", async () => {
    const { bridge, exec } = rig();
    bridge.inventoryItems = [item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } })];
    bridge.setZombies([{ id: 9, distance: 1, x: HOME.x + 1, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    exec.load(plan({ title: "贴身", nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 4_000, "the fight");
    expect(bridge.called("equipWeapon")).toHaveLength(0);
    expect(bridge.attacks[0]!.mode).toBe("shove");
  });

  test("blows that land but do not knock the zombie down are progress, not a wall: five knife stabs, then the kill", async () => {
    const { bridge, exec, kills } = rig();
    const knife = item(1, "SwissArmy", "瑞士军刀", "Weapon", 0.3, { weapon: { maxDamage: 0.4, minDamage: 0.2, maxRange: 0.9, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
    bridge.inventoryItems = [knife];
    bridge.setZombies([{ id: 20, distance: 0.8, x: HOME.x + 0.8, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    bridge.landingBlows = 5;
    exec.load(plan({ title: "拿刀捅", nodes: [{ id: "n1", action: { type: "fight_nearest", maxSwings: 12 } }] }));
    await until(() => settled(exec), 6_000, "the fight");
    expect(kills).toEqual(["solo"]);
    expect(bridge.attacks.length).toBeGreaterThanOrEqual(7);
  });

  test("a second zombie closing in on a standing one ends the step with zombie_2plus and the plan's own branch takes over", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([
      { id: 1, distance: 1, x: HOME.x + 1, y: HOME.y, targetsPlayer: true, meleeReachable: true },
      { id: 2, distance: PAIR_RADIUS - 0.3, x: HOME.x, y: HOME.y + PAIR_RADIUS - 0.3, targetsPlayer: true, meleeReachable: true },
    ]);
    exec.load(plan({ title: "两只", default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "fight_nearest" }, on: { zombie_2plus: "ask_l2:kite_away" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("zombie_2plus");
    expect(wakes[0]!.whileThinking).toBe("kite_sprint"); // two on the character: a short sprint first, not a walk
    expect(bridge.attacks).toHaveLength(0); // no duel with two
  });

  test("the thinking gap's own shove_or_fight does not bail out on a crowd (it is what fights while the model thinks)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([
      { id: 1, distance: 1, x: HOME.x + 1, y: HOME.y, targetsPlayer: true, meleeReachable: true },
      { id: 2, distance: 1.9, x: HOME.x, y: HOME.y + 1.9, targetsPlayer: true, meleeReachable: true },
    ]);
    exec.load(plan({ title: "等", default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_2plus: "ask_l2:shove_or_fight" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    await until(() => bridge.attacks.length > 0, 2_000, "the body fighting meanwhile");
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

describe("a walk that stood still is not the model's problem yet", () => {
  test("a stalled walk is tried again and arrives, without waking the thinking layer", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.stuckWalks = 1;
    exec.load(plan({ title: "走", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 5, y: HOME.y } }] }));
    await until(() => settled(exec), 4_000, "the walk");
    expect(bridge.called("walkTo")).toHaveLength(2);
    expect(wakes[0]!.event).toBe("ok");
  });

  test("a walk that keeps stalling is reported with the likely cause", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.stuckWalks = 5;
    exec.load(plan({ title: "走", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 5, y: HOME.y } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(bridge.called("walkTo")).toHaveLength(3);
    expect(wakes[0]!.note).toContain("门、家具拐角或围栏");
  });

  test("an overloaded character is not retried: the pack is the reason and the note says so", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.stuckWalks = 5;
    bridge.walkDiagnosis = { weightRatio: 1.5, overweight: true };
    exec.load(plan({ title: "走", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 5, y: HOME.y } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(bridge.called("walkTo")).toHaveLength(1);
    expect(wakes[0]!.note).toContain("负重已超上限（150%）");
  });

  test("describeMove names the cause of a path that ends short", () => {
    expect(describeMove({ status: "failed", reason: "pathfinding ended 6.67 tiles short of the target", distanceRemaining: 6.67 })).toContain("路走不通，离目标还差 6.7 米");
    expect(describeMove({ status: "failed", reason: "x", distanceRemaining: 0.9, diagnosis: { targetTileFree: false } })).toContain("目标那一格本身是家具或障碍");
    expect(describeMove({ status: "arrived", reason: "reached target" })).toBe("走路结果：arrived（reached target）");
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
    expect(SYSTEM_PROMPT).toContain("rip_clothing");
    expect(SYSTEM_PROMPT).toContain("撕布料候选");
    expect(SYSTEM_PROMPT).toContain("zombie_2plus");
    expect(SYSTEM_PROMPT).toContain("八成五");
    expect(SUBMIT_PLAN_DESCRIPTION).toContain("rip_clothing");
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
