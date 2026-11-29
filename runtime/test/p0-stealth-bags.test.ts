import { describe, expect, test } from "bun:test";
import { PolicyStore, type Policy } from "../src/policy";
import { bestBagOffered, bodySlot, isBackBag, isBetterBag, shouldEquip } from "../src/skills/bags";
import { BAG_CAPACITY_MARGIN, BAG_REDUCTION_MARGIN } from "../src/skills/bags";
import { SNEAK_MAX_DISTANCE, SNEAK_MAX_FATIGUE, SNEAK_MIN_DISTANCE, SNEAK_MIN_ENDURANCE, sneakDecision } from "../src/sneak";
import type { PlayerState } from "../src/bridge-types";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

/** P0-2: conditional three-state stealth, and looting a clearly better backpack and wearing it. */

const policyWithHome = (): Policy => {
  const store = new PolicyStore(null);
  store.update({ safehouse: { name: "家", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingId: 7 }, minZombieClearance: 8 });
  return store.get();
};

/** A player state for the pure decision: outdoors by default, upright, rested. */
const outside = (overrides: Partial<PlayerState> = {}): PlayerState => ({
  ok: true,
  name: "Test Survivor",
  username: "Survivor",
  onlineId: 0,
  x: HOME.x + 30,
  y: HOME.y,
  z: 0,
  isOutside: true,
  roomName: null,
  buildingId: null,
  sitting: false,
  running: false,
  sneaking: false,
  backBag: null,
  health: 1,
  bodyHealth: 100,
  hunger: 0,
  thirst: 0,
  fatigue: 0,
  endurance: 1,
  stress: 0,
  pain: 0,
  inventoryWeight: 0,
  maxWeight: 20,
  injuries: [],
  gameTime: "1993-07-09 12:00",
  timeOfDay: 12,
  day: 9,
  daysSurvived: 1,
  zombieCount: 0,
  nearestZombies: [],
  nearbyPlayers: [],
  currentActions: [],
  activeMove: { status: "idle" },
  ...overrides,
});

const zombieAt = (distance: number, extra: Record<string, unknown> = {}) => ({ distance, x: 0, y: 0, floor: 0, targetsPlayer: false, ...extra });

describe("sneakDecision: three states, and the boundaries between them", () => {
  const policy = policyWithHome();

  test("safe / indoors / open ground: upright", () => {
    expect(sneakDecision(outside({ isOutside: false, roomName: "kitchen", buildingId: 9 }), policy)).toEqual({ sneaking: false, reason: "inside" });
    expect(sneakDecision(outside({ x: HOME.x, y: HOME.y, isOutside: false, buildingId: 7 }), policy)).toEqual({ sneaking: false, reason: "at_base" });
    expect(sneakDecision(outside(), policy)).toEqual({ sneaking: false, reason: "open_ground" });
  });

  test("outdoors with an unalerted zombie in the medium band: crouch", () => {
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(SNEAK_MIN_DISTANCE)] }), policy)).toEqual({ sneaking: true, reason: "quiet_outside" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15)] }), policy)).toEqual({ sneaking: true, reason: "quiet_outside" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(SNEAK_MAX_DISTANCE)] }), policy)).toEqual({ sneaking: true, reason: "quiet_outside" });
    // one step outside the band on either side is not a reason to crouch
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(SNEAK_MIN_DISTANCE - 0.1)] }), policy)).toEqual({ sneaking: false, reason: "hunted" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(SNEAK_MAX_DISTANCE + 0.1)] }), policy)).toEqual({ sneaking: false, reason: "open_ground" });
    // a zombie behind a wall it cannot see through is no reason either
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15, { visible: false, sameBuilding: false })] }), policy)).toEqual({ sneaking: false, reason: "open_ground" });
    // another floor is not this character's problem
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15, { floor: 1 })] }), policy)).toEqual({ sneaking: false, reason: "open_ground" });
  });

  test("a hunt, a zombie at arm's length, fatigue or spent endurance: upright again", () => {
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15, { targetsPlayer: true })] }), policy)).toEqual({ sneaking: false, reason: "hunted" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(4)] }), policy)).toEqual({ sneaking: false, reason: "hunted" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15)], fatigue: SNEAK_MAX_FATIGUE + 0.01 }), policy)).toEqual({ sneaking: false, reason: "tired" });
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15)], endurance: SNEAK_MIN_ENDURANCE - 0.01 }), policy)).toEqual({ sneaking: false, reason: "tired" });
    // exactly on the thresholds the crouch still happens
    expect(sneakDecision(outside({ nearestZombies: [zombieAt(15)], fatigue: SNEAK_MAX_FATIGUE, endurance: SNEAK_MIN_ENDURANCE }), policy)).toEqual({ sneaking: true, reason: "quiet_outside" });
  });

  test("back indoors the crouch ends at once, whatever is outside", () => {
    expect(sneakDecision(outside({ isOutside: false, roomName: "hall", buildingId: 7, nearestZombies: [zombieAt(12)] }), policy).sneaking).toBe(false);
  });
});

describe("the engine toggles the crouch only when the picture changes", () => {
  test("a medium-range zombie crouches the character, a hunt stands it up, and a steady picture sends nothing again", async () => {
    const rig = makeRig();
    rig.bridge.player.isOutside = true;
    rig.bridge.player.buildingId = null;
    rig.bridge.setZombies([zombieAt(15)]);
    await rig.engine.tick();
    expect(rig.bridge.called("sneak").map((call) => call.args)).toEqual([true]);
    expect(rig.bridge.player.sneaking).toBe(true);

    await rig.engine.tick(); // same picture, already crouched: no second call
    expect(rig.bridge.called("sneak")).toHaveLength(1);

    rig.bridge.setZombies([zombieAt(15, { targetsPlayer: true })]);
    await rig.engine.tick();
    expect(rig.bridge.called("sneak").map((call) => call.args)).toEqual([true, false]);
    expect(rig.bridge.player.sneaking).toBe(false);
  });

  test("an older bridge that does not report the crouch is left alone", async () => {
    const rig = makeRig();
    rig.bridge.player.isOutside = true;
    rig.bridge.player.buildingId = null;
    delete rig.bridge.player.sneaking;
    rig.bridge.setZombies([zombieAt(15)]);
    await rig.engine.tick();
    expect(rig.bridge.called("sneak")).toHaveLength(0);
  });
});

describe("backpacks", () => {
  const bag = (id: number, name: string, capacity: number, weightReduction = 0, equipped = false) =>
    item(id, "HikingBag", name, "Container", 1.5, { bag: { capacity, key: `inv:${id}`, weightReduction, canBeEquipped: "BACK" }, equipped });

  test("only a clearly better bag is worth the swap", () => {
    expect(isBetterBag({ capacity: 40, weightReduction: 20 }, null)).toBe(true);
    expect(isBetterBag({ capacity: 40 }, { name: "old", fullType: "Base.Old", capacity: 40, weightReduction: 0 })).toBe(false); // same bag
    expect(isBetterBag({ capacity: 44 }, { name: "old", fullType: "Base.Old", capacity: 40, weightReduction: 0 })).toBe(false); // +10 % is not "clearly"
    expect(isBetterBag({ capacity: 40 * (1 + BAG_CAPACITY_MARGIN) }, { name: "old", fullType: "Base.Old", capacity: 40, weightReduction: 0 })).toBe(true);
    expect(isBetterBag({ capacity: 40, weightReduction: BAG_REDUCTION_MARGIN }, { name: "old", fullType: "Base.Old", capacity: 40, weightReduction: 0 })).toBe(true);
    expect(isBetterBag({ capacity: 30, weightReduction: 0 }, { name: "old", fullType: "Base.Old", capacity: 40, weightReduction: 10 })).toBe(false); // worse on both counts
  });

  test("a worn bag or a bag that is not a back bag is never a candidate", () => {
    expect(isBackBag(bag(1, "Worn", 40, 10, true))).toBe(false);
    expect(isBackBag(item(2, "Bag", "Duffel", "Container", 1, { bag: { capacity: 40, key: "inv:2", canBeEquipped: "SATCHEL" } }))).toBe(false);
    expect(bestBagOffered([bag(3, "Small", 20), bag(4, "Big", 60, 30)], null)!.name).toBe("Big");
  });

  // live B42.22.2: InventoryContainer.canBeEquipped().toString() answers `base:back`, not the mock's `BACK`
  test("the game's own slot string (base:back) is the back slot", () => {
    const live = item(9, "Schoolbag", "书包", "Container", 1, { bag: { capacity: 15, key: "inv:9", weightReduction: 70, canBeEquipped: "base:back" } });
    expect(isBackBag(live)).toBe(true);
    expect(shouldEquip(live, null)).toBe(true);
    expect(bodySlot("base:back")).toBe("back");
    expect(bodySlot("BACK")).toBe("back");
    expect(bodySlot("base:satchel")).toBe("satchel");
    expect(bodySlot(null)).toBe("");
  });

  test("a clearly better backpack found in a box is taken first and put on", async () => {
    const rig = makeRig();
    const hiking = bag(70, "Hiking Bag", 40, 20);
    rig.bridge.containerList = [
      container("obj:wardrobe", "wardrobe", HOME.x + 2, HOME.y, 40, [hiking, item(71, "Book", "Book", "Literature", 0.8, { book: { pages: 100 } })]),
      container("obj:crate", "crate", HOME.x + 1, HOME.y, 40),
    ];
    await rig.engine.tick();
    const reply = await rig.engine.submitIntent({ kind: "scavenge_nearby", thenUnload: false });
    expect(reply).toMatchObject({ accepted: true });
    await until(() => rig.engine.status().task === null, 8_000, "scavenge_nearby");

    expect(rig.bridge.called("equipBag").map((call) => call.args)).toEqual([70]);
    expect(rig.bridge.player.backBag).toMatchObject({ name: "Hiking Bag", capacity: 40, weightReduction: 20 });
    // the bag was taken before the book in the same box, and reported
    const task = rig.engine.status().recentTasks[0]!;
    expect(task.summary).toContain("wore Hiking Bag");
    expect(rig.bridge.called("transferItem").map((call) => (call.args as { itemId: number }).itemId)[0]).toBe(70);
  });

  test("a bag that is worse than the one on the back is left where it is", async () => {
    const rig = makeRig();
    rig.bridge.player.backBag = { name: "Big Pack", fullType: "Base.BigPack", capacity: 60, weightReduction: 40 };
    rig.bridge.containerList = [
      container("obj:wardrobe", "wardrobe", HOME.x + 2, HOME.y, 40, [bag(72, "Small Bag", 20, 0)]),
      container("obj:crate", "crate", HOME.x + 1, HOME.y, 40),
    ];
    await rig.engine.tick();
    const reply = await rig.engine.submitIntent({ kind: "scavenge_nearby", thenUnload: false });
    expect(reply).toMatchObject({ accepted: true });
    await until(() => rig.engine.status().task === null, 8_000, "scavenge_nearby");

    expect(rig.bridge.called("equipBag")).toHaveLength(0);
    expect(rig.bridge.player.backBag!.name).toBe("Big Pack");
    // and it was not even picked up: a worse bag is not worth the weight
    expect(rig.bridge.find("obj:wardrobe")!.items.map((entry) => entry.name)).toEqual(["Small Bag"]);
  });
});
