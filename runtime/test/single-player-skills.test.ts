import { describe, expect, test } from "bun:test";
import { assessCombat, bestMeleeWeapon, ENGAGE_RADIUS, MIN_ENDURANCE } from "../src/skills/combat";
import { AWAKE_FATIGUE, rankBeds, SLEEP_FATIGUE, shouldSleep } from "../src/skills/sleep";
import type { PlayerState } from "../src/bridge-types";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

const crowbar = item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
const wornHammer = item(2, "Hammer", "Hammer", "Weapon", 1, { weapon: { maxDamage: 1.2, minDamage: 0.5, maxRange: 1.1, condition: 1, conditionMax: 10, twoHanded: false, ranged: false } });
const pistol = item(3, "Pistol", "Pistol", "Weapon", 1, { weapon: { maxDamage: 1.5, minDamage: 1, maxRange: 12, condition: 10, conditionMax: 10, twoHanded: false, ranged: true } });

const player = (overrides: Partial<PlayerState> = {}): PlayerState => new FakeBridge(overrides).player;

describe("sleep skill (single player only)", () => {
  test("multiplayer never starts it, however tired the character is", async () => {
    const rig = makeRig();
    rig.bridge.player.fatigue = 0.95;
    expect(shouldSleep(rig.bridge.player, rig.policy.get().safehouse)).toBe(false);
    await rig.engine.tick();
    expect(rig.bridge.called("beds")).toHaveLength(0);
    expect(rig.engine.status().task).toBeNull();
  });

  test("a tired single-player character goes home, shuts the house and sleeps in the indoor bed", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.fatigue = 0.9;
    rig.bridge.doorList = [
      { objectKey: "door:front", type: "door", class: "IsoDoor", x: HOME.x + 2, y: HOME.y, z: 0, north: false, open: true, locked: false, barricaded: false, exterior: true, hasCurtain: false, curtainOpen: false, distance: 2 },
    ];
    rig.bridge.addBed("bed:out", "badBed", HOME.x + 30, HOME.y, { inside: false });
    rig.bridge.addBed("bed:in", "goodBed", HOME.x + 1, HOME.y);

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "sleep" && task.status !== "running"), 5_000, "the sleep task to finish");

    const task = rig.engine.status().recentTasks.find((entry) => entry.kind === "sleep")!;
    expect(task.status).toBe("done");
    // the outdoor bed was not chosen, and the front door was shut before lying down
    expect(rig.bridge.called("sleep")[0]!.args).toBe("bed:in");
    expect(rig.bridge.called("doorToggle").map((call) => (call.args as { op: string }).op)).toContain("close");
    expect(rig.bridge.player.isAsleep).toBe(true);
    expect(rig.bridge.player.fatigue).toBeLessThanOrEqual(AWAKE_FATIGUE);
    expect(rig.engine.status().task).toBeNull();
  });

  test("a zombie coming close wakes the character and cuts the night short", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.fatigue = 0.9;
    rig.bridge.sleepFatigueAfter = 0.9; // still tired, so the night would go on
    rig.bridge.addBed("bed:in", "averageBed", HOME.x + 1, HOME.y);

    await rig.engine.tick();
    await until(() => rig.bridge.player.isAsleep === true, 3_000, "the character to fall asleep");
    rig.bridge.setZombies([{ id: 7, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true }]);
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "sleep"), 5_000, "the sleep task to end");

    const task = rig.engine.status().recentTasks.find((entry) => entry.kind === "sleep")!;
    expect(task.status).toBe("aborted");
    expect(task.summary).toContain("woken by a zombie");
    expect(rig.bridge.called("stop").length).toBeGreaterThan(0);
  });

  test("beds are ranked indoors first, then by quality, then by distance", () => {
    const safehouse = { name: "safehouse", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingDefId: "11" };
    const beds = [
      { objectKey: "far", name: "far", x: HOME.x + 4, y: HOME.y, z: 0, bedType: "goodBed", inside: true, buildingDefId: "11", distance: 4 },
      { objectKey: "close", name: "close", x: HOME.x + 1, y: HOME.y, z: 0, bedType: "badBed", inside: true, buildingDefId: "11", distance: 1 },
      { objectKey: "outside", name: "outside", x: HOME.x, y: HOME.y, z: 0, bedType: "goodBed", inside: false, buildingDefId: null, distance: 0 },
      { objectKey: "other-house", name: "other", x: HOME.x + 2, y: HOME.y, z: 0, bedType: "goodBed", inside: true, buildingDefId: "12", distance: 2 },
    ];
    // the safehouse's own building wins, then the better bed type, then the closer one
    expect(rankBeds(beds, safehouse).map((bed) => bed.objectKey)).toEqual(["far", "close", "other-house"]);
  });

  test("the thresholds are the ones the engine uses", () => {
    expect(SLEEP_FATIGUE).toBe(0.75);
    expect(shouldSleep(player({ multiplayer: false, fatigue: 0.7 }), { name: "s", x: HOME.x, y: HOME.y, z: 0, radius: 6 })).toBe(false);
    expect(shouldSleep(player({ multiplayer: false, fatigue: 0.8 }), { name: "s", x: HOME.x, y: HOME.y, z: 0, radius: 6 })).toBe(true);
  });
});

describe("single-player melee", () => {
  test("weapons are scored by damage weighted with the condition left; firearms and nearly broken ones are out", () => {
    expect(bestMeleeWeapon([pistol, wornHammer, crowbar])!.item.id).toBe(crowbar.id);
    expect(bestMeleeWeapon([pistol])).toBeNull();
    const axe = item(4, "Axe", "Axe", "Weapon", 3, { weapon: { maxDamage: 2, minDamage: 1, condition: 10, conditionMax: 10, twoHanded: true, ranged: false } });
    expect(bestMeleeWeapon([crowbar, axe])!.item.id).toBe(axe.id);
  });

  test("the boundaries: 1–2 zombies close, endurance, fatigue, health and a third one near", () => {
    const base = { multiplayer: false, z: 0, endurance: 0.9, fatigue: 0.2, bodyHealth: 100 };
    const one = player({ ...base, nearestZombies: [{ id: 1, distance: 2, x: 1, y: 0, floor: 0, targetsPlayer: true }] });
    expect(assessCombat(one)).toMatchObject({ engage: true, reason: null });
    const two = player({ ...base, nearestZombies: [...one.nearestZombies, { id: 2, distance: 2.5, x: 1, y: 1, floor: 0, targetsPlayer: true }] });
    expect(assessCombat(two).engage).toBe(true);
    const three = player({ ...base, nearestZombies: [...two.nearestZombies, { id: 3, distance: 2.8, x: 2, y: 1, floor: 0, targetsPlayer: true }] });
    expect(assessCombat(three)).toMatchObject({ engage: false, reason: "too_many" });
    const thirdNear = player({ ...base, nearestZombies: [...two.nearestZombies, { id: 4, distance: 8, x: 8, y: 0, floor: 0, targetsPlayer: false }] });
    expect(assessCombat(thirdNear)).toMatchObject({ engage: false, reason: "third_zombie_near" });
    expect(assessCombat(player({ ...base, endurance: MIN_ENDURANCE - 0.01, nearestZombies: one.nearestZombies })).reason).toBe("endurance");
    expect(assessCombat(player({ ...base, fatigue: 0.9, nearestZombies: one.nearestZombies })).reason).toBe("fatigue");
    expect(assessCombat(player({ ...base, bodyHealth: 30, nearestZombies: one.nearestZombies })).reason).toBe("hurt");
    expect(assessCombat(player({ ...base, multiplayer: true, nearestZombies: one.nearestZombies })).reason).toBe("multiplayer");
    expect(ENGAGE_RADIUS).toBe(3);
  });

  test("one or two zombies are fought with the best carried weapon and the kill lands in soloKills", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.endurance = 0.9;
    rig.bridge.inventoryItems = [pistol, crowbar];
    rig.bridge.setZombies([{ id: 100, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true }]);

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 8_000, "the fight to finish");

    const task = rig.engine.status().recentTasks.find((entry) => entry.kind === "fight")!;
    expect(task.status).toBe("done");
    expect(task.summary).toContain("killed 1 zombie");
    // the crowbar, not the pistol
    expect(rig.bridge.called("equipWeapon")[0]!.args).toBe(crowbar.id);
    // two tiles is outside any reach, so the character walks in first; the first swing knocks the zombie down and the
    // next one, standing over it closer than 0.6 tiles, is the stomp
    expect(rig.bridge.called("walkTo")).toHaveLength(1);
    expect(rig.bridge.attacks.map((attack) => attack.mode)).toEqual(["melee", "stomp"]);
    expect(rig.engine.shift.summary().kills).toEqual({ total: 1, solo: 1, crowded: 0 });
  });

  test("the fight walks inside the hands' own reach, not to a fixed 1.6 tiles", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.endurance = 0.9;
    // bare hands: Base.BareHands reaches 1.1 tiles, so the walk has to stop inside that
    rig.bridge.setZombies([{ id: 101, distance: 2.6, x: HOME.x + 2.6, y: HOME.y, targetsPlayer: true }]);

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 8_000, "the fight to finish");

    const walk = rig.bridge.called("walkTo")[0]!.args as { arrivalRadius?: number };
    expect(walk.arrivalRadius).toBeLessThanOrEqual(1.1);
    expect(rig.bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
    expect(rig.engine.status().recentTasks.find((entry) => entry.kind === "fight")!.status).toBe("done");
  });

  test("a knocked-down zombie shoved out of stomp range is stepped to, not whiffed at", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.endurance = 0.9;
    rig.bridge.setZombies([{ id: 102, distance: 1, x: HOME.x + 1, y: HOME.y, targetsPlayer: true }]);
    let pushed = false;
    rig.bridge.onAttack = () => {
      if (pushed) return;
      pushed = true;
      // the shove knocks it down and pushes it to 1.2 tiles, outside the 0.6 a stomp needs
      rig.bridge.setZombies([{ id: 102, distance: 1.2, x: HOME.x + 1.2, y: HOME.y, targetsPlayer: true, knockedDown: true }]);
    };

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 8_000, "the fight to finish");

    // the shove, then a walk back in and the stomp — never a swing thrown at 1.2 tiles
    expect(rig.bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
    expect(rig.bridge.called("walkTo").length).toBeGreaterThanOrEqual(2);
    expect(rig.engine.status().recentTasks.find((entry) => entry.kind === "fight")!.status).toBe("done");
  });

  test("a third zombie arriving mid-fight ends it: the character breaks off and retreats", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.endurance = 0.9;
    rig.bridge.inventoryItems = [crowbar];
    rig.bridge.setZombies([{ id: 200, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true }]);
    rig.bridge.onAttack = () => {
      rig.bridge.onAttack = null;
      rig.bridge.setZombies([
        { id: 200, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, knockedDown: true },
        { id: 201, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: true },
        { id: 202, distance: 7, x: HOME.x + 7, y: HOME.y, targetsPlayer: false },
      ]);
    };

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 8_000, "the fight to end");

    const task = rig.engine.status().recentTasks.find((entry) => entry.kind === "fight")!;
    expect(task.status).toBe("aborted");
    expect(task.summary).toContain("broke off (third_zombie_near)");
    expect(rig.bridge.attacks).toHaveLength(1);
    expect(rig.engine.shift.summary().kills.total).toBe(0);
  });

  test("tired or low on endurance, it does not fight at all", async () => {
    const rig = makeRig();
    rig.bridge.player.multiplayer = false;
    rig.bridge.player.endurance = 0.3;
    rig.bridge.inventoryItems = [crowbar];
    rig.bridge.setZombies([{ id: 300, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true }]);

    await rig.engine.tick();
    await until(() => rig.engine.status().task !== null, 3_000, "a task to start");
    expect(rig.bridge.called("attack")).toHaveLength(0);
    expect(rig.engine.status().recentTasks.every((task) => task.kind !== "fight")).toBe(true);
  });
});
