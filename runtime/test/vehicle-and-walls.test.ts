import { describe, expect, test } from "bun:test";
import { isFloorContainer, isVehicleContainer, isVehicleKey } from "../src/items";
import { isWalledOff, zombiesWithin } from "../src/world";
import { container, door, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

const beans = (id: number, weight = 0.5) => item(id, "TinnedBeans", "Tinned Beans", "Food", weight, { food: { hungerChange: -0.2 } });
const milk = (id: number) => item(id, "Milk", "Milk", "Food", 1, { food: { hungerChange: -0.1 } });
const wrench = (id: number) => item(id, "Wrench", "Wrench", "Tool", 1);
const jack = (id: number) => item(id, "Jack", "Jack", "Tool", 4);
const hammer = (id: number) => item(id, "Hammer", "Hammer", "Weapon", 1.5);

const baseBoxes = () => [container("obj:fridge", "fridge", HOME.x + 1, HOME.y, 20), container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 20), container("obj:locker", "locker", HOME.x + 4, HOME.y, 40), container("obj:crate", "crate", HOME.x + 5, HOME.y, 40)];

describe("unloading a vehicle (vehicle:<id>:<part> keys)", () => {
  test("the car at the door is emptied into the base boxes; its tool kit stays; the car is never a destination", async () => {
    const rig = makeRig();
    const trunk = container("vehicle:7:TruckBed", "TruckBed", HOME.x + 14, HOME.y + 3, 60, [beans(1), milk(2), hammer(3), wrench(4), jack(5)]);
    Object.assign(trunk, { vehicleName: "Base.CarNormal", partId: "TruckBed", locked: false });
    rig.bridge.containerList = [...baseBoxes(), trunk];
    await rig.engine.tick();
    await rig.engine.submitIntent({ kind: "unload_to_base", sourceContainerKey: "vehicle:7:TruckBed" });
    await until(() => rig.engine.status().task === null, 4_000, "vehicle unload");
    expect(rig.engine.status().recentTasks[0]).toMatchObject({ kind: "unload_to_base", status: "done" });
    // only the tool kit (wrench, jack) is still in the trunk
    expect(rig.bridge.find("vehicle:7:TruckBed")!.items.map((entry) => entry.name).sort()).toEqual(["Jack", "Wrench"]);
    expect(rig.bridge.find("obj:fridge")!.items.map((entry) => entry.name)).toEqual(["Milk"]);
    expect(rig.bridge.find("obj:cupboard")!.items.map((entry) => entry.name)).toEqual(["Tinned Beans"]);
    expect(rig.bridge.find("obj:locker")!.items.map((entry) => entry.name)).toEqual(["Hammer"]);
    // the vehicle only shows up when asked for, and with the wide radius
    expect(rig.bridge.containerOptionsSeen.some((options) => options.includeVehicles === true)).toBe(true);
    expect(rig.bridge.called("containers").some((call) => call.args === 24)).toBe(true);
  });

  test("a locked car is a structured refusal that goes back to L2 with nothing moved and no other box blamed", async () => {
    const rig = makeRig();
    const trunk = container("vehicle:9:TruckBed", "TruckBed", HOME.x + 10, HOME.y, 60, [beans(1), milk(2)]);
    rig.bridge.containerList = [...baseBoxes(), trunk];
    rig.bridge.lockedVehicles.add("vehicle:9:TruckBed");
    await rig.engine.tick();
    await rig.engine.submitIntent({ kind: "unload_to_base", sourceContainerKey: "vehicle:9:TruckBed" });
    await until(() => rig.engine.status().task === null, 4_000, "vehicle unload");
    const task = rig.engine.status().recentTasks[0]!;
    expect(task.status).toBe("escalate");
    expect(task.summary).toContain("locked");
    expect(rig.bridge.find("vehicle:9:TruckBed")!.items).toHaveLength(2);
    expect(rig.engine.feed.recent().at(-1)!.text).toBe("把东西整理进基地仓库没做成：车辆上锁了");
    expect(rig.events.peek().some((event) => event.kind === "TASK_ESCALATION" && event.text.includes("vehicle_locked"))).toBe(true);
  });

  test("key helpers: vehicle:/veh: are vehicles, floor: is a pick-up pile", () => {
    expect(isVehicleKey("vehicle:1:GloveBox")).toBe(true);
    expect(isVehicleKey("veh:1:TruckBed")).toBe(true);
    expect(isVehicleKey("obj:1,2,0:3:0")).toBe(false);
    expect(isVehicleContainer({ containerKey: "vehicle:1:SeatFrontLeft" })).toBe(true);
    expect(isFloorContainer({ containerKey: "floor:1,2,0" })).toBe(true);
    expect(isFloorContainer({ containerKey: "obj:1,2,0:0:0" })).toBe(false);
  });
});

const zombie = (extra: Record<string, unknown> = {}) => ({ distance: 3, x: 0, y: 0, floor: 0, targetsPlayer: false, ...extra });

describe("zombies behind walls (wall-aware threat picture)", () => {
  const stateOf = (zombies: Array<ReturnType<typeof zombie>>) => ({ z: 0, nearestZombies: zombies });

  test("outside the building, no line of sight and not hunting = not a threat; every other combination still is", () => {
    expect(isWalledOff(zombie({ visible: false, sameBuilding: false }))).toBe(true);
    expect(isWalledOff(zombie({ visible: false, sameBuilding: false, targetsPlayer: true }))).toBe(false); // a hunter counts
    expect(isWalledOff(zombie({ visible: true, sameBuilding: false }))).toBe(false); // seen through a window
    expect(isWalledOff(zombie({ visible: false, sameBuilding: true }))).toBe(false); // same house
    expect(isWalledOff(zombie())).toBe(false); // older bridge without the flags
    const near = stateOf([zombie({ visible: false, sameBuilding: false }), zombie({ distance: 5, visible: true, sameBuilding: false }), zombie({ distance: 6 })]);
    expect(zombiesWithin(near as never, 8).map((entry) => entry.distance)).toEqual([5, 6]);
    expect(zombiesWithin(near as never, 4)).toEqual([]);
  });

  test("a zombie next door behind a wall does not send the character home; the same zombie in view does", async () => {
    const rig = makeRig();
    rig.bridge.doorList = [door("door:home", "door", HOME.x + 1, HOME.y)];
    rig.bridge.moveTo(HOME.x + 20, HOME.y);
    rig.bridge.setZombies([{ distance: 3, visible: false, sameBuilding: false }]);
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
    expect(rig.bridge.called("walkTo")).toHaveLength(0);
    rig.bridge.setZombies([{ distance: 3, visible: true, sameBuilding: false }]);
    await rig.engine.tick();
    expect(rig.engine.status().task?.kind).toBe("shelter_and_lock");
    await rig.engine.abortTask("test over");
  });

  test("an errand is not refused for a walled-off zombie but is for a visible one", async () => {
    const rig = makeRig();
    await rig.engine.tick();
    rig.bridge.setZombies([{ distance: 3, visible: false, sameBuilding: false }]);
    const accepted = await rig.engine.submitIntent({ kind: "scavenge_nearby", thenUnload: false });
    expect(accepted).toMatchObject({ accepted: true });
    await until(() => rig.engine.status().task === null, 4_000, "errand");
    rig.bridge.setZombies([{ distance: 3, visible: true, sameBuilding: false }]);
    expect(await rig.engine.submitIntent({ kind: "scavenge_nearby" })).toMatchObject({ accepted: false, reason: "zombie_near" });
  });
});
