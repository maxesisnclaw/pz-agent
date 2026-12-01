import { describe, expect, test } from "bun:test";
import { BodyLink, fuseKindOf } from "../src/body";
import { BANDAGE_REACH_RADIUS, BANDAGE_SAFE_RADIUS, DagExecutor, type PlanWake } from "../src/dag-executor";
import { compilePlan } from "../src/plan-dag";
import { FakeCerebellum } from "./fake-cerebellum";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";

/**
 * soak-v2-final (70 min, bridge 0.7.0 at 1811f44): the last three fatal defects, runtime side.
 *  - gen 30 (07:00:56): a navigation order walked 12 s with a bitten neck (3.7 hp/s) and nothing ended it;
 *  - gen 32 (07:19:01): bandage_now deferred four times "because a zombie stood at hand", a new plan went straight to lure_to_fence bleeding;
 *  - gen 31 (07:13:23): a head order walked into seven zombies (the bridge's guard ends such a walk as blocked_by_zombies).
 */
const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};
function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake) });
  return { bridge, exec, wakes };
}
const bleeding = [{ part: "Neck", bleeding: true }];
const dressing = () => item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });
const hunter = (id: number, distance: number) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true });
const stances = (bridge: FakeBridge) => bridge.cerebellum.adopted.map((order) => order.stance);

describe("the body: a retreat is never the victim of a fuse", () => {
  test("a peel_retreat whose combat state still carries the bleeding fuse ends as peeled (gen 32: four kites in one second, none got far)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.cerebellum.stickyFuse = "bleeding";
    const link = new BodyLink(bridge, { timing: { ttlMs: 400, renewMs: 40, pollMs: 5, pendingMs: 600 } });
    const end = await link.run({ kind: "combat", stance: "peel_retreat", params: { distance: 25 } }, new AbortController().signal, { deadlineMs: 3_000 });
    expect(end.kind).toBe("peeled");
  });

  test("...but a retreat that is trapped indoors is still told to the plan; and a fight order's bleeding fuse is still a fuse", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.cerebellum.stickyFuse = "trapped_indoors";
    const link = new BodyLink(bridge, { timing: { ttlMs: 400, renewMs: 40, pollMs: 5, pendingMs: 600 } });
    const end = await link.run({ kind: "combat", stance: "peel_retreat", params: {} }, new AbortController().signal, { deadlineMs: 3_000 });
    expect(end).toMatchObject({ kind: "fuse", fuse: "trapped" });
    expect(fuseKindOf("bleeding")).toBe("bleeding");
    expect(fuseKindOf("no_progress")).toBe("stalled");
    expect(fuseKindOf("too_many:3")).toBe("crowd");
  });
});

describe("a walk the cerebellum's guard ended", () => {
  test("bleed_new: the plan hears `bleeding`, the wound is dressed on the spot, the walk is not resumed blindly (gen 30: 12 s into a house with 3.7 hp/s going out)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "bleed_new", ms: 40 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "4151" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    // the guard's own word reaches the plan as the event, whether or not the live look has seen the wound yet
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "bandage_now", source: "result" });
    expect(wakes[0]!.note).toContain("流血");
    expect(wakes[0]!.note).toContain("没有顶着流血接着走");
  });

  test("...and with the wound really there the dressing follows at once", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "bleed_new", ms: 40 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "4151" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "bandage_now" });
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 2_000, "the wound dressed");
    expect(bridge.called("walkTo")).toHaveLength(0);
  });

  test("blocked_by_zombies: three live zombies ahead make it zombie_2plus (a sprint away), one makes it zombie_1; never a plain `blocked`", async () => {
    for (const [count, event] of [[3, "zombie_2plus"], [1, "zombie_1"]] as const) {
      const { bridge, exec, wakes } = rig();
      bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "blocked_by_zombies", ms: 40 });
      // beyond the live look (9 tiles), inside the cerebellum's pocket (12): only the step's own result can tell the plan
      bridge.setZombies(Array.from({ length: count }, (_, index) => hunter(20 + index, 10 + index * 0.4)));
      exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 12 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
      await until(() => wakes.length > 0, 2_000, "the wake");
      expect(wakes[0]!.event).toBe(event);
      expect(wakes[0]!.note).toContain("僵尸");
      exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05 } }] }));
    }
  });
});

describe("bleeding with a dressing: pull away first, then dress every wound (gen 32)", () => {
  const waitPlan = (exits: Record<string, string> = { bleeding: "ask_l2:bandage_now", zombie_1: "ask_l2:bandage_now" }) =>
    plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: exits }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] });

  test("a hunter 5 tiles away (old rule: dressed at once, the dressing gets bitten) is pulled away from first; the dressing comes only after the retreat", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    exec.load(waitPlan());
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 5)]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => stances(bridge).includes("peel_retreat"), 1_500, "the retreat");
    expect(bridge.called("bandage")).toHaveLength(0);
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing after the retreat");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 1_500, "the wound dressed");
    expect(stances(bridge)[0]).toBe("peel_retreat");
  });

  test("the real bridge says meleeReachable false for a hunter 6 tiles off (it is the weapon's reach): the hunter is still pulled away from before the dressing", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    exec.load(waitPlan());
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([{ id: 9, distance: 6, targetsPlayer: true, meleeReachable: false }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => stances(bridge).includes("peel_retreat"), 1_500, "the retreat");
    expect(bridge.called("bandage")).toHaveLength(0);
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing after the retreat");
    expect(stances(bridge)[0]).toBe("peel_retreat");
  });

  test("a hunter at 8 tiles is beyond the safe distance: the wound is dressed first, then the body backs off for as long as it hunts", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.peelLeavesZombies = false;
    exec.load(waitPlan({ bleeding: "ask_l2:bandage_now" }));
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([{ id: 9, distance: BANDAGE_SAFE_RADIUS + 1, targetsPlayer: true, meleeReachable: true }]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 1_500, "the wound dressed");
    await until(() => stances(bridge).filter((stance) => stance === "peel_retreat").length >= 2, 3_000, "the body backing off after the dressing");
  });

  test("hunters that keep up at 5 tiles through three retreats no longer hold the dressing back (a dressing at 5 tiles beats bleeding out)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.peelLeavesZombies = false;
    bridge.cerebellum.keepUpDistance = BANDAGE_REACH_RADIUS + 2.5;
    exec.load(waitPlan());
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 5)]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("bandage").length > 0, 5_000, "the dressing after three retreats");
    expect(stances(bridge).filter((stance) => stance === "peel_retreat").length).toBeGreaterThanOrEqual(3);
  });

  test("hunters on the character's heels (1.5 tiles) through every retreat: no dressing at their feet, the body keeps pulling away", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.peelLeavesZombies = false;
    exec.load(waitPlan());
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 1.3)]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => stances(bridge).filter((stance) => stance === "peel_retreat").length >= 5, 4_000, "the body backing off again and again");
    expect(bridge.called("bandage")).toHaveLength(0);
  });

  test("a retreat whose fuse flag stays set does not make the kite round end at once (gen 32: four deferrals in one second)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.stickyFuse = "bleeding";
    exec.load(waitPlan());
    await sleep(20);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 4)]);
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("bandage").length > 0, 2_500, "the dressing");
    expect(bridge.cerebellum.eventTypes().filter((type) => type === "peeled").length).toBeGreaterThanOrEqual(1);
  });
});

describe("a fight order never starts on a bleeding character that can stop the blood first", () => {
  const fightPlan = (stance = "clear_pocket") => plan({ nodes: [{ id: "n1", action: { type: "combat", stance }, on: { ok: "n2" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] });

  test("bleeding + a dressing in the pack + a hunter 6 tiles off: the 4 Hz script pre-empts the plan's clear_pocket — retreat, then the dressing — and the model is woken with the wound", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 6)]);
    exec.load(fightPlan());
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", source: "live", nodeId: "n1" });
    await until(() => bridge.called("bandage").length > 0, 4_000, "the dressing");
    expect(stances(bridge)[0]).toBe("peel_retreat");
    expect(stances(bridge)).not.toContain("clear_pocket"); // the fight never started on a bleeding character
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 2_000, "the wound dressed");
    expect(JSON.stringify(exec.planView)).not.toContain("undefined");
  });

  test("lure_to_fence is held back the same way", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 6)]);
    bridge.cerebellum.fenceData = [FakeCerebellum.fence(HOME.x + 3, HOME.y, { side: "N", suggestedStand: "S1", distance: 3 })];
    exec.load(fightPlan("lure_to_fence"));
    await until(() => bridge.called("bandage").length > 0, 4_000, "the dressing");
    expect(wakes[0]).toMatchObject({ event: "bleeding", source: "live" });
    expect(stances(bridge)[0]).toBe("peel_retreat");
    expect(stances(bridge)).not.toContain("lure_to_fence");
  });

  test("bleeding with nothing to dress with: the script pulls away instead of fighting; a retreat is never held back; nothing bleeding: the fight goes ahead", async () => {
    const a = rig();
    a.bridge.player.injuries = bleeding;
    a.bridge.setZombies([hunter(9, 6)]);
    a.exec.load(fightPlan());
    await until(() => stances(a.bridge).length > 0, 2_000, "the order");
    // 2026-12-01 14:16: with nothing to dress with a fight order met the bridge's bleeding fuse again and again, so the script pulls away instead
    expect(stances(a.bridge)[0]).toBe("peel_retreat");
    expect(stances(a.bridge)).not.toContain("clear_pocket");
    expect(a.bridge.called("bandage")).toHaveLength(0);

    const b = rig();
    b.bridge.inventoryItems = [dressing()];
    b.bridge.player.injuries = bleeding;
    b.bridge.setZombies([hunter(9, 6)]);
    b.exec.load(fightPlan("peel_retreat"));
    await until(() => stances(b.bridge).length > 0, 2_000, "the order");
    expect(stances(b.bridge)[0]).toBe("peel_retreat");
    expect(b.bridge.called("bandage")).toHaveLength(0);

    const c = rig();
    c.bridge.inventoryItems = [dressing()];
    c.bridge.setZombies([hunter(9, 6)]);
    c.exec.load(fightPlan());
    await until(() => stances(c.bridge).length > 0, 2_000, "the order");
    expect(stances(c.bridge)[0]).toBe("clear_pocket");
  });
});

describe("a wound that opens while the body waits for the plan", () => {
  test("the wait for the model is not a blind one for a bleeding character with a dressing: it is dressed, not left to bleed for the model's 10-20 s", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "no_entrance", ms: 20 });
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "4151" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 2_000, "the blocked wake");
    expect(wakes[0]!.event).toBe("blocked");
    await sleep(150);
    expect(bridge.called("bandage")).toHaveLength(0);
    // the wake has been answered with a stand-still; no new plan has come. Now a bite on the way:
    bridge.player.injuries = bleeding;
    await until(() => bridge.called("bandage").length > 0, 3_000, "the dressing in the gap");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 2_000, "the wound dressed");
  });

  test("...and with a hunter 5 tiles off it pulls away first, then dresses", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "no_entrance", ms: 20 });
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "4151" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 2_000, "the blocked wake");
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 5)]);
    await until(() => bridge.called("bandage").length > 0, 4_000, "the dressing in the gap");
    expect(stances(bridge)).toContain("peel_retreat");
    expect(stances(bridge).indexOf("peel_retreat")).toBeGreaterThanOrEqual(0);
  });
});

describe("a fight that takes nothing off the pocket is reported, not swung on for 45 s (soak-v2-final 06:53:29 / 07:00:09)", () => {
  test("the cerebellum's no_progress fuse reaches the plan as a blocked step with a note that says what happened", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(9, 1.2)]);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => bridge.cerebellum.intent?.kind === "combat", 1_500, "the fight");
    bridge.cerebellum.triggerFuse("no_progress");
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("停手脱战");
  });
});
