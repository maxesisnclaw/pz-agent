import { describe, expect, test } from "bun:test";
import type { BuildingEntrance, BuildingEntry } from "../src/bridge-types";
import { ExploredBuildings } from "../src/explored";
import { PolicyStore } from "../src/policy";
import { DANGER_AROUND, DANGER_INSIDE, DANGER_TOTAL, entrancesInOrder, isDangerous, pickCandidate } from "../src/skills/neighborhood";
import { container, door, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

const hammer = (id: number) => item(id, "Hammer", "Hammer", "Weapon", 1.5);
const beans = (id: number, weight = 0.5) => item(id, "TinnedBeans", "Tinned Beans", "Food", weight, { food: { hungerChange: -0.2 } });
const bandage = (id: number) => item(id, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true } });
const sock = (id: number) => item(id, "Socks", "Socks", "Clothing", 0.1);

const entrance = (objectKey: string, type: "door" | "window", x: number, y: number, extra: Partial<BuildingEntrance> = {}): BuildingEntrance => ({ objectKey, type, x, y, z: 0, open: false, locked: false, barricaded: false, climbable: type === "window", ...extra });

/** A 7x7 house centred on (cx, cy) with the given openings. */
function house(defId: number, cx: number, cy: number, entrances: BuildingEntrance[], extra: Partial<BuildingEntry> = {}): BuildingEntry {
  const doors = entrances.filter((entry) => entry.type === "door");
  const windows = entrances.filter((entry) => entry.type === "window");
  return {
    buildingId: defId + 1000,
    defId,
    residential: true,
    loaded: true,
    playerInside: false,
    roomTypes: { kitchen: 1, bedroom: 2 },
    minX: cx - 3,
    maxX: cx + 3,
    minY: cy - 3,
    maxY: cy + 3,
    centerX: cx + 0.5,
    centerY: cy + 0.5,
    distance: 0,
    distanceToCenter: 0,
    zombiesInside: 0,
    zombiesAround6: 0,
    entrances: { doors: doors.length, doorsUnlocked: doors.filter((entry) => !entry.locked).length, windows: windows.length, windowsClimbable: windows.filter((entry) => entry.climbable).length, list: entrances },
    ...extra,
  };
}

const frontDoor = (defId: number, cx: number, cy: number, extra: Partial<BuildingEntrance> = {}) => entrance(`door:${cx - 3},${cy},0:${defId}`, "door", cx - 3, cy, extra);

describe("neighbourhood planning (pure)", () => {
  const policy = new PolicyStore(null);
  policy.update({ safehouse: { name: "家", ...HOME, radius: 6, buildingId: 1 }, scavengeRadius: 40 });

  test("the zombie thresholds at the door", () => {
    expect(isDangerous({ zombiesInside: 0, zombiesAround6: 0 })).toBe(false);
    expect(isDangerous({ zombiesInside: DANGER_INSIDE - 1, zombiesAround6: 0 })).toBe(false);
    expect(isDangerous({ zombiesInside: DANGER_INSIDE, zombiesAround6: 0 })).toBe(true);
    expect(isDangerous({ zombiesInside: 0, zombiesAround6: DANGER_AROUND })).toBe(true);
    expect(isDangerous({ zombiesInside: 1, zombiesAround6: DANGER_TOTAL - 2 })).toBe(false);
    expect(isDangerous({ zombiesInside: DANGER_INSIDE - 1, zombiesAround6: DANGER_TOTAL - DANGER_INSIDE + 1 })).toBe(true);
  });

  test("the nearest unvisited house inside the radius wins; the safehouse, visited, out-of-range and shops are skipped", () => {
    const explored = new ExploredBuildings(null);
    const near = house(1, 110, 100, [frontDoor(1, 110, 100)]);
    const farther = house(2, 125, 100, [frontDoor(2, 125, 100)]);
    const outside = house(3, 100, 160, [frontDoor(3, 100, 160)]);
    const home = house(4, 100, 100, [frontDoor(4, 100, 100)], { buildingId: 1 });
    const shop = house(5, 100, 108, [frontDoor(5, 100, 108)], { residential: false });
    const unloaded = house(6, 100, 112, [frontDoor(6, 100, 112)], { loaded: false });
    const sealed = house(7, 100, 90, []);
    const list = [farther, outside, home, shop, unloaded, sealed, near];
    const context = { policy: policy.get(), explored, radius: 40 };
    expect(pickCandidate(list, context)!.defId).toBe(1);
    explored.set(1, "cleared");
    expect(pickCandidate(list, context)!.defId).toBe(2);
    explored.set(2, "locked_all");
    expect(pickCandidate(list, context)).toBeUndefined();
    expect(pickCandidate(list, { ...context, radius: 200 })!.defId).toBe(3);
  });

  test("a house left because of zombies comes back after the pause; a fully locked one never does", () => {
    let now = Date.parse("2026-11-28T09:00:00Z");
    const explored = new ExploredBuildings(null, () => new Date(now));
    explored.set(1, "skipped_danger");
    explored.set(2, "locked_all");
    expect(explored.eligible(1, now)).toBe(false);
    now += 31 * 60_000;
    expect(explored.eligible(1, now)).toBe(true);
    expect(explored.eligible(2, now + 10 * 3600_000)).toBe(false);
  });

  test("entrances: open unlocked doors, then closed unlocked doors, then climbable windows; locked or barricaded never", () => {
    const order = entrancesInOrder({
      entrances: {
        doors: 4,
        doorsUnlocked: 2,
        windows: 3,
        windowsClimbable: 1,
        list: [
          entrance("w:locked", "window", 1, 1, { locked: true, climbable: false }),
          entrance("d:locked", "door", 2, 2, { locked: true }),
          entrance("w:ok", "window", 3, 3),
          entrance("d:closed", "door", 4, 4),
          entrance("d:barricaded", "door", 5, 5, { barricaded: true }),
          entrance("d:open", "door", 6, 6, { open: true }),
          entrance("w:nailed", "window", 7, 7, { barricaded: true, climbable: false }),
        ],
      },
    });
    expect(order.map((entry) => entry.objectKey)).toEqual(["d:open", "d:closed", "w:ok"]);
  });
});

function tourRig(extra: { radius?: number } = {}) {
  const rig = makeRig({ policyPatch: { scavengeRadius: extra.radius ?? 30 } });
  rig.policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 1 } });
  // the base boxes the unload step files things into
  rig.bridge.containerList = [container("obj:fridge", "fridge", HOME.x + 1, HOME.y, 20), container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 20), container("obj:crate", "crate", HOME.x + 3, HOME.y, 40), container("obj:locker", "locker", HOME.x + 4, HOME.y, 40)];
  rig.bridge.doorList = [door("door:home", "door", HOME.x - 1, HOME.y)];
  return rig;
}

async function runTour(rig: ReturnType<typeof tourRig>, intent: Parameters<typeof rig.engine.submitIntent>[0] = { kind: "scavenge_neighborhood", thenUnload: false }) {
  await rig.engine.tick();
  const reply = await rig.engine.submitIntent(intent);
  expect(reply).toMatchObject({ accepted: true });
  await until(() => rig.engine.status().task === null, 8_000, "neighbourhood tour");
  return rig.engine.status().recentTasks[0]!;
}

describe("scavenge_neighborhood through the engine", () => {
  test("a house is cleared box by box including the floor pile; a zombie-heavy and a fully locked house are marked and left alone", async () => {
    const rig = tourRig();
    const a = house(11, HOME.x + 18, HOME.y, [frontDoor(11, HOME.x + 18, HOME.y)]);
    const dangerous = house(12, HOME.x, HOME.y + 22, [frontDoor(12, HOME.x, HOME.y + 22)], { zombiesInside: 3 });
    const sealed = house(13, HOME.x - 20, HOME.y, [entrance("door:sealed", "door", HOME.x - 23, HOME.y, { locked: true }), entrance("window:sealed", "window", HOME.x - 20, HOME.y - 3, { locked: true, climbable: false })]);
    const faraway = house(14, HOME.x, HOME.y - 90, [frontDoor(14, HOME.x, HOME.y - 90)]);
    rig.bridge.buildingList = [a, dangerous, sealed, faraway];
    rig.bridge.doorList.push(door(a.entrances.list[0]!.objectKey, "door", HOME.x + 15, HOME.y));
    rig.bridge.containerList.push(
      container("obj:a-kitchen", "counter", HOME.x + 18, HOME.y, 20, [beans(1), sock(2), hammer(3)]),
      container(`floor:${HOME.x + 19},${HOME.y + 1},0`, "floor", HOME.x + 19, HOME.y + 1, 0, [bandage(4)]),
      container("obj:far-box", "counter", HOME.x, HOME.y - 90, 20, [beans(9)]),
    );

    const task = await runTour(rig);
    expect(task).toMatchObject({ kind: "scavenge_neighborhood", status: "done" });
    expect(rig.engine.explored.statusOf(11)).toBe("cleared");
    expect(rig.engine.explored.statusOf(12)).toBe("skipped_danger");
    expect(rig.engine.explored.statusOf(13)).toBe("locked_all");
    expect(rig.engine.explored.statusOf(14)).toBe("unvisited"); // outside the 30-tile radius
    // loot: food, tool and the bandage from the floor pile came along, socks (clothing) stayed
    expect(rig.bridge.inventoryItems.map((entry) => entry.name).sort()).toEqual(["Bandage", "Hammer", "Tinned Beans"]);
    expect(rig.bridge.find("obj:a-kitchen")!.items.map((entry) => entry.name)).toEqual(["Socks"]);
    expect(rig.bridge.containerOptionsSeen.some((options) => options.includeFloor === true)).toBe(true);
    // the dangerous house was never approached, the sealed one never forced
    expect(rig.bridge.called("climbWindow")).toHaveLength(0);
    expect(rig.bridge.called("doorToggle").map((call) => (call.args as { objectKey: string }).objectKey)).toContain(a.entrances.list[0]!.objectKey);
    expect(rig.bridge.player.x).toBe(HOME.x);
    // the owner's feed tells the story in plain Chinese
    const feed = rig.engine.feed.recent().filter((entry) => entry.kind === "assistant").map((entry) => entry.text);
    expect(feed).toContain("开始：出门逐栋搜刮附近民宅");
    expect(feed.some((line) => line.startsWith("出门逐栋搜刮附近民宅完成：搜完1栋，拿到3件"))).toBe(true);
  });

  test("a house with only a climbable window is entered through it; a locked or barricaded window is never touched", async () => {
    const rig = tourRig();
    const windowOnly = house(21, HOME.x + 16, HOME.y, [entrance("window:21", "window", HOME.x + 13, HOME.y, { climbable: true })]);
    const nailed = house(22, HOME.x - 16, HOME.y, [entrance("window:22a", "window", HOME.x - 19, HOME.y, { barricaded: true, climbable: false }), entrance("window:22b", "window", HOME.x - 19, HOME.y + 2, { locked: true, climbable: false })]);
    rig.bridge.buildingList = [windowOnly, nailed];
    rig.bridge.doorList.push(door("window:21", "window", HOME.x + 13, HOME.y), door("window:22a", "window", HOME.x - 19, HOME.y, { barricaded: true }), door("window:22b", "window", HOME.x - 19, HOME.y + 2, { locked: true }));
    rig.bridge.windowDestinations.set("window:21", { x: HOME.x + 14, y: HOME.y, buildingId: 1021 });
    rig.bridge.player.isOutside = true;
    rig.bridge.containerList.push(container("obj:attic", "wardrobe", HOME.x + 16, HOME.y, 20, [beans(30)]));

    const task = await runTour(rig);
    expect(task.status).toBe("done");
    expect(rig.bridge.called("climbWindow").map((call) => call.args)).toEqual(["window:21"]);
    expect(rig.engine.explored.statusOf(21)).toBe("cleared");
    expect(rig.engine.explored.statusOf(22)).toBe("locked_all");
    expect(rig.bridge.inventoryItems.map((entry) => entry.name)).toEqual(["Tinned Beans"]);
  });

  test("B42 online: a window opened first and climbed only after the server confirmed it is still entered (the queue is empty in between)", async () => {
    const rig = tourRig();
    const windowOnly = house(23, HOME.x + 16, HOME.y, [entrance("window:23", "window", HOME.x + 13, HOME.y, { climbable: true })]);
    rig.bridge.buildingList = [windowOnly];
    rig.bridge.doorList.push(door("window:23", "window", HOME.x + 13, HOME.y));
    rig.bridge.windowDestinations.set("window:23", { x: HOME.x + 14, y: HOME.y, buildingId: 1023 });
    rig.bridge.deferredClimbMs = 900; // longer than the idle polling that used to end the wait
    rig.bridge.player.isOutside = true;
    rig.bridge.containerList.push(container("obj:attic2", "wardrobe", HOME.x + 16, HOME.y, 20, [beans(31)]));

    const task = await runTour(rig);
    expect(task.status).toBe("done");
    expect(rig.bridge.called("climbWindow")).toHaveLength(1);
    expect(rig.engine.explored.statusOf(23)).toBe("cleared");
    expect(rig.bridge.inventoryItems.map((entry) => entry.name)).toEqual(["Tinned Beans"]);
  });

  test("B42 online: the climb of an open window is not an action-queue entry, the character is still entered once it lands", async () => {
    const rig = tourRig();
    const windowOnly = house(24, HOME.x + 16, HOME.y, [entrance("window:24", "window", HOME.x + 13, HOME.y, { climbable: true, open: true })]);
    rig.bridge.buildingList = [windowOnly];
    rig.bridge.doorList.push(door("window:24", "window", HOME.x + 13, HOME.y));
    rig.bridge.windowDestinations.set("window:24", { x: HOME.x + 14, y: HOME.y, buildingId: 1024 });
    rig.bridge.invisibleClimbMs = 700;
    rig.bridge.player.isOutside = true;
    rig.bridge.containerList.push(container("obj:attic3", "wardrobe", HOME.x + 16, HOME.y, 20, [beans(32)]));

    const task = await runTour(rig);
    expect(task.status).toBe("done");
    expect(rig.engine.explored.statusOf(24)).toBe("cleared");
    expect(rig.bridge.inventoryItems.map((entry) => entry.name)).toEqual(["Tinned Beans"]);
  });

  test("the character leaves a house whose own door is locked only after unlocking it from the inside (the way back must stay open)", async () => {
    const rig = tourRig();
    const home = house(900, HOME.x, HOME.y, [entrance("door:home", "door", HOME.x + 1, HOME.y, { locked: true })], { buildingId: 1, playerInside: true });
    const calm = house(41, HOME.x, HOME.y + 20, [frontDoor(41, HOME.x, HOME.y + 20)]);
    rig.bridge.buildingList = [home, calm];
    rig.bridge.doorList.push(door("door:home", "door", HOME.x + 1, HOME.y, { locked: true }), door(calm.entrances.list[0]!.objectKey, "door", HOME.x - 3, HOME.y + 20));
    rig.bridge.containerList.push(container("obj:calm-box2", "counter", HOME.x, HOME.y + 20, 20, [beans(50)]));

    const task = await runTour(rig);
    expect(task.status).toBe("done");
    const toggles = rig.bridge.called("doorToggle").map((call) => call.args as { objectKey: string; op: string });
    expect(toggles[0]).toEqual({ objectKey: "door:home", op: "unlock" });
    expect(rig.bridge.doorList.find((entry) => entry.objectKey === "door:home")!.locked).toBe(false);
  });

  test("a doorstep with too many zombies (seen on arrival) sends the character on to the next house", async () => {
    const rig = tourRig();
    const hot = house(31, HOME.x + 12, HOME.y, [frontDoor(31, HOME.x + 12, HOME.y)]);
    const calm = house(32, HOME.x, HOME.y + 20, [frontDoor(32, HOME.x, HOME.y + 20)]);
    rig.bridge.buildingList = [hot, calm];
    rig.bridge.doorList.push(door(hot.entrances.list[0]!.objectKey, "door", HOME.x + 9, HOME.y), door(calm.entrances.list[0]!.objectKey, "door", HOME.x - 3, HOME.y + 20));
    rig.bridge.containerList.push(container("obj:calm-box", "counter", HOME.x, HOME.y + 20, 20, [beans(40)]));
    // the zombies gather only once the character is at the door: the first listing looks harmless
    let listings = 0;
    const original = rig.bridge.buildings.bind(rig.bridge);
    rig.bridge.buildings = async (radius?: number) => {
      listings += 1;
      if (listings >= 2) hot.zombiesAround6 = 4;
      return original(radius);
    };
    const task = await runTour(rig);
    expect(task.status).toBe("done");
    expect(rig.engine.explored.statusOf(31)).toBe("skipped_danger");
    expect(rig.engine.explored.statusOf(32)).toBe("cleared");
    expect(rig.bridge.called("doorToggle").map((call) => (call.args as { objectKey: string }).objectKey)).not.toContain(hot.entrances.list[0]!.objectKey);
  });

  test("at 75 % load the character goes home, unloads, and comes back into the same house until it is cleared", async () => {
    const rig = tourRig();
    rig.bridge.player.maxWeight = 20;
    const first = house(41, HOME.x + 14, HOME.y, [frontDoor(41, HOME.x + 14, HOME.y)]);
    const second = house(42, HOME.x, HOME.y + 25, [frontDoor(42, HOME.x, HOME.y + 25)]);
    rig.bridge.buildingList = [first, second];
    rig.bridge.doorList.push(door(first.entrances.list[0]!.objectKey, "door", HOME.x + 11, HOME.y), door(second.entrances.list[0]!.objectKey, "door", HOME.x - 3, HOME.y + 25));
    const heavyTool = (id: number) => item(id, "Sledgehammer", "Sledgehammer", "Weapon", 7);
    rig.bridge.containerList.push(
      container("obj:garage", "crate", HOME.x + 14, HOME.y, 50, [heavyTool(50), heavyTool(51), heavyTool(52)]),
      container("obj:pantry", "counter", HOME.x, HOME.y + 25, 20, [beans(60)]),
    );
    const task = await runTour(rig, { kind: "scavenge_neighborhood" }); // default: unload at the end
    expect(task.status).toBe("done");
    // two sledgehammers (14 of 20) fill the pack: home, unload, back into the same garage for the third one
    expect(rig.engine.explored.statusOf(41)).toBe("cleared");
    expect(rig.engine.explored.statusOf(42)).toBe("cleared");
    expect(task.summary).toContain("2 house(s) cleared");
    expect(rig.bridge.inventoryItems.map((entry) => entry.name)).toEqual([]); // everything was filed away in the base boxes
    const filed = rig.bridge.containerList.filter((entry) => entry.containerKey.startsWith("obj:locker") || entry.containerKey.startsWith("obj:cupboard") || entry.containerKey.startsWith("obj:crate")).flatMap((entry) => entry.items.map((entryItem) => entryItem.name));
    expect(filed.filter((name) => name === "Sledgehammer")).toHaveLength(3);
    expect(filed).toContain("Tinned Beans");
  });

  test("maxBuildings counts finished houses, not trips: one big house emptied over two trips is one building", async () => {
    const rig = tourRig();
    rig.bridge.player.maxWeight = 20;
    const big = house(43, HOME.x + 14, HOME.y, [frontDoor(43, HOME.x + 14, HOME.y)]);
    const neighbour = house(44, HOME.x, HOME.y + 22, [frontDoor(44, HOME.x, HOME.y + 22)]);
    rig.bridge.buildingList = [big, neighbour];
    rig.bridge.doorList.push(door(big.entrances.list[0]!.objectKey, "door", HOME.x + 11, HOME.y), door(neighbour.entrances.list[0]!.objectKey, "door", HOME.x - 3, HOME.y + 22));
    const toolbox = (id: number) => item(id, "Sledgehammer", "Sledgehammer", "Weapon", 7);
    rig.bridge.containerList.push(
      container("obj:big-boxes", "crate", HOME.x + 14, HOME.y, 50, [toolbox(90), toolbox(91), toolbox(92)]),
      container("obj:next-door", "counter", HOME.x, HOME.y + 22, 20, [beans(93)]),
    );
    const task = await runTour(rig, { kind: "scavenge_neighborhood", maxBuildings: 1 });
    expect(task.status).toBe("done");
    // the budget was spent on the house it actually finished, so the second house was never entered
    expect(rig.engine.explored.statusOf(43)).toBe("cleared");
    expect(rig.engine.explored.statusOf(44)).toBe("unvisited");
    expect(task.summary).toContain("1 house(s) cleared");
    expect(task.summary).toContain("max_buildings");
  });

  test("curfew, a zombie in the warning distance or a non-scavenge focus end the tour; the ledger keeps what was done", async () => {
    const rig = tourRig();
    const a = house(51, HOME.x + 12, HOME.y, [frontDoor(51, HOME.x + 12, HOME.y)]);
    rig.bridge.buildingList = [a];
    rig.bridge.doorList.push(door(a.entrances.list[0]!.objectKey, "door", HOME.x + 9, HOME.y));
    rig.bridge.containerList.push(container("obj:a", "counter", HOME.x + 12, HOME.y, 20, [beans(70), beans(71), beans(72)]));
    await rig.engine.tick();
    // the guard refuses the order outright when the focus is not scavenging
    rig.policy.updateStrategy({ focus: "rest" }, "想休息");
    expect(await rig.engine.submitIntent({ kind: "scavenge_neighborhood" })).toMatchObject({ accepted: false, reason: "focus_not_scavenge" });
    expect(await rig.engine.submitIntent({ kind: "scavenge_nearby" })).toMatchObject({ accepted: false, reason: "focus_not_scavenge" });
    rig.policy.updateStrategy({ focus: "scavenge" }, "好了");
    rig.bridge.setHour(21);
    expect(await rig.engine.submitIntent({ kind: "scavenge_neighborhood" })).toMatchObject({ accepted: false, reason: "curfew" });
    rig.bridge.setHour(12);
    rig.bridge.setZombies([{ distance: 3 }]);
    expect(await rig.engine.submitIntent({ kind: "scavenge_neighborhood" })).toMatchObject({ accepted: false, reason: "zombie_near" });
    expect(rig.engine.explored.list()).toEqual([]);
  });
});
