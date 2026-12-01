import { describe, expect, test } from "bun:test";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { EventQueue } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import type { InteractOption } from "../src/bridge-types";
import { compilePlan, type InteractionMap } from "../src/plan-dag";
import { PolicyStore } from "../src/policy";
import { door, FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";
import { arm } from "./reflex-helpers";

const plan = (raw: unknown, context?: Parameters<typeof compilePlan>[1]) => {
  const result = compilePlan(raw, context);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig(bridge = new FakeBridge({ multiplayer: false })) {
  const wakes: PlanWake[] = [];
  const notes: string[] = [];
  const kills: string[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake), onNote: (text) => notes.push(text), onKill: (kind) => kills.push(kind) });
  return { bridge, exec, wakes, notes, kills };
}

/** The game's own "wear it" entry for item `id`, as the fake menus list it (number `#1` of the picture L2 was shown). */
const wearMenu = (id: number): { fn: string; entry: InteractOption; refs: InteractionMap } => {
  const fn = "ISInventoryPaneContextMenu.onWearItems";
  const entry: InteractOption = { path: [1], label: "穿上", fn, class: "direct", available: true, reason: null, children: [] };
  return { fn, entry, refs: new Map([["#1", { target: { kind: "item" as const, itemId: id }, path: [1], fn, label: "穿上", class: "direct" }]]) };
};

/** The orders the cerebellum really adopted (a renewal is not a new order), optionally of one stance. */
const adopted = (bridge: FakeBridge, stance?: string) => bridge.cerebellum.adopted.filter((intent) => stance === undefined || intent.stance === stance);

const frontDoor = (extra: Partial<ReturnType<typeof door>> = {}) => door("door:front", "door", HOME.x + 1, HOME.y, extra);

/** Every step has run or been skipped: the plan has handed back for the next one (it is not necessarily discarded). */
const settled = (exec: DagExecutor): boolean => {
  const view = exec.planView;
  if (!view) return true;
  return view.nodes.every((node) => node.state === "done" || node.state === "skipped");
};

describe("plan executor: walking the steps", () => {
  test("the steps run in order and the plan finishes on its own", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor({ insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    exec.load(
      plan({
        title: "先把门关好",
        nodes: [
          { action: { type: "wait", seconds: 0.05, sit: true }, label: "缓一下" },
          { action: { type: "door", key: "door:front", op: "close" }, label: "关门" },
        ],
      }),
    );
    await until(() => settled(exec), 3_000, "the plan to settle");
    expect(exec.planView?.thinking).toBe(true);
    const names = bridge.calls.map((call) => call.name);
    expect(names.indexOf("sitRest")).toBeLessThan(names.indexOf("doorToggle"));
    expect(bridge.called("doorToggle")[0]!.args).toMatchObject({ objectKey: "door:front", op: "close" });
    // the last step hands back instead of inventing a follow-up
    expect(exec.planView?.triggerNote ?? "").toContain("做完了");
  });

  test("a live event whose branch points at a later step stops the step and jumps there at once", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "n3" } },
          { id: "n2", action: { type: "door", key: "door:front", op: "open" } },
          { id: "n3", action: { type: "door", key: "door:front", op: "close" } },
        ],
      }),
    );
    await sleep(30);
    const at = Date.now();
    bridge.setZombies([{ id: 1, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => bridge.called("doorToggle").length > 0, 1_500, "the jump target");
    expect(Date.now() - at).toBeLessThan(1_000); // the three-second wait was cut, not waited out
    expect(bridge.called("doorToggle").map((call) => (call.args as { op: string }).op)).toEqual(["close"]); // n2 skipped
  });

  test("blocked by the game routes to its branch: the thinking layer is woken and the body does the while action", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(
      plan({
        default_while_thinking: "stand_still",
        nodes: [
          { id: "n1", label: "开门", action: { type: "door", key: "door:gone", op: "open" }, on: { blocked: "ask_l2:stand_still" } },
          { id: "n2", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked", whileThinking: "stand_still", source: "result", nodeId: "n1" });
    expect(exec.planView?.thinking).toBe(true);
    expect(bridge.called("stop").length).toBeGreaterThan(0);
  });
});

describe("plan executor: the thinking gap never stands still", () => {
  test("zombie on the character → wake with kite_away, the cerebellum pulls the body back, a new plan takes over without a gap", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(
      plan({
        default_while_thinking: "kite_away",
        nodes: [
          { id: "n1", label: "等着", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:kite_away" } },
          { id: "n2", action: { type: "door", key: "door:front", op: "close" } },
        ],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 1, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", whileThinking: "kite_away", source: "live", nodeId: "n1", nodeLabel: "等着" });
    expect(exec.planView).toMatchObject({ thinking: true, whileThinkingLabel: "背向拉开" });
    // the kite is one order to the cerebellum (a scored retreat along the most open sector), never a blind walk
    await until(() => adopted(bridge, "peel_retreat").length > 0, 1_500, "the retreat order");
    expect(bridge.called("walkTo")).toHaveLength(0);
    expect(bridge.called("doorToggle")).toHaveLength(0);

    // a new plan arrives: the body switches to it at once
    bridge.setZombies([]);
    exec.load(plan({ nodes: [{ action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 1_500, "the new plan to start");
  });
  test("shove_or_fight: the cerebellum clears the pocket while the thinking layer is called, not two shoves and a stand", async () => {
    const { bridge, exec, wakes, kills } = rig();
    arm(bridge); // the factory script fights an armed, healthy character; an unarmed one pulls away instead
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:shove_or_fight" } },
          { id: "n2", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 7, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", whileThinking: "shove_or_fight" });
    await until(() => kills.length > 0, 3_000, "the kill");
    expect(adopted(bridge, "clear_pocket")).toHaveLength(1);
    expect(bridge.zombieKills).toBe(1);
    expect(kills).toEqual(["solo"]);
  });
  test("close_nearest_door: the open door next to the character is pulled shut", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [frontDoor({ open: true, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:close_nearest_door" } },
          { id: "n2", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 3, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("doorToggle").length > 0, 1_500, "the door");
    expect(bridge.called("doorToggle")[0]!.args).toMatchObject({ objectKey: "door:front", op: "close", preferSide: "inside" });
  });

  test("climb_escape_window: the climbable window is the way out", async () => {
    const { bridge, exec, wakes } = rig();
    const window = door("window:side", "window", HOME.x, HOME.y - 1, { climbable: true });
    bridge.doorList = [window];
    bridge.windowDestinations.set("window:side", { x: HOME.x, y: HOME.y - 3, buildingId: 8 });
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:climb_escape_window" } },
          { id: "n2", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 4, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("climbWindow").length > 0, 2_000, "the climb");
    expect(bridge.called("climbWindow")[0]!.args).toBe("window:side");
  });

  test("hold_and_finish: the step that is nearly done is allowed to finish before the new plan is waited for", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.navMs = 250;
    exec.load(
      plan({
        nodes: [
          { id: "n1", label: "走回床边", action: { type: "move_to", x: HOME.x + 10, y: HOME.y }, on: { spotted: "ask_l2:hold_and_finish" } },
          { id: "n2", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 5, distance: 5, x: HOME.x + 5, y: HOME.y, targetsPlayer: true }]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "spotted", whileThinking: "hold_and_finish" });
    await until(() => exec.planView?.thinking === true, 2_000, "the plan to wait for a new one");
    // the walk was not cut: the character is standing on the target
    expect(bridge.player.x).toBe(HOME.x + 10);
    expect(bridge.player.y).toBe(HOME.y);
  });
});

describe("plan executor: the player-level actions", () => {
  test("a combat step is one clear_pocket order: the cerebellum fights, the step ends when nothing is left, and the hand goes back", async () => {
    const { bridge, exec, kills } = rig();
    bridge.setZombies([{ id: 11, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    exec.load(plan({ nodes: [{ action: { type: "combat", stance: "clear_pocket" }, label: "打倒它" }] }));
    await until(() => settled(exec), 4_000, "the fight");
    expect(adopted(bridge, "clear_pocket")).toHaveLength(1);
    expect(bridge.zombieKills).toBe(1);
    expect(kills).toEqual(["solo"]);
    expect(bridge.cerebellum.releases).toContain("fight_done");
  });
  test("with a weapon: the best carried melee weapon is put in the hands first (nothing near), then the cerebellum takes the fight", async () => {
    const { bridge, exec, kills } = rig();
    const crowbar = item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
    bridge.inventoryItems = [crowbar];
    bridge.setZombies([{ id: 12, distance: 7, x: HOME.x + 7, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    exec.load(plan({ nodes: [{ action: { type: "combat", stance: "clear_pocket" }, label: "拿撬棍解决" }] }));
    await until(() => settled(exec), 5_000, "the fight");
    expect(bridge.called("equipWeapon")[0]!.args).toBe(crowbar.id);
    const names = bridge.calls.map((call) => call.name);
    expect(names.indexOf("equipWeapon")).toBeLessThan(names.indexOf("ctlIntent"));
    expect(adopted(bridge, "clear_pocket")).toHaveLength(1);
    expect(kills).toEqual(["solo"]);
  });
  test("clothing: wearing something is the game's own menu entry, written as the #number the thinking layer saw", async () => {
    const { bridge, exec } = rig();
    const shirt = item(2, "Shirt", "Shirt", "Clothing", 0.2, { clothing: { bodyLocation: "Torso" } });
    bridge.inventoryItems = [shirt];
    const wear = wearMenu(shirt.id);
    bridge.interactMenus.set("item:2", [wear.entry]);
    bridge.interactEffects.set(wear.fn, () => {
      bridge.inventoryItems[0]!.equipped = true;
    });
    bridge.interactQueues.set(wear.fn, { type: "ISWearClothing", ms: 40 });
    exec.load(plan({ nodes: [{ action: { type: "interact", ref: "#1" } }] }, { interactions: wear.refs }));
    await until(() => settled(exec), 3_000, "the plan");
    expect(bridge.called("interactInvoke")[0]!.args).toMatchObject({ target: { kind: "item", itemId: 2 }, path: [1], expectFn: wear.fn });
    expect(bridge.called("wearItem")).toHaveLength(0); // not the old button
    expect(bridge.inventoryItems[0]!.equipped).toBe(true);
  });
  test("a door is locked from the inside, never from the street", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor({ insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    exec.load(plan({ nodes: [{ action: { type: "door", key: "door:front", op: "lock" }, label: "锁门" }] }));
    await until(() => settled(exec), 3_000, "the plan");
    expect(bridge.called("doorToggle")[0]!.args).toMatchObject({ objectKey: "door:front", op: "lock", preferSide: "inside" });
  });

  test("stop freezes the plan: the step is cut and nothing else is touched", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(plan({ nodes: [{ action: { type: "wait", seconds: 3 } }, { action: { type: "door", key: "door:front", op: "close" } }] }));
    await sleep(30);
    await exec.stop("paused");
    await sleep(60);
    expect(exec.planView).toBeNull();
    expect(bridge.called("doorToggle")).toHaveLength(0);
  });
});

describe("plan executor through the engine (single player)", () => {
  test("the engine walks a submitted plan and nothing else moves the character", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.doorList = [frontDoor()];
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0, planPollMs: 5 } });
    await engine.tick();
    const submitted = await engine.submitPlan({ title: "关门", nodes: [{ action: { type: "wait", seconds: 0.05 } }, { action: { type: "door", key: "door:front", op: "close" } }] });
    expect(submitted.ok).toBe(true);
    expect(engine.status().plan).toMatchObject({ title: "关门" });
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the door");
    await until(() => engine.planView()?.nodes.every((node) => node.state === "done") === true, 2_000, "the plan to run");
  });

  test("a plan that references a key the situation does not have is refused, and nothing starts", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0, planPollMs: 5 } });
    await engine.tick();
    bridge.doorList = [frontDoor()];
    const refused = await engine.submitPlan({ nodes: [{ action: { type: "door", key: "door:hallucinated", op: "open" } }] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.issues.join(" ")).toContain("door:hallucinated");
    await sleep(30);
    expect(engine.planView()).toBeNull();
    expect(bridge.called("doorToggle")).toHaveLength(0);
  });

  test("death freezes the plan: no step runs after the death is seen", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.doorList = [frontDoor()];
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0, planPollMs: 5 } });
    await engine.tick();
    expect((await engine.submitPlan({ nodes: [{ action: { type: "wait", seconds: 5 } }, { action: { type: "door", key: "door:front", op: "close" } }] })).ok).toBe(true);
    const realHealth = bridge.health.bind(bridge);
    bridge.health = async () => ({ ...(await realHealth()), playerDead: true });
    await engine.tick();
    expect(engine.status().dead).toBe(true);
    expect(engine.planView()).toBeNull();
    const before = bridge.calls.length;
    await sleep(60);
    await engine.tick();
    expect(bridge.calls.slice(before).filter((call) => ["walkTo", "doorToggle", "attack", "transferItem"].includes(call.name))).toHaveLength(0);
  });
});

describe("plan executor: why a step was refused", () => {
  test("a blocked bandage wakes the thinking layer with the reason, not just the label", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    exec.load(
      plan({
        title: "包一下",
        nodes: [{ id: "n1", label: "用布包扎右臂", action: { type: "bandage" } }],
      }),
    );
    await until(() => wakes.length > 0, 2_000, "the thinking layer to be woken");
    const note = wakes[0]!.note;
    expect(note).toContain("遇到“被挡住”");
    expect(note).toContain("没有能撕的棉质衣物或床单");
    expect(note).not.toContain("missing_supplies");
  });

  test("the bridge's own code never reaches the wake text", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "Head", bleeding: true }];
    bridge.inventoryItems = [item(31, "Sheet", "窗帘布", "clothing", 0.5)];
    exec.load(
      plan({
        title: "拿布止血",
        nodes: [{ id: "n1", label: "包扎右臂", action: { type: "bandage" } }],
      }),
    );
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.note).not.toMatch(/[a-z]+_[a-z]+/);
  });
});
describe("plan executor: an idle plan does not re-plan itself", () => {
  test("a plan that only waited ends quietly: no wake, no feed line", async () => {
    const { exec, wakes, notes } = rig();
    exec.load(plan({ title: "坐着等", nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05, sit: true } }] }));
    await until(() => exec.planView === null, 2_000, "the idle plan to end");
    await sleep(40);
    expect(wakes).toHaveLength(0);
    expect(notes).toHaveLength(0);
  });

  test("a plan that also did something still wakes the thinking layer", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(plan({ title: "关门", nodes: [{ action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.note).toContain("做完了");
  });
});
describe("plan executor: a lasting condition is woken for once", () => {
  test("the same bleeding does not cut the next plan and is not handed over twice", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ title: "坐着等", nodes: [{ id: "n1", action: { type: "wait", seconds: 0.3, sit: true } }] }));
    await sleep(20);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    await until(() => wakes.length === 1, 2_000, "the first bleeding wake");
    exec.load(plan({ title: "坐着等", nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05, sit: true } }] }));
    await until(() => exec.planView === null, 2_000, "the second plan to end on its own");
    await sleep(40);
    expect(wakes).toHaveLength(1);
  });

  test("a second part starting to bleed is news again", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ title: "坐着等", nodes: [{ id: "n1", action: { type: "wait", seconds: 0.3, sit: true } }] }));
    await sleep(20);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    await until(() => wakes.length === 1, 2_000, "the first bleeding wake");
    exec.load(plan({ title: "坐着等", nodes: [{ id: "n1", action: { type: "wait", seconds: 0.3, sit: true } }] }));
    await sleep(30);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }, { part: "Head", bleeding: true }];
    await until(() => wakes.length === 2, 2_000, "the new bleeding part");
    expect(wakes[1]!.note).toContain("身上在流血");
  });
});
describe("plan executor: a step that is the answer to a zombie is not cut by that zombie (soak-052-final)", () => {
  const hunters = (...distances: number[]) =>
    distances.map((distance, index) => ({ id: index + 1, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true }));

  test("a peel_retreat step runs although two zombies are on the character; no wake, no hand-over", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies(hunters(1.5, 1.9));
    exec.load(plan({ nodes: [{ id: "n1", label: "撤开", action: { type: "combat", stance: "peel_retreat" } }] }));
    await until(() => adopted(bridge, "peel_retreat").length > 0, 1_500, "the retreat order");
    await until(() => settled(exec), 3_000, "the retreat to finish");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
    expect(wakes[0]).toMatchObject({ event: "ok", source: "result", nodeId: "n1" });
  });
  test("a door step shut with a zombie spotted is finished, not handed over", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [frontDoor({ insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    bridge.setZombies(hunters(5));
    exec.load(plan({ nodes: [{ id: "n1", label: "关门", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => settled(exec), 3_000, "the door step");
    expect(bridge.called("doorToggle").map((call) => (call.args as { op: string }).op)).toEqual(["close"]);
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });

  test("a plan that routed the event to a later step on purpose still jumps there", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    bridge.cerebellum.peelMs = 800; // the retreat is still going when the zombie reaches the character
    bridge.setZombies(hunters(8));
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "combat", stance: "peel_retreat", distance: 30 }, on: { zombie_1: "n3" } },
          { id: "n2", action: { type: "door", key: "door:front", op: "open" } },
          { id: "n3", action: { type: "door", key: "door:front", op: "close" } },
        ],
      }),
    );
    await sleep(30);
    bridge.setZombies(hunters(1.5));
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the jump target");
    expect(bridge.called("doorToggle").map((call) => (call.args as { op: string }).op)).toEqual(["close"]);
    // the timed step gets the hand back first: the retreat order was released before the door was touched
    expect(bridge.cerebellum.releases.length).toBeGreaterThan(0);
  });
});

describe("plan executor: the kite goes on while the thinking layer is still answering (soak-052-final)", () => {
  test("a zombie that stays on the character's heels gets one retreat after another until the new plan arrives", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.peelLeavesZombies = false; // it keeps up with the character wherever the retreat goes
    exec.load(
      plan({
        default_while_thinking: "kite_away",
        nodes: [{ id: "n1", label: "等着", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:kite_away" } }],
      }),
    );
    await sleep(20);
    // a zombie that really keeps up: it stands 1.5 tiles behind the character wherever the retreat has taken it
    const chase = setInterval(() => bridge.setZombies([{ id: 1, distance: 1.5, x: bridge.player.x + 1.5, y: bridge.player.y, targetsPlayer: true, meleeReachable: true }]), 30);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => adopted(bridge, "peel_retreat").length >= 3, 2_500, "back-to-back retreats");
    // no round limit (a 4-round cap used to leave the character standing, bitten, when the model was slow): it keeps backing off while hunted
    await until(() => adopted(bridge, "peel_retreat").length >= 7, 6_000, "retreats past the old four-round stop");
    clearInterval(chase);
    bridge.setZombies([]);
    await sleep(500);
    const settledAt = adopted(bridge, "peel_retreat").length;
    await sleep(600);
    expect(adopted(bridge, "peel_retreat")).toHaveLength(settledAt); // nothing after it any more: the kite ends by itself
  }, 20_000);
  test("the new plan ends a kite that has no limit: the body goes with the new plan, not on running", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.peelLeavesZombies = false;
    exec.load(
      plan({
        default_while_thinking: "kite_away",
        nodes: [{ id: "n1", label: "等着", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:kite_away" } }],
      }),
    );
    await sleep(20);
    const chase = setInterval(() => bridge.setZombies([{ id: 1, distance: 1.5, x: bridge.player.x + 1.5, y: bridge.player.y, targetsPlayer: true, meleeReachable: true }]), 30);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => adopted(bridge, "peel_retreat").length >= 5, 5_000, "five retreats");
    clearInterval(chase);
    bridge.setZombies([{ id: 1, distance: 1.5, x: bridge.player.x + 1.5, y: bridge.player.y, targetsPlayer: true, meleeReachable: true }]); // still on its heels when the plan arrives
    exec.load(plan({ title: "新图", nodes: [{ id: "m1", label: "站着", action: { type: "wait", seconds: 5 } }] }));
    await sleep(100);
    const atLoad = adopted(bridge, "peel_retreat").length;
    await sleep(900);
    expect(adopted(bridge, "peel_retreat").length).toBeLessThanOrEqual(atLoad + 1);
    // and the timed step that replaced it does not run with the hand held
    expect(bridge.cerebellum.intent).toBeNull();
  }, 20_000);
  test("nothing is after the character any more: one retreat and then it waits", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(
      plan({
        default_while_thinking: "kite_away",
        nodes: [{ id: "n1", label: "等着", action: { type: "wait", seconds: 3 }, on: { zombie_1: "ask_l2:kite_away" } }],
      }),
    );
    await sleep(20);
    bridge.setZombies([{ id: 1, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => adopted(bridge, "peel_retreat").length >= 1, 1_500, "the first retreat");
    bridge.setZombies([]);
    await sleep(300);
    expect(adopted(bridge, "peel_retreat")).toHaveLength(1);
  });
});

describe("plan executor: hold_and_finish never holds a minutes-long step against a zombie that has arrived (soak-052-final)", () => {
  const holdAll = (seconds: number) =>
    plan({
      default_while_thinking: "hold_and_finish",
      nodes: [{ id: "n1", label: "坐着等外面散", action: { type: "wait", seconds, sit: true }, on: { spotted: "ask_l2:hold_and_finish", zombie_1: "ask_l2:hold_and_finish" } }],
    });

  test("a 200 s sit with zombie_1 on hold_and_finish is cut when a zombie reaches the character: the body fights, the model is woken", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(holdAll(200));
    await sleep(30);
    bridge.setZombies([{ id: 1, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    await sleep(120);
    expect(wakes).toHaveLength(0); // a zombie knocking from outside is still held
    bridge.setZombies([{ id: 1, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", whileThinking: "shove_or_fight", source: "live", nodeId: "n1" });
  });

  test("a step that is nearly done is still held: a short step keeps hold_and_finish", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [item(2, "Shirt", "Shirt", "Clothing", 0.2, { clothing: { bodyLocation: "Torso" } })];
    const wear = wearMenu(2);
    bridge.interactMenus.set("item:2", [wear.entry]);
    bridge.interactQueues.set(wear.fn, { type: "ISWearClothing", ms: 200 });
    exec.load(plan({ nodes: [{ id: "n1", label: "穿上衣", action: { type: "interact", ref: "#1" }, on: { zombie_1: "ask_l2:hold_and_finish" } }] }, { interactions: wear.refs }));
    await until(() => bridge.called("interactInvoke").length > 0, 1_500, "the shirt");
    bridge.setZombies([{ id: 1, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", whileThinking: "hold_and_finish" });
  });
});
