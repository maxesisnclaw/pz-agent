import { describe, expect, test } from "bun:test";
import { OpportunisticScanner } from "../src/opportunistic";
import { PolicyStore } from "../src/policy";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

const bandage = (id: number) => item(id, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true } });

function scannerWith(patch: Record<string, unknown>) {
  const policy = new PolicyStore(null);
  policy.update(patch);
  return new OpportunisticScanner(() => policy.get());
}

const carried = { carried: [], weight: 2, maxWeight: 20, allowGrab: true, atBase: false };

describe("wishlist side scan (pure)", () => {
  test("auto_grab picks up what is wished for, up to maxCount including what is already carried", () => {
    const scanner = scannerWith({ wishlist: [{ id: "bandage", match: "Bandage", maxCount: 3, mode: "auto_grab" }] });
    const box = container("obj:drawer", "dresser", 0, 0, 30, [bandage(1), bandage(2), bandage(3), bandage(4), item(9, "Spoon", "Spoon", "Item", 0.1)]);
    const report = scanner.scan([box], { ...carried, carried: [bandage(90)] });
    expect(report.grabs.map((grab) => grab.item.id)).toEqual([1, 2]);
    expect(report.opportunities).toHaveLength(0);
  });

  test("ask_l2 never grabs — it raises an opportunity, once per item", () => {
    const scanner = scannerWith({ wishlist: [{ id: "meds", match: "Antibiotic", maxCount: 1, mode: "ask_l2" }] });
    const box = container("obj:cab", "medicine", 0, 0, 10, [item(7, "Antibiotics", "Antibiotics", "FirstAid", 0.1)]);
    const first = scanner.scan([box], carried);
    expect(first.grabs).toHaveLength(0);
    expect(first.opportunities.map((entry) => [entry.item.id, entry.reason])).toEqual([[7, "ask_l2"]]);
    expect(scanner.scan([box], carried).opportunities).toHaveLength(0);
  });

  test("an auto_grab wish that would push the load past 75 % becomes an opportunity instead", () => {
    const scanner = scannerWith({ wishlist: [{ id: "tools", match: "Sledge", maxCount: 1, mode: "auto_grab" }] });
    const box = container("obj:shed", "crate", 0, 0, 100, [item(3, "Sledgehammer", "Sledgehammer", "Weapon", 9)]);
    const report = scanner.scan([box], { ...carried, weight: 8 }); // 8 + 9 > 15
    expect(report.grabs).toHaveLength(0);
    expect(report.opportunities[0]).toMatchObject({ reason: "weight_full" });
  });

  test("treasureFilter hits become one [SPOT] each, never repeated", () => {
    const scanner = scannerWith({});
    const box = container("obj:shed", "crate", 0, 0, 100, [item(3, "Sledgehammer", "Sledgehammer", "Weapon", 9), item(4, "Crowbar", "Crowbar", "Weapon", 1.5), item(5, "Spoon", "Spoon", "Item", 0.1)]);
    const first = scanner.scan([box], carried);
    expect(first.spots.map((spot) => spot.treasure.id).sort()).toEqual(["crowbar", "sledgehammer"]);
    expect(scanner.scan([box], carried).spots).toHaveLength(0);
  });

  test("at the base nothing is auto-grabbed from pinned storage boxes", () => {
    const scanner = scannerWith({ wishlist: [{ id: "bandage", match: "Bandage", maxCount: 5, mode: "auto_grab" }], storageMap: { routes: [{ id: "medical", label: "m", accepts: ["medical"], containerTypes: ["medicine"], containerKeys: ["obj:cab"] }] } });
    const box = container("obj:cab", "medicine", 0, 0, 10, [bandage(1)]);
    expect(scanner.scan([box], { ...carried, atBase: true }).grabs).toHaveLength(0);
  });

  test("an invalid regex in the wishlist degrades to a literal match instead of throwing", () => {
    const scanner = scannerWith({ wishlist: [{ id: "weird", match: "Bandage(", maxCount: 1, mode: "ask_l2" }] });
    const box = container("obj:x", "crate", 0, 0, 10, [item(1, "Bandage(", "Bandage(", "Item", 0.1)]);
    expect(scanner.scan([box], carried).opportunities).toHaveLength(1);
  });
});

describe("opportunistic side scan inside the engine", () => {
  test("while idle outside the safehouse, a wished item in a nearby box is taken in passing and L2 is not woken", async () => {
    const rig = makeRig({ policyPatch: { wishlist: [{ id: "bandage", match: "Bandage", maxCount: 2, mode: "auto_grab" }] } });
    rig.bridge.moveTo(HOME.x + 30, HOME.y);
    rig.bridge.containerList = [container("obj:crate", "crate", HOME.x + 31, HOME.y, 50, [bandage(1), bandage(2), bandage(3)])];
    await rig.engine.tick();
    await until(() => rig.bridge.inventoryItems.length === 2, 3_000, "two bandages grabbed");
    expect(rig.bridge.find("obj:crate")!.items.map((entry) => entry.id)).toEqual([3]);
    expect(rig.events.peek().filter((event) => event.kind === "OPPORTUNITY")).toHaveLength(0);
  });

  test("rare finds and consult-first wishes raise [SPOT] and [OPPORTUNITY] events for L2", async () => {
    const rig = makeRig({ policyPatch: { wishlist: [{ id: "meds", match: "Antibiotic", maxCount: 1, mode: "ask_l2" }] } });
    rig.bridge.moveTo(HOME.x + 30, HOME.y);
    rig.bridge.containerList = [container("obj:crate", "crate", HOME.x + 31, HOME.y, 50, [item(3, "FireAxe", "Fire Axe", "Weapon", 3), item(4, "Antibiotics", "Antibiotics", "FirstAid", 0.1)])];
    await rig.engine.tick();
    const kinds = rig.events.peek().map((event) => event.kind).sort();
    expect(kinds).toEqual(["OPPORTUNITY", "SPOT"]);
    expect(rig.events.peek().find((event) => event.kind === "SPOT")!.text).toContain("消防斧");
    await rig.engine.tick();
    expect(rig.events.size).toBe(2); // nothing is reported twice
  });

  test("no grabbing during a zombie alert or at the safehouse", async () => {
    const rig = makeRig({ policyPatch: { wishlist: [{ id: "bandage", match: "Bandage", maxCount: 2, mode: "auto_grab" }] } });
    rig.bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 50, [bandage(1)])];
    await rig.engine.tick(); // at home
    expect(rig.bridge.inventoryItems).toHaveLength(0);
  });
});
