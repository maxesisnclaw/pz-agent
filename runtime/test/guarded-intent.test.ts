import { describe, expect, test } from "bun:test";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

describe("Guarded Intent: L1 re-validates L2's order against the live /state", () => {
  test("a zombie that appeared after L2 looked is a refusal that carries the fresh scene", async () => {
    const rig = makeRig();
    rig.bridge.containerList = [container("obj:shelf", "metal_shelves", HOME.x + 3, HOME.y, 50, [item(1, "Hammer", "Hammer", "Weapon", 1)])];
    await rig.engine.tick();
    const viewSeq = rig.engine.stateSeq; // what L2 saw when it decided
    rig.bridge.setZombies([{ distance: 5, targetsPlayer: true }]); // ...and then the world moved on
    const verdict = await rig.engine.submitIntent({ kind: "scavenge_nearby" }, { basedOnSeq: viewSeq });
    expect(verdict.accepted).toBe(false);
    if (verdict.accepted) return;
    expect(verdict.reason).toBe("zombie_near");
    expect(verdict.liveState!.zombies.nearest[0]).toMatchObject({ d: 5, hunting: true });
    expect(verdict.staleBy).toBeGreaterThan(0);
    expect(rig.engine.status().task).toBeNull();
    expect(rig.bridge.called("walkTo")).toHaveLength(0);
  });

  test("during the curfew an errand is refused on the spot", async () => {
    const rig = makeRig();
    rig.bridge.setHour(21);
    const verdict = await rig.engine.submitIntent({ kind: "scavenge_nearby" });
    expect(verdict).toMatchObject({ accepted: false, reason: "curfew" });
    if (!verdict.accepted) expect(verdict.liveState!.curfew).toBe("20-6");
  });

  test("a radius beyond the policy is refused, and so is an errand started too far from the safehouse", async () => {
    const rig = makeRig({ policyPatch: { scavengeRadius: 20 } });
    expect(await rig.engine.submitIntent({ kind: "scavenge_nearby", radius: 50 })).toMatchObject({ accepted: false, reason: "radius_exceeds_policy" });
    rig.bridge.moveTo(HOME.x + 60, HOME.y);
    expect(await rig.engine.submitIntent({ kind: "scavenge_nearby" })).toMatchObject({ accepted: false, reason: "out_of_radius" });
  });

  test("without a safehouse scavenging is refused, escape is also unavailable", async () => {
    const rig = makeRig({ safehouse: false });
    expect(await rig.engine.submitIntent({ kind: "scavenge_nearby" })).toMatchObject({ accepted: false, reason: "no_safehouse" });
    expect(await rig.engine.submitIntent({ kind: "shelter_and_lock" })).toMatchObject({ accepted: false, reason: "no_safehouse" });
  });

  test("a safe order passes the ticket and starts a task; a second order while it runs is refused with the running task", async () => {
    const rig = makeRig();
    rig.bridge.containerList = [container("obj:shelf", "metal_shelves", HOME.x + 3, HOME.y, 50, [item(1, "Hammer", "Hammer", "Weapon", 1)])];
    const first = await rig.engine.submitIntent({ kind: "scavenge_nearby", thenUnload: false });
    expect(first.accepted).toBe(true);
    const second = await rig.engine.submitIntent({ kind: "read_book" });
    expect(second).toMatchObject({ accepted: false, reason: "task_running" });
    if (!second.accepted) expect(second.currentTask!.kind).toBe("scavenge_nearby");
    await until(() => rig.engine.status().task === null, 3_000, "scavenge to finish");
  });

  test("escape and housekeeping are never refused for safety reasons", async () => {
    const rig = makeRig();
    rig.bridge.setHour(23);
    rig.bridge.setZombies([{ distance: 2, targetsPlayer: true }]);
    expect((await rig.engine.submitIntent({ kind: "shelter_and_lock" })).accepted).toBe(true);
    await until(() => rig.engine.status().task === null, 3_000, "shelter");
    expect((await rig.engine.submitIntent({ kind: "maintain_needs" })).accepted).toBe(true);
  });

  test("reading is refused with zombies near and unloading is refused outside the safehouse in curfew", async () => {
    const rig = makeRig();
    rig.bridge.setZombies([{ distance: 4 }]);
    expect(await rig.engine.submitIntent({ kind: "read_book" })).toMatchObject({ accepted: false, reason: "zombie_near" });
    rig.bridge.setZombies([]);
    rig.bridge.setHour(22);
    rig.bridge.moveTo(HOME.x + 30, HOME.y);
    expect(await rig.engine.submitIntent({ kind: "unload_to_base" })).toMatchObject({ accepted: false, reason: "curfew" });
  });
});
