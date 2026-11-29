import { describe, expect, test } from "bun:test";
import { deathFactsText } from "../src/daemon";
import { DagExecutor, isWeakWeapon, type PlanTail, type PlanWake } from "../src/dag-executor";
import type { DeathSnapshot } from "../src/generations";
import { compilePlan } from "../src/plan-dag";
import { door, FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw, undefined);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const tails: PlanTail[] = [];
  const kills: string[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake), onTail: (tail) => tails.push(tail), onKill: (kind) => kills.push(kind) });
  return { bridge, exec, wakes, tails, kills };
}

const settled = (exec: DagExecutor): boolean => {
  const view = exec.planView;
  return !view || view.nodes.every((node) => node.state === "done" || node.state === "skipped");
};
const stateOf = (exec: DagExecutor, id: string): string | undefined => exec.planView?.nodes.find((node) => node.id === id)?.state;
const frontDoor = () => door("door:front", "door", HOME.x + 1, HOME.y, {});

describe("spotted does not chain-skip the plan", () => {
  const chain = () =>
    plan({
      dmn: "stand_still",
      nodes: [
        { id: "n1", action: { type: "wait", seconds: 3 }, on: { spotted: "n3" } },
        { id: "n2", action: { type: "door", key: "door:front", op: "open" } },
        { id: "n3", action: { type: "wait", seconds: 0.5 }, on: { spotted: "n5" } },
        { id: "n4", action: { type: "door", key: "door:front", op: "close" } },
        { id: "n5", action: { type: "door", key: "door:front", op: "open" } },
      ],
    });

  test("the zombie that sent the plan to n3 does not send it on from n3 a millisecond later", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(chain());
    await sleep(30);
    bridge.setZombies([{ id: 1, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    await until(() => settled(exec), 4_000, "the plan");
    expect(stateOf(exec, "n2")).toBe("skipped"); // the one jump the zombie earned
    expect(stateOf(exec, "n3")).toBe("done");
    expect(stateOf(exec, "n4")).toBe("done"); // not skipped by the same zombie
    expect(bridge.called("doorToggle").map((call) => (call.args as { op: string }).op)).toEqual(["close", "open"]);
  });

  test("a zombie that was not there before does fire it again", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [frontDoor()];
    exec.load(
      plan({
        nodes: [
          { id: "n1", action: { type: "wait", seconds: 3 }, on: { spotted: "n3" } },
          { id: "n2", action: { type: "door", key: "door:front", op: "open" } },
          { id: "n3", action: { type: "wait", seconds: 5 }, on: { spotted: "n5" } },
          { id: "n4", action: { type: "door", key: "door:front", op: "close" } },
          { id: "n5", action: { type: "wait", seconds: 0.05 } },
        ],
      }),
    );
    await sleep(30);
    bridge.setZombies([{ id: 1, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    await until(() => stateOf(exec, "n3") === "current", 2_000, "n3");
    bridge.setZombies([
      { id: 1, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: true, meleeReachable: false },
      { id: 2, distance: 7, x: HOME.x + 7, y: HOME.y, targetsPlayer: true, meleeReachable: false },
    ]);
    await until(() => stateOf(exec, "n5") === "current" || stateOf(exec, "n5") === "done", 4_000, "n5");
    expect(stateOf(exec, "n4")).toBe("skipped");
    expect(bridge.called("doorToggle")).toHaveLength(0);
  });
});

describe("a short blade pushes first, stomps next, and is not cut mid-kill", () => {
  const knife = () => item(1, "SwissArmy", "瑞士军刀", "Weapon", 0.3, { weapon: { maxDamage: 0.4, minDamage: 0.2, maxRange: 0.9, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });

  test("weak weapon detection", () => {
    expect(isWeakWeapon({ equippedWeapon: null })).toBe(true);
    expect(isWeakWeapon({ equippedWeapon: { id: 1, name: "k", fullType: "k", maxDamage: 0.4, maxRange: 0.9, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } })).toBe(true);
    expect(isWeakWeapon({ equippedWeapon: { id: 2, name: "c", fullType: "c", maxDamage: 1.1, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } })).toBe(false);
  });

  test("a standing zombie is shoved down and stomped, the knife is never swung", async () => {
    const { bridge, exec, kills } = rig();
    bridge.inventoryItems = [knife()];
    bridge.setZombies([{ id: 5, distance: 0.8, x: HOME.x + 0.8, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 5_000, "the fight");
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
    expect(kills).toEqual(["solo"]);
  });

  test("the default budget is 16 blows: ten that land without a knock-down still end in the kill", async () => {
    const { bridge, exec, kills } = rig();
    bridge.inventoryItems = [knife()];
    bridge.setZombies([{ id: 6, distance: 2.6, x: HOME.x + 2.6, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    bridge.landingBlows = 10;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 8_000, "the fight");
    expect(kills).toEqual(["solo"]);
    const modes = bridge.attacks.map((attack) => attack.mode);
    expect(modes.slice(0, 4)).toEqual(["shove", "shove", "shove", "shove"]);
    expect(modes).toContain("melee"); // only after four shoves that did not take it down
    expect(modes.at(-1)).toBe("stomp");
  });

  test("a zombie that has just gone down is stomped even when the plan's swing budget is spent", async () => {
    const { bridge, exec, kills } = rig();
    const crowbar = item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
    bridge.inventoryItems = [crowbar];
    bridge.setZombies([{ id: 7, distance: 2.6, x: HOME.x + 2.6, y: HOME.y, targetsPlayer: true, meleeReachable: false }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "fight_nearest", maxSwings: 1 } }] }));
    await until(() => settled(exec), 5_000, "the fight");
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["melee", "stomp"]);
    expect(kills).toEqual(["solo"]);
  });
});

describe("the next plan is asked for while the last step runs", () => {
  const twoStep = () =>
    plan({
      nodes: [
        { id: "n1", action: { type: "door", key: "door:front", op: "open" } },
        { id: "n2", action: { type: "wait", seconds: 0.4, sit: true } },
      ],
    });
  const next = () => plan({ title: "接着", nodes: [{ id: "m1", action: { type: "door", key: "door:front", op: "close" } }] });

  test("the tail wake goes out once, a plan submitted then waits for the step and starts with no wake in between", async () => {
    const { bridge, exec, wakes, tails } = rig();
    bridge.doorList = [frontDoor()];
    expect(exec.queueAfter(next())).toBe(false); // nothing running yet
    exec.load(twoStep());
    await until(() => tails.length > 0, 2_000, "the tail wake");
    expect(tails).toHaveLength(1);
    expect(tails[0]).toMatchObject({ nodeId: "n2" });
    expect(exec.queueAfter(next())).toBe(true);
    await until(() => bridge.called("doorToggle").some((call) => (call.args as { op: string }).op === "close"), 3_000, "the queued plan");
    expect(exec.currentPlan?.title).toBe("接着");
    expect(wakes).toHaveLength(0); // the thinking layer was never asked twice
  });

  // a last step that does something (a walk) is served to the end; one that only waits is cut (see the wait test in dmn.test.ts)
  const walkTail = () =>
    plan({
      nodes: [
        { id: "n1", action: { type: "door", key: "door:front", op: "open" } },
        { id: "n2", action: { type: "move_to", x: HOME.x + 3, y: HOME.y } },
      ],
    });

  test("the running step is not cut by the queued plan", async () => {
    const { bridge, exec, tails } = rig();
    bridge.doorList = [frontDoor()];
    bridge.walkMs = 400;
    exec.load(walkTail());
    await until(() => tails.length > 0, 2_000, "the tail wake");
    const started = Date.now();
    exec.queueAfter(next());
    await until(() => bridge.called("doorToggle").some((call) => (call.args as { op: string }).op === "close"), 3_000, "the queued plan");
    expect(Date.now() - started).toBeGreaterThan(250); // the 0.4 s sit was served, not interrupted
  });

  test("a last step that ends on something else drops the queue and wakes the thinking layer", async () => {
    const { bridge, exec, wakes, tails } = rig();
    bridge.doorList = [frontDoor()];
    bridge.walkMs = 400;
    exec.load(walkTail());
    await until(() => tails.length > 0, 2_000, "the tail wake");
    expect(exec.queueAfter(next())).toBe(true);
    bridge.setZombies([{ id: 1, distance: 1.5, x: HOME.x + 1.5, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_1", nodeId: "n2" });
    await sleep(50);
    expect(exec.currentPlan?.title).not.toBe("接着");
    expect(bridge.called("doorToggle").filter((call) => (call.args as { op: string }).op === "close")).toHaveLength(0);
  });
  test("a plan that only waits has no tail", async () => {
    const { exec, tails } = rig();
    exec.load(plan({ nodes: [{ action: { type: "wait", seconds: 0.1 } }] }));
    await sleep(200);
    expect(tails).toHaveLength(0);
  });
});

describe("the autopsy is given the real last seconds", () => {
  const death = (): DeathSnapshot => ({
    generation: 3,
    saveName: null,
    aliveMs: 40_000,
    gameDays: 1,
    zombieKills: 1,
    clearedHouses: 0,
    storedItems: 0,
    cause: "倒下时 2 只僵尸在 4 格内（最近 0.5 米），身体 3%，流血 2 处",
    telemetry: Array.from({ length: 30 }, (_, index) => ({
      at: 100_000 + index * 1_000,
      x: 10,
      y: 12,
      z: 0,
      health: 1,
      bodyHealth: 100 - index * 3.3,
      zombies: index < 12 ? 0 : 2,
      task: null,
      nearest: Math.round((index < 12 ? 9 - index * 0.2 : 1.5 - (index - 12) * 0.05) * 100) / 100,
      bleeding: index < 20 ? 0 : 2,
      step: index < 12 ? "翻冰箱" : "打僵尸",
    })),
    actions: ["按图做事：翻冰箱"],
  });

  test("hit points come from bodyHealth (a full-health character is not '1%'), with seconds and distances", () => {
    const text = deathFactsText(death());
    expect(text).not.toContain("生命 1%");
    expect(text).toContain("存活：40 秒");
    expect(text).toContain("身体血量（0-100，100=满血）：窗口开始 100% → 倒下时 4%");
    expect(text).toContain("流血：窗口开始 0 处，倒下时 2 处，窗口内最多 2 处");
    expect(text).toContain("4 格内第一次出现在倒下前 17.0 秒");
    const lines = text.split("\n");
    const at = lines.findIndex((line) => line.startsWith("最后 10 条遥测"));
    const tail = lines.slice(at + 1, at + 11);
    expect(tail).toHaveLength(10);
    expect(tail[0]).toContain("T-9.0s");
    expect(tail.at(-1)).toContain("T-0.0s");
    expect(tail.at(-1)).toContain("最近僵尸 0.65 米");
    expect(tail.at(-1)).toContain("动作 打僵尸");
  });
});
