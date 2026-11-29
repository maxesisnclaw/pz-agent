import { describe, expect, test } from "bun:test";
import { assessCombat, bestMeleeWeapon, ENGAGE_RADIUS, MIN_ENDURANCE } from "../src/skills/combat";
import { rankBeds, shouldSleep } from "../src/skills/sleep";
import type { PlayerState } from "../src/bridge-types";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig } from "./harness";

const crowbar = item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } });
const wornHammer = item(2, "Hammer", "Hammer", "Weapon", 1, { weapon: { maxDamage: 1.2, minDamage: 0.5, maxRange: 1.1, condition: 1, conditionMax: 10, twoHanded: false, ranged: false } });
const pistol = item(3, "Pistol", "Pistol", "Weapon", 1, { weapon: { maxDamage: 1.5, minDamage: 1, maxRange: 12, condition: 10, conditionMax: 10, twoHanded: false, ranged: true } });

const player = (overrides: Partial<PlayerState> = {}): PlayerState => new FakeBridge(overrides).player;

/**
 * The pure library the plan executor builds on. The single-player reflexes that used to drive the body from these
 * (wound → shelter, 1–2 zombies → fight, tired → bed) are gone in Step 2A: a plan step (`fight_nearest`, `sleep`) asks
 * for the same thing explicitly, and `dag-executor.test.ts` covers the walk-through.
 */
describe("sleep helpers (single player only)", () => {
  test("a server character never sleeps, however tired", async () => {
    const rig = makeRig();
    rig.bridge.player.fatigue = 0.95;
    expect(shouldSleep(rig.bridge.player, rig.policy.get().safehouse)).toBe(false);
    await rig.engine.tick();
    expect(rig.bridge.called("beds")).toHaveLength(0);
    expect(rig.engine.status().task).toBeNull();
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

  test("the tired threshold the old reflex used is still the helper's", () => {
    expect(shouldSleep(player({ multiplayer: false, fatigue: 0.7 }), { name: "s", x: HOME.x, y: HOME.y, z: 0, radius: 6 })).toBe(false);
    expect(shouldSleep(player({ multiplayer: false, fatigue: 0.8 }), { name: "s", x: HOME.x, y: HOME.y, z: 0, radius: 6 })).toBe(true);
  });
});

describe("single-player melee helpers", () => {
  test("weapons are scored by damage weighted with the condition left; firearms and nearly broken ones are out", () => {
    expect(bestMeleeWeapon([pistol, wornHammer, crowbar])!.item.id).toBe(crowbar.id);
    expect(bestMeleeWeapon([pistol])).toBeNull();
    const axe = item(4, "Axe", "Axe", "Weapon", 3, { weapon: { maxDamage: 2, minDamage: 1, condition: 10, conditionMax: 10, twoHanded: true, ranged: false } });
    expect(bestMeleeWeapon([crowbar, axe])!.item.id).toBe(axe.id);
  });

  test("the engage boundaries: 1–2 zombies close, endurance, fatigue, health and a third one near", () => {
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
});
