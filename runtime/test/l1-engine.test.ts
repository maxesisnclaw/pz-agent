import { describe, expect, test } from "bun:test";
import { DEFAULT_POLICY } from "../src/policy";
import { container, door, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const FAR = { x: HOME.x + 40, y: HOME.y };

function securedHouse(rig: ReturnType<typeof makeRig>) {
  rig.bridge.doorList = [
    door("door:front", "door", HOME.x + 2, HOME.y, { open: true, hasCurtain: false }),
    door("window:kitchen", "window", HOME.x - 2, HOME.y, { open: true, hasCurtain: true, curtainOpen: true }),
    door("door:inside", "door", HOME.x, HOME.y + 2, { open: true, exterior: false }),
  ];
}

describe("L0 curfew pre-emption", () => {
  test("when the curfew window starts, a running errand is cut short and the character is sent home and locked in — no L2 involved", async () => {
    const rig = makeRig();
    securedHouse(rig);
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.bridge.setHour(15);
    rig.bridge.walkMs = 600;
    await rig.engine.tick();
    // an L2 errand that keeps the character busy
    const started = await rig.engine.startTask("scavenge_nearby", async (ctx) => {
      await ctx.clock.sleep(5_000, ctx.signal);
      return { status: "done", summary: "never reached" };
    }, { origin: "l2" });
    expect(started.started).toBe(true);

    rig.bridge.walkMs = 15;
    rig.bridge.setHour(20.5); // curfew starts
    await rig.engine.tick();

    await until(() => rig.engine.status().lockedInSafehouse, 3_000, "shelter_and_lock to finish");
    const status = rig.engine.status();
    expect(status.recentTasks.map((task) => `${task.kind}:${task.status}`)).toEqual(expect.arrayContaining(["scavenge_nearby:aborted", "shelter_and_lock:done"]));
    expect(status.recentTasks.find((task) => task.kind === "shelter_and_lock")!.origin).toBe("l0");
    // the character finishes on the interior tile of the last opening it handled — anywhere inside, never outside
    expect(Math.hypot(rig.bridge.player.x - HOME.x, rig.bridge.player.y - HOME.y)).toBeLessThan(6);
    expect(rig.bridge.player.isOutside).toBe(false);
    // exterior openings closed, front door locked, curtain drawn; the interior door is none of its business
    const byKey = Object.fromEntries(rig.bridge.doorList.map((entry) => [entry.objectKey, entry]));
    expect(byKey["door:front"]).toMatchObject({ open: false, locked: true });
    expect(byKey["window:kitchen"]).toMatchObject({ open: false, curtainOpen: false });
    expect(byKey["door:inside"]!.open).toBe(true);
    // retreat walks must not be vetoed by the zombie guard they are escaping from
    expect(rig.bridge.called("walkTo").at(-1)!.args).toMatchObject({ minZombieClearance: 0 });
    // L2 is informed after the fact, but did not have to act
    expect(rig.events.peek().map((event) => event.kind)).toEqual(expect.arrayContaining(["L0", "L0"]));
  });

  test("curfew is enforced even while the way home is cooling down after a failure", async () => {
    const rig = makeRig();
    rig.bridge.setHour(21);
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.engine.ledger.fail("shelter");
    await rig.engine.startTask("scavenge_nearby", async (ctx) => {
      await ctx.clock.sleep(5_000, ctx.signal);
      return { status: "done", summary: "x" };
    }, { origin: "l2" });
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
    expect(rig.engine.status().recentTasks[0]).toMatchObject({ kind: "scavenge_nearby", status: "aborted" });
  });

  test("outside the curfew window nothing is forced", async () => {
    const rig = makeRig();
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.bridge.setHour(12);
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
    expect(rig.bridge.called("walkTo")).toHaveLength(0);
  });

  test("a policy update that moves the window over the current hour triggers the shelter on the next tick", async () => {
    const rig = makeRig();
    securedHouse(rig);
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.bridge.setHour(12);
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
    rig.policy.update({ curfew: [{ startHour: 10, endHour: 14, action: "shelter" }] });
    await rig.engine.tick();
    await until(() => rig.engine.status().lockedInSafehouse, 3_000, "shelter");
    expect(Math.hypot(rig.bridge.player.x - HOME.x, rig.bridge.player.y - HOME.y)).toBeLessThan(6);
  });

  test("a safehouse beyond the loaded map is never walked to: escalate, no movement", async () => {
    const rig = makeRig();
    rig.bridge.moveTo(HOME.x + 600, HOME.y);
    rig.bridge.setHour(22);
    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.length === 1, 3_000, "shelter attempt");
    expect(rig.bridge.called("walkTo")).toHaveLength(0);
    expect(rig.engine.status().recentTasks[0]!.status).toBe("escalate");
    expect(rig.events.peek().some((event) => event.kind === "TASK_ESCALATION" && event.text.includes("safehouse_too_far"))).toBe(true);
  });

  test("without a safehouse the curfew cannot be honoured: one escalation, no movement", async () => {
    const rig = makeRig({ safehouse: false });
    rig.bridge.setHour(22);
    await rig.engine.tick();
    await rig.engine.tick();
    expect(rig.events.peek().filter((event) => event.kind === "TASK_ESCALATION")).toHaveLength(1);
    expect(rig.bridge.called("walkTo")).toHaveLength(0);
  });
});

describe("L0 zombie reflex", () => {
  test("a zombie inside the warning distance aborts the errand and sends the character home", async () => {
    const rig = makeRig();
    securedHouse(rig);
    rig.bridge.moveTo(FAR.x, FAR.y);
    await rig.engine.tick();
    await rig.engine.startTask("scavenge_nearby", async (ctx) => {
      await ctx.clock.sleep(5_000, ctx.signal);
      return { status: "done", summary: "x" };
    }, { origin: "l2" });
    rig.bridge.setZombies([{ distance: 5, targetsPlayer: true }]);
    await rig.engine.tick();
    await until(() => rig.engine.status().lockedInSafehouse, 3_000, "retreat");
    expect(rig.engine.status().recentTasks.map((task) => task.kind)).toEqual(expect.arrayContaining(["scavenge_nearby", "shelter_and_lock"]));
  });

  test("with a zombie already inside the warning distance the doors are closed and locked first and the curtains are left alone", async () => {
    const rig = makeRig();
    securedHouse(rig);
    rig.bridge.setZombies([{ distance: 6, targetsPlayer: true }]);
    await rig.engine.tick();
    await until(() => rig.engine.status().lockedInSafehouse, 3_000, "retreat");
    const byKey = Object.fromEntries(rig.bridge.doorList.map((entry) => [entry.objectKey, entry]));
    expect(byKey["door:front"]).toMatchObject({ open: false, locked: true });
    expect(byKey["window:kitchen"]).toMatchObject({ open: false, curtainOpen: true });
    expect(rig.bridge.called("doorToggle").some((call) => (call.args as { op: string }).op === "curtain_toggle")).toBe(false);
  });

  test("a zombie that is only on another floor is ignored", async () => {
    const rig = makeRig();
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.bridge.setZombies([{ distance: 3, floor: 2 }]);
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
  });
});

describe("L0 needs chain and the cooldown ledger", () => {
  test("hunger eats the carried food first", async () => {
    const rig = makeRig();
    rig.bridge.player.hunger = 0.4;
    rig.bridge.inventoryItems = [item(1, "TinnedBeans", "Beans", "Food", 0.5, { food: { hungerChange: -0.3 } })];
    await rig.engine.tick();
    await until(() => rig.bridge.player.hunger < 0.2, 3_000, "eating");
    expect(rig.bridge.called("eat")).toHaveLength(1);
    expect(rig.bridge.called("transferItem")).toHaveLength(0);
  });

  test("with nothing carried it takes safe food from a base container, never the rotten one", async () => {
    const rig = makeRig();
    rig.bridge.player.hunger = 0.4;
    rig.bridge.containerList = [container("obj:fridge", "fridge", HOME.x + 1, HOME.y, 50, [item(10, "Chicken", "Rotten chicken", "Food", 1, { food: { hungerChange: -0.5, rotten: true } }), item(11, "Apple", "Apple", "Food", 0.2, { food: { hungerChange: -0.1 } })])];
    await rig.engine.tick();
    await until(() => rig.bridge.player.hunger < 0.35, 3_000, "eat from base");
    expect(rig.bridge.called("transferItem")[0]!.args).toMatchObject({ itemId: 11, from: "obj:fridge", to: "inventory" });
  });

  test("failures back off exponentially instead of looping, and are escalated once", async () => {
    const rig = makeRig();
    rig.bridge.player.hunger = 0.5; // nothing to eat anywhere
    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.length === 1, 3_000, "first attempt");
    const eatCalls = rig.bridge.called("eat").length;
    for (let i = 0; i < 5; i++) {
      await rig.engine.tick();
      await sleep(10);
    }
    expect(rig.bridge.called("eat").length).toBe(eatCalls); // cooling down: no retry storm
    expect(rig.engine.ledger.failures("needs:eat")).toBe(1);
    expect(rig.engine.ledger.ready("needs:eat")).toBe(false);
    // two more failures reach the escalation threshold exactly once
    rig.engine.ledger.fail("needs:eat");
    rig.engine.ledger.fail("needs:eat");
    expect(rig.engine.ledger.shouldEscalate("needs:eat", 3)).toBe(true);
    expect(rig.engine.ledger.shouldEscalate("needs:eat", 3)).toBe(false);
  });

  test("bleeding is bandaged with carried supplies", async () => {
    const rig = makeRig();
    rig.bridge.player.injuries = [{ part: "Hand_L", bleeding: true }];
    rig.bridge.inventoryItems = [item(5, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true } })];
    await rig.engine.tick();
    await until(() => rig.bridge.player.injuries[0]!.bandaged === true, 3_000, "bandage");
  });
});

describe("desperate red line", () => {
  test("badly hurt with a zombie on top of the character → automatic safe_logout", async () => {
    const rig = makeRig();
    rig.bridge.player.bodyHealth = 12;
    rig.bridge.setZombies([{ distance: 1.5, targetsPlayer: true }]);
    await rig.engine.tick();
    expect(rig.bridge.called("safeLogout")).toHaveLength(1);
    expect(rig.bridge.gameState).toBe("MainScreenState");
    expect(rig.events.peek().some((event) => event.kind === "L0" && event.text.includes("safe_logout"))).toBe(true);
  });

  test("low health alone, with a way out, is not desperate", async () => {
    const rig = makeRig();
    rig.bridge.player.bodyHealth = 12;
    await rig.engine.tick();
    expect(rig.bridge.called("safeLogout")).toHaveLength(0);
  });

  test("severe bleeding with a hunter in reach also counts — but only once body health has actually dropped", async () => {
    const rig = makeRig();
    rig.bridge.player.injuries = ["Hand_L", "Foot_R", "Torso_Upper"].map((part) => ({ part, bleeding: true }));
    rig.bridge.setZombies([{ distance: 2, targetsPlayer: true }]);
    await rig.engine.tick(); // three bleeding parts but 100 % body health: not desperate (yet)
    expect(rig.bridge.called("safeLogout")).toHaveLength(0);
    rig.bridge.player.bodyHealth = 55;
    await rig.engine.tick();
    expect(rig.bridge.called("safeLogout")).toHaveLength(1);
  });
});

describe("safe logout teardown", () => {
  test("the game still reports IngameState for seconds after a logout request: the engine stays logged out (standby title, no new-session reset)", async () => {
    const rig = makeRig();
    await rig.engine.tick();
    expect(rig.engine.status().online).toBe(true);
    rig.bridge.logoutTeardownMs = 600;
    const logout = rig.engine.safeLogout("control: owner");
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await rig.engine.tick();
      expect(rig.engine.status().loggedOut).toBe(true);
    }
    expect((await logout).finalState).toBe("MainScreenState");
    await rig.engine.tick();
    expect(rig.engine.status().loggedOut).toBe(true);
    expect(rig.engine.status().online).toBe(false);
  });
});

describe("pause / resume", () => {
  test("while paused the engine never touches the game, not even for a curfew", async () => {
    const rig = makeRig();
    rig.bridge.moveTo(FAR.x, FAR.y);
    rig.bridge.setHour(22);
    await rig.engine.pause();
    const before = rig.bridge.calls.length;
    await rig.engine.tick();
    await rig.engine.tick();
    expect(rig.bridge.calls.slice(before).filter((call) => ["walkTo", "doorToggle", "transferItem", "eat"].includes(call.name))).toHaveLength(0);
    const verdict = await rig.engine.submitIntent({ kind: "shelter_and_lock" });
    expect(verdict).toMatchObject({ accepted: false, reason: "paused" });
    rig.engine.resume();
    await rig.engine.tick();
    await until(() => rig.engine.status().task !== null || rig.engine.status().lockedInSafehouse, 2_000, "curfew after resume");
  });
});

describe("chat → events", () => {
  test("teammates' public chat is queued for L2; the first poll only skips history and own lines are ignored", async () => {
    const rig = makeRig();
    rig.bridge.say("阿狸", "old news");
    await rig.engine.tick(); // attaches at the current end of the chat log
    expect(rig.events.size).toBe(0);
    rig.bridge.say("阿狸", "有没有肉");
    rig.bridge.say("Test Survivor", "我自己说的");
    await rig.engine.tick();
    expect(rig.events.peek().map((event) => event.text)).toEqual(["阿狸: 有没有肉"]);
  });
});

test("DEFAULT_POLICY clearance default is a sane warning distance", () => {
  expect(DEFAULT_POLICY.minZombieClearance).toBeGreaterThan(0);
});
