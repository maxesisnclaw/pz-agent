/**
 * Soak r3 (66.6 minutes, five deaths) came down to two direct causes and two bookkeeping defects. These tests pin each one:
 *
 * 1. a bleeding character that wears cotton and has no dressing used to stare at "cannot tear what is worn" until it died
 *    (two lives), with a corpse in clothes at its feet; now it takes a dressing / garment from within two tiles, or takes its
 *    own least important garment off, and tears that;
 * 2. a plan whose default was `shove_or_fight` and that did not write `on.zombie_2plus` stood and fought three zombies at a
 *    door (three lives); now the unwritten exit is a sprint, and a written one is respected;
 * 3. the log line's own `event` was overwritten by the payload's `event`;
 * 4. an autopsy with a good cause but a bad lesson was thrown away whole.
 */
import { describe, expect, test } from "bun:test";
import { DagExecutor, PAIR_RADIUS, type PlanWake } from "../src/dag-executor";
import { logLine } from "../src/infra";
import { compilePlan, implicitWhileFor } from "../src/plan-dag";
import { readSituation } from "../src/situation";
import type { ZombieSighting } from "../src/bridge-types";
import { container, FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake), log: (event, data) => logs.push({ event, data }) });
  return { bridge, exec, wakes, logs };
}

const settled = (exec: DagExecutor): boolean => !exec.planView || exec.planView.nodes.every((node) => node.state === "done" || node.state === "skipped");
const hunter = (id: number, distance: number, extra: Partial<ZombieSighting> = {}): ZombieSighting =>
  ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra }) as ZombieSighting;

/** A cotton T-shirt on the body: `rippableWorn` is what bridge 0.5.3 reports for a garment `rip_clothing{allowEquipped}` would take off. */
const wornShirt = (id = 51) => item(id, "Tshirt", "穿着的T恤", "Clothing", 0.3, { equipped: true, clothing: { bodyLocation: "Tshirt", dirtiness: 5, bloodLevel: 0 }, rippableWorn: "RipClothing" });
const wornShoes = (id = 52) => item(id, "Shoes_Trainers", "运动鞋", "Clothing", 0.8, { equipped: true, clothing: { bodyLocation: "Shoes" } });
const bleedRight = () => [{ part: "UpperArm_R", bleeding: true, scratched: true }];
const bandageStep = () => plan({ title: "止血", nodes: [{ id: "n1", label: "包扎右臂", action: { type: "maintain_needs", bandage: true, eat: false, drink: false } }] });
const names = (bridge: FakeBridge, wanted: string[]) => bridge.calls.map((call) => call.name).filter((name) => wanted.includes(name));

describe("a bleeding character always has cloth to tear (bridge 0.5.3)", () => {
  test("a rip_clothing step on a garment that is worn takes it off with the game's own take-off, then tears it into rags", async () => {
    const { bridge, exec } = rig();
    bridge.inventoryItems = [wornShirt(51)];
    exec.load(plan({ title: "撕身上的T恤", nodes: [{ id: "n1", action: { type: "rip_clothing", itemId: 51 } }] }));
    await until(() => settled(exec), 3_000, "the rip");
    const calls = bridge.called("ripClothing");
    expect(calls).toHaveLength(2); // take-off queued, then the craft
    expect(calls[0]!.args).toEqual({ itemId: 51, allowEquipped: true });
    expect(calls[1]!.args).toEqual({ itemId: 51, allowEquipped: true });
    expect(bridge.inventoryItems.some((entry) => entry.id === 51)).toBe(false); // torn up
    expect(bridge.inventoryItems.filter((entry) => entry.fullType === "Base.RippedSheets" && entry.medical?.canBandage).length).toBeGreaterThan(0);
  });

  test("the bridge's unequip_item is a real call on the client: a worn item comes off, one that is already off says so", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [wornShirt(51), item(60, "Shirt", "备用衬衫", "Clothing", 0.3)];
    const queued = await bridge.unequipItem(51);
    expect(queued).toMatchObject({ accepted: true, alreadyOff: false, itemId: 51 });
    await until(() => !bridge.inventoryItems.find((entry) => entry.id === 51)!.equipped, 1_000, "the take-off");
    expect(await bridge.unequipItem(60)).toMatchObject({ alreadyOff: true });
  });

  test("maintain_needs{bandage} with nothing in the bags but a worn T-shirt: it strips the shirt, tears it, dresses the wound and the bleeding stops", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShirt(51), wornShoes(52)];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
    // refused for want of dressings → nothing carried to tear → (a look at the feet) → worn garment off → torn → applied
    expect(names(bridge, ["bandage", "ripClothing"])).toEqual(["bandage", "ripClothing", "ripClothing", "ripClothing", "bandage"]);
    expect(bridge.called("ripClothing")[0]!.args).toEqual({}); // the carried-only try never asks for a worn one
    expect(bridge.called("ripClothing")[1]!.args).toEqual({ allowEquipped: true });
    expect(bridge.called("containers").length).toBeGreaterThan(0);
    // the shoes stay on, the shirt is gone
    expect(bridge.inventoryItems.find((entry) => entry.id === 52)!.equipped).toBe(true);
    expect(bridge.inventoryItems.some((entry) => entry.id === 51)).toBe(false);
  });

  test("shoes and a backpack are never stripped: with only those worn the step says there is nothing to tear", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShoes(52)];
    exec.load(bandageStep());
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("没有能撕的棉质衣物或床单");
    expect(bridge.inventoryItems.find((entry) => entry.id === 52)!.equipped).toBe(true);
  });

  test("a clean garment on a corpse at the feet is taken and torn before the character undresses (and the worn shirt stays on)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShirt(51)];
    const corpseKey = "corpse:100,100,0:0";
    const corpseShirt = item(70, "Shirt_Denim", "死者的衬衫", "Clothing", 0.4, { rippable: "RipClothing", clothing: { bodyLocation: "Shirt", dirtiness: 10, bloodLevel: 5 } });
    bridge.containerList = [{ ...container(corpseKey, "corpse", HOME.x + 1, HOME.y, 50, [corpseShirt]), object: "IsoDeadBody" }];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.called("containers").some((call) => call.args === 2)).toBe(true);
    expect(bridge.containerOptionsSeen.some((options) => options.includeCorpses === true)).toBe(true);
    expect(bridge.called("transferItem")[0]!.args).toEqual({ itemId: 70, from: corpseKey, to: "inventory" });
    expect(bridge.called("ripClothing").some((call) => (call.args as { itemId?: number }).itemId === 70)).toBe(true);
    expect(bridge.called("ripClothing").some((call) => (call.args as { allowEquipped?: boolean }).allowEquipped === true)).toBe(false);
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
    expect(bridge.inventoryItems.find((entry) => entry.id === 51)!.equipped).toBe(true); // still dressed
  });

  test("a corpse's clothes are all 'worn' (the bridge lists them as rippableWorn, equipped): they are still taken out of the body's container and torn", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    const corpseKey = "corpse:100,100,0:1";
    // as the real game lists a corpse (soak-r4 verification): worn on the body, dirt and blood in the item
    const corpseTee = item(72, "Tshirt", "T恤 (染血)", "Clothing", 0.3, { equipped: true, rippableWorn: "RipClothing", clothing: { bodyLocation: "base:tshirt", dirtiness: 20, bloodLevel: 25 } });
    bridge.containerList = [{ ...container(corpseKey, "corpse", HOME.x, HOME.y + 1, 50, [corpseTee]), object: "IsoDeadBody" }];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.called("transferItem")[0]!.args).toEqual({ itemId: 72, from: corpseKey, to: "inventory" });
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
  });

  test("every rag from a bloody garment comes out dirty: the next garment is torn, not given up on", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.dirtyRips = 1;
    bridge.inventoryItems = [item(41, "Tshirt", "备用T恤", "Clothing", 0.3, { clothing: { bodyLocation: "Tshirt" }, rippable: "RipClothing" }), item(43, "Shirt", "备用衬衫", "Clothing", 0.3, { clothing: { bodyLocation: "Shirt" }, rippable: "RipClothing" })];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(names(bridge, ["bandage", "ripClothing"])).toEqual(["bandage", "ripClothing", "bandage", "ripClothing", "bandage"]);
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
  });
  test("a dressing lying in a box within two tiles is taken and applied as it is", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.containerList = [container("obj:101,100,0:1:0", "crate", HOME.x + 1, HOME.y, 20, [item(80, "Bandage", "绷带", "Medical", 0.1, { medical: { canBandage: true, bandagePower: 1 } })])];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.called("transferItem")[0]!.args).toMatchObject({ itemId: 80, to: "inventory" });
    expect(bridge.called("ripClothing").every((call) => (call.args as { allowEquipped?: boolean }).allowEquipped !== true)).toBe(true);
    expect(bridge.player.injuries.some((injury) => injury.bleeding)).toBe(false);
  });

  test("a corpse's clothes that are mostly filth are not worth tearing (dirty rags are no dressing): the character strips its own clean one instead", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShirt(51)];
    const filthy = item(71, "Shirt_Denim", "血衣", "Clothing", 0.4, { rippable: "RipClothing", clothing: { bodyLocation: "Shirt", dirtiness: 80, bloodLevel: 60 } });
    bridge.containerList = [{ ...container("corpse:100,100,0:0", "corpse", HOME.x + 1, HOME.y, 50, [filthy]), object: "IsoDeadBody" }];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.called("transferItem")).toHaveLength(0);
    expect(bridge.inventoryItems.some((entry) => entry.id === 51)).toBe(false);
  });

  test("a spare garment in the bags is still torn first: nothing is taken off and nobody walks to a corpse", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShirt(51), item(41, "Tshirt", "备用T恤", "Clothing", 0.3, { clothing: { bodyLocation: "Tshirt" }, rippable: "RipClothing" })];
    exec.load(bandageStep());
    await until(() => settled(exec), 4_000, "the bandage step");
    expect(wakes[0]!.event).toBe("ok");
    expect(bridge.called("ripClothing")).toHaveLength(1);
    expect(bridge.called("transferItem")).toHaveLength(0);
    expect(bridge.inventoryItems.find((entry) => entry.id === 51)!.equipped).toBe(true);
  });

  test("the picture no longer says a worn garment cannot be torn: it names the worn cotton and the corpse's clothes, and says to just bandage", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.injuries = bleedRight();
    bridge.inventoryItems = [wornShirt(51), wornShoes(52)];
    let text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("身上穿着能脱下来撕的棉布衣服（穿着的T恤，编号 51）");
    expect(text).toContain("maintain_needs{bandage:true}");
    expect(text).not.toContain("穿在身上的衣服撕不了");
    expect(text).not.toContain("运动鞋，编号 52");
    bridge.containerList = [{ ...container("corpse:100,100,0:0", "corpse", HOME.x + 1, HOME.y, 50, [item(70, "Shirt_Denim", "死者的衬衫", "Clothing", 0.4, { rippable: "RipClothing" })]), object: "IsoDeadBody" }];
    text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("脚边两格内有现成敷料或能撕的衣物（尸体上的死者的衬衫）");
    // nothing to use anywhere: it still says where to look
    const bare = new FakeBridge({ multiplayer: false });
    bare.player.injuries = bleedRight();
    expect((await readSituation(bare, { radius: 8 })).text).toContain("身上也没有能脱能撕的棉布衣服");
  });
});

describe("zombie_2plus never inherits a stand-and-fight the author did not write", () => {
  const fightPlan = (extra: Record<string, unknown> = {}, on: Record<string, string> = {}) =>
    ({ title: "守门", default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", label: "迎战", action: { type: "fight_nearest" }, ...(Object.keys(on).length ? { on } : {}) }], ...extra });

  test("compile: an unwritten zombie_2plus / bleeding exit under a shove_or_fight default is ask_l2:kite_sprint, with a note; zombie_1 still fights", () => {
    const compiled = compilePlan(fightPlan());
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const branches = compiled.plan.nodes[0]!.branches;
    expect(branches.zombie_2plus).toBe("ask_l2:kite_sprint");
    expect(branches.bleeding).toBe("ask_l2:kite_sprint");
    expect(branches.zombie_1).toBe("ask_l2:shove_or_fight");
    expect(branches.spotted).toBe("ask_l2:shove_or_fight");
    expect(compiled.plan.defaultWhileThinking).toBe("shove_or_fight");
    expect(compiled.notes.join(" ")).toContain("zombie_2plus");
    expect(compiled.notes.join(" ")).toContain('on.zombie_2plus: "ask_l2:shove_or_fight"');
  });

  test("compile: an explicit ask_l2:shove_or_fight on zombie_2plus (or bleeding) is respected; the other defaults are untouched", () => {
    const explicit = compilePlan(fightPlan({}, { zombie_2plus: "ask_l2:shove_or_fight" }));
    expect(explicit.ok && explicit.plan.nodes[0]!.branches.zombie_2plus).toBe("ask_l2:shove_or_fight");
    expect(explicit.ok && explicit.plan.nodes[0]!.branches.bleeding).toBe("ask_l2:kite_sprint");
    const kite = compilePlan(fightPlan({ default_while_thinking: "kite_away" }));
    expect(kite.ok && kite.plan.nodes[0]!.branches.zombie_2plus).toBe("ask_l2:kite_away");
    const stand = compilePlan(fightPlan({ default_while_thinking: "stand_still" }));
    expect(stand.ok && stand.plan.nodes[0]!.branches.zombie_2plus).toBe("ask_l2:stand_still");
    const own = compilePlan(fightPlan({}, { zombie_2plus: "ask_l2:climb_escape_window" }));
    expect(own.ok && own.plan.nodes[0]!.branches.zombie_2plus).toBe("ask_l2:climb_escape_window");
    expect(implicitWhileFor("zombie_2plus", "shove_or_fight")).toBe("kite_sprint");
    expect(implicitWhileFor("zombie_1", "shove_or_fight")).toBe("shove_or_fight");
  });

  test("soak r3 generation 3: three zombies at the door, shove_or_fight default, nothing written for zombie_2plus → a sprint, no duel", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.setZombies([hunter(1, 1.0), hunter(2, PAIR_RADIUS - 0.4), hunter(3, 3.0)]);
    exec.load(plan(fightPlan()));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint" });
    expect(bridge.attacks).toHaveLength(0);
    const wake = logs.find((entry) => entry.event === "plan_wake_l2");
    expect(wake?.data).toMatchObject({ whileThinking: "kite_sprint", headStart: true });
    await until(() => bridge.called("walkTo").some((call) => (call.args as { run?: boolean }).run === true), 2_000, "the sprint");
  });

  test("an author that wants the duel with more than one writes it and gets it", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(1, 1.0), hunter(2, PAIR_RADIUS - 0.4)]);
    exec.load(plan(fightPlan({}, { zombie_2plus: "ask_l2:shove_or_fight" })));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", whileThinking: "shove_or_fight" });
  });

  test("a held answer on a step that already ended on two zombies is a sprint, not a stand-still between them", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(1, 1.0), hunter(2, PAIR_RADIUS - 0.4)]);
    exec.load(plan(fightPlan({}, { zombie_2plus: "ask_l2:hold_and_finish" })));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint" });
  });

  test("during the default-mode action: two zombies close in under a shove_or_fight default → the sprint (the emergency path used the bare default before)", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ title: "走两步", dmn: "stand_still", default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", label: "走两步", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => !!exec.planView?.dmnLabel, 2_000, "the DMN");
    bridge.setZombies([hunter(1, 1.5), hunter(2, 3.4)]);
    await until(() => wakes.length > 1, 3_000, "the second wake");
    expect(wakes[1]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint" });
    await sleep(50);
    expect(bridge.attacks).toHaveLength(0);
  });

  test("a single zombie still gets the fight under the same default (nothing else changed)", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ title: "等", default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }] }));
    await sleep(30);
    bridge.setZombies([hunter(1, 1.2)]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", whileThinking: "shove_or_fight" });
  });
});

describe("the log keeps its own event name", () => {
  test("a payload with an `event` (or `t`) key no longer overwrites the entry's: it is kept as data_event / data_t", () => {
    const line = JSON.parse(logLine("plan_wake_l2", { node: "n1", event: "zombie_2plus", t: 5, whileThinking: "kite_sprint" })) as Record<string, unknown>;
    expect(line.event).toBe("plan_wake_l2");
    expect(line.data_event).toBe("zombie_2plus");
    expect(line.data_t).toBe(5);
    expect(line.whileThinking).toBe("kite_sprint");
    expect(typeof line.t).toBe("string");
    expect(Object.keys(line)[0]).toBe("t");
    expect(Object.keys(line)[1]).toBe("event");
    expect((JSON.parse(logLine("plain")) as Record<string, unknown>).event).toBe("plain");
  });

  test("the daemon's wake log of the executor carries the plan event under data_event with the real name on top", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.setZombies([hunter(1, 1.0), hunter(2, PAIR_RADIUS - 0.4)]);
    exec.load(plan({ title: "守门", default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "fight_nearest" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    const entry = logs.find((candidate) => candidate.event === "plan_wake_l2")!;
    const line = JSON.parse(logLine(entry.event, entry.data)) as Record<string, unknown>;
    expect(line.event).toBe("plan_wake_l2");
    expect(line.data_event).toBe("zombie_2plus");
  });
});
