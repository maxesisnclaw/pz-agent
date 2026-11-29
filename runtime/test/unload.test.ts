import { describe, expect, test } from "bun:test";
import { planUnload } from "../src/skills/unload";
import { scavengeNearby } from "../src/skills/scavenge";
import { PolicyStore } from "../src/policy";
import { classifyItem } from "../src/items";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

const beans = (id: number, weight = 0.5) => item(id, "TinnedBeans", "Tinned Beans", "Food", weight, { food: { hungerChange: -0.2 } });
const milk = (id: number, weight = 1) => item(id, "Milk", "Milk", "Food", weight, { food: { hungerChange: -0.1 } });
const pills = (id: number) => item(id, "Antibiotics", "Antibiotics", "FirstAid", 0.1, { medical: {} });
const novel = (id: number) => item(id, "Book", "Novel", "Literature", 0.3, { book: { pages: 100, pagesRead: 0, alreadyRead: false } });
const hammer = (id: number) => item(id, "Hammer", "Hammer", "Weapon", 1.5);
const sock = (id: number) => item(id, "Socks", "Socks", "Clothing", 0.1);

const policy = () => new PolicyStore(null).get();

const baseBoxes = () => [
  container("obj:fridge", "fridge", 0, 0, 20),
  container("obj:cupboard", "cupboard", 1, 0, 20),
  container("obj:medcab", "medicine", 2, 0, 10),
  container("obj:books", "bookshelf", 3, 0, 20),
  container("obj:locker", "locker", 4, 0, 40),
  container("obj:crate", "crate", 5, 0, 40),
];

describe("planUnload: storageMap routing", () => {
  test("each item class goes to its own station, unknown things to the catch-all box", () => {
    const plan = planUnload([milk(1), beans(2), pills(3), novel(4), hammer(5), sock(6)], baseBoxes(), { policy: policy(), sourceKey: "inventory" });
    const dest = Object.fromEntries(plan.moves.map((move) => [move.item.id, move.destination.containerKey]));
    expect(dest).toEqual({ 1: "obj:fridge", 2: "obj:cupboard", 3: "obj:medcab", 4: "obj:books", 5: "obj:locker", 6: "obj:crate" });
    expect(plan.moves.find((move) => move.item.id === 6)!.route).toBe("fallback");
    expect(plan.leftovers).toHaveLength(0);
  });

  test("a full route overflows into the fallback box, and what fits nowhere is a leftover", () => {
    const boxes = [container("obj:fridge", "fridge", 0, 0, 1.5, [milk(90)]), container("obj:crate", "crate", 5, 0, 1.2)];
    const plan = planUnload([milk(1, 1), milk(2, 1)], boxes, { policy: policy(), sourceKey: "inventory" });
    // fridge: 1.5 capacity, 1 used → no room for a 1.0 milk; the crate takes the first, the second finds nothing
    expect(plan.moves.map((move) => [move.item.id, move.destination.containerKey, move.route])).toEqual([[1, "obj:crate", "fallback"]]);
    expect(plan.leftovers.map((entry) => [entry.item.id, entry.reason])).toEqual([[2, "no_room"]]);
  });

  test("pinned container keys win over type matches; the source box and appliances are never destinations", () => {
    const store = new PolicyStore(null);
    store.update({ storageMap: { routes: [{ id: "perishable", label: "p", accepts: ["food_perishable"], containerTypes: ["fridge"], containerKeys: ["obj:pinned"] }] } });
    const boxes = [container("obj:fridge", "fridge", 0, 0, 20), container("obj:pinned", "counter", 1, 0, 20), container("obj:micro", "microwave", 2, 0, 5), container("obj:crate", "crate", 3, 0, 20)];
    const plan = planUnload([milk(1)], boxes, { policy: store.get(), sourceKey: "obj:fridge" });
    expect(plan.moves[0]!.destination.containerKey).toBe("obj:pinned");
    const noPinned = planUnload([milk(1)], [boxes[2]!], { policy: store.get(), sourceKey: "inventory" });
    expect(noPinned.leftovers[0]!.reason).toBe("no_destination");
  });

  test("fuel cans (full, part-full or empty; by liquid or by name) are gear, never drinks; real drinks still are", () => {
    const petrol = item(21, "PetrolCan", "Petrol Can", "Tool", 2, { fluid: { amount: 3, capacity: 4, primary: "Petrol" } });
    const gasoline = item(22, "Barrel", "Metal Barrel", "Item", 5, { fluid: { amount: 20, capacity: 100, primary: "Gasoline" } });
    const emptyCan = item(23, "PetrolCan", "Petrol Can", "Tool", 1, { fluid: { amount: 0, capacity: 4 } });
    const water = item(24, "WaterBottle", "Water Bottle", "Item", 0.6, { fluid: { amount: 1, capacity: 1, primary: "Water", cleanWater: true } });
    const store = policy();
    expect(classifyItem(petrol, store.storageMap)).toBe("tool_weapon");
    expect(classifyItem(gasoline, store.storageMap)).toBe("tool_weapon");
    expect(classifyItem(emptyCan, store.storageMap)).toBe("tool_weapon");
    expect(classifyItem(water, store.storageMap)).toBe("drink");
    const plan = planUnload([petrol, gasoline, water], baseBoxes(), { policy: store, sourceKey: "inventory" });
    const dest = Object.fromEntries(plan.moves.map((move) => [move.item.id, move.destination.containerKey]));
    expect(dest).toEqual({ 21: "obj:locker", 22: "obj:locker", 24: "obj:cupboard" });
  });

  test("containers that already failed are skipped on re-plan", () => {
    const plan = planUnload([beans(1)], baseBoxes(), { policy: policy(), sourceKey: "inventory", excludedKeys: new Set(["obj:cupboard"]) });
    expect(plan.moves[0]!.destination.containerKey).toBe("obj:crate");
  });
});

describe("unload_to_base through the engine", () => {
  test("the carried haul really lands in the right base boxes and the inventory empties", async () => {
    const rig = makeRig();
    rig.bridge.inventoryItems = [milk(1), beans(2), pills(3), hammer(5), item(80, "Watch", "Wristwatch", "Clothing", 0.1, { equipped: true })];
    rig.bridge.containerList = baseBoxes().map((box) => ({ ...box, x: HOME.x + box.x, y: HOME.y }));
    const intent = await rig.engine.submitIntent({ kind: "unload_to_base" });
    expect(intent.accepted).toBe(true);
    await until(() => rig.engine.status().task === null, 5_000, "unload");
    expect(rig.bridge.find("obj:fridge")!.items.map((entry) => entry.id)).toEqual([1]);
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.id)).toEqual([2]);
    expect(rig.bridge.find("obj:medcab")!.items.map((entry) => entry.id)).toEqual([3]);
    expect(rig.bridge.find("obj:locker")!.items.map((entry) => entry.id)).toEqual([5]);
    expect(rig.bridge.inventoryItems.map((entry) => entry.id)).toEqual([80]); // the equipped watch stays on the character
    expect(rig.engine.status().recentTasks[0]).toMatchObject({ kind: "unload_to_base", status: "done" });
  });

  test("a box that refuses mid-run is skipped, the item goes to the fallback box; a leftover escalates to L2", async () => {
    const rig = makeRig();
    rig.bridge.inventoryItems = [milk(1), beans(2)];
    rig.bridge.containerList = baseBoxes().map((box) => ({ ...box, x: HOME.x + box.x, y: HOME.y }));
    rig.bridge.lockedContainers.add("obj:fridge");
    await rig.engine.submitIntent({ kind: "unload_to_base" });
    await until(() => rig.engine.status().task === null, 5_000, "unload");
    expect(rig.bridge.find("obj:crate")!.items.map((entry) => entry.id)).toEqual([1]); // milk overflowed past the locked fridge
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.id)).toEqual([2]);
    expect(rig.engine.status().recentTasks[0]!.status).toBe("done");

    // now nothing accepts the remaining items: escalate
    const rig2 = makeRig();
    rig2.bridge.inventoryItems = [milk(1)];
    rig2.bridge.containerList = [container("obj:fridge", "fridge", HOME.x + 1, HOME.y, 20)];
    rig2.bridge.lockedContainers.add("obj:fridge");
    await rig2.engine.submitIntent({ kind: "unload_to_base" });
    await until(() => rig2.engine.status().task === null, 5_000, "unload 2");
    expect(rig2.engine.status().recentTasks[0]!.status).toBe("escalate");
    expect(rig2.events.peek().some((event) => event.kind === "TASK_ESCALATION" && event.text.includes("unload_blocked"))).toBe(true);
    expect(rig2.bridge.inventoryItems.map((entry) => entry.id)).toEqual([1]); // nothing was lost
  });

  test("the character's own papers and pager are never filed away with the loot", async () => {
    const rig = makeRig();
    rig.bridge.inventoryItems = [item(1, "IDcard", "ID Card: Test Survivor", "Item", 0.1), item(2, "Pager", "Pager", "Item", 0.1), beans(3)];
    rig.bridge.containerList = [container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 20)];
    await rig.engine.submitIntent({ kind: "unload_to_base" });
    await until(() => rig.engine.status().task === null, 5_000, "unload");
    expect(rig.bridge.inventoryItems.map((entry) => entry.id)).toEqual([1, 2]);
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.id)).toEqual([3]);
  });

  test("a vehicle's tool kit stays put when unloading a trunk", async () => {
    const rig = makeRig();
    rig.bridge.containerList = [
      container("veh:1:TruckBed", "trunk", HOME.x + 1, HOME.y, 100, [item(1, "Wrench", "Wrench", "Weapon", 1), beans(2)]),
      container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 20),
      container("obj:crate", "crate", HOME.x + 3, HOME.y, 20),
    ];
    await rig.engine.submitIntent({ kind: "unload_to_base", sourceContainerKey: "veh:1:TruckBed" });
    await until(() => rig.engine.status().task === null, 5_000, "unload trunk");
    expect(rig.bridge.find("veh:1:TruckBed")!.items.map((entry) => entry.id)).toEqual([1]);
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.id)).toEqual([2]);
  });
});

describe("scavenge_nearby: the careful scavenger", () => {
  test("takes the loot, skips clothing, ignores containers outside the radius, then comes home and unloads", async () => {
    const rig = makeRig({ policyPatch: { scavengeRadius: 15 } });
    rig.bridge.containerList = [
      container("obj:loose1", "counter", HOME.x + 6, HOME.y, 30, [beans(1), sock(2), pills(3)]),
      container("obj:far", "crate", HOME.x + 14, HOME.y + 11, 30, [hammer(4)]), // > 15 from the safehouse
      container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 30),
      container("obj:medcab", "medicine", HOME.x + 3, HOME.y, 30),
    ];
    await rig.engine.submitIntent({ kind: "scavenge_nearby" });
    await until(() => rig.engine.status().task === null, 6_000, "scavenge");
    const task = rig.engine.status().recentTasks[0]!;
    expect(task.status).toBe("done");
    expect(rig.bridge.find("obj:loose1")!.items.map((entry) => entry.id)).toEqual([2]); // only the sock stayed
    expect(rig.bridge.find("obj:far")!.items.map((entry) => entry.id)).toEqual([4]);
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.id)).toEqual([1]);
    expect(rig.bridge.find("obj:medcab")!.items.map((entry) => entry.id)).toEqual([3]);
    expect(rig.bridge.inventoryItems).toHaveLength(0);
  });

  test("stops at 75 % load and heads home instead of searching on", async () => {
    const rig = makeRig({ policyPatch: { scavengeRadius: 30 } });
    rig.bridge.containerList = [
      container("obj:a", "crate", HOME.x + 4, HOME.y, 100, [item(1, "Anvil", "Anvil", "Item", 9), item(2, "Anvil2", "Anvil", "Item", 9)]),
      container("obj:b", "crate", HOME.x + 5, HOME.y + 1, 100, [item(3, "Pan", "Pan", "Item", 1)]),
    ];
    const run = rig.engine.startTask("scavenge_nearby", (ctx) => scavengeNearby(ctx, { thenUnload: false }), { origin: "l2" });
    await run;
    await until(() => rig.engine.status().task === null, 6_000, "scavenge");
    const result = rig.engine.status().recentTasks[0]!;
    expect(result.summary).toContain("heavy");
    expect(rig.bridge.inventoryItems.map((entry) => entry.id)).toEqual([1]); // 9 of 20 taken; the second anvil would breach 15
    expect(rig.bridge.player.x).toBe(HOME.x);
  });

  test("a zombie showing up mid-search ends the errand before the next box", async () => {
    const rig = makeRig();
    rig.bridge.containerList = [container("obj:a", "crate", HOME.x + 4, HOME.y, 50, [beans(1)]), container("obj:b", "crate", HOME.x + 5, HOME.y, 50, [beans(2)])];
    const originalTransfer = rig.bridge.transferItem.bind(rig.bridge);
    rig.bridge.transferItem = async (args) => {
      const reply = await originalTransfer(args);
      rig.bridge.setZombies([{ distance: 3, targetsPlayer: true }]);
      return reply;
    };
    await rig.engine.submitIntent({ kind: "scavenge_nearby", thenUnload: false });
    await until(() => rig.engine.status().recentTasks.length > 0 && rig.engine.status().task === null, 6_000, "scavenge end");
    expect(rig.bridge.find("obj:b")!.items).toHaveLength(1); // second box untouched
  });
});
