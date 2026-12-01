import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TopologyBuilding } from "../src/bridge-types";
import { compilePlan } from "../src/plan-dag";
import { buildingContaining, readSituation, sameSideOfWalls } from "../src/situation";
import { chooseFence } from "../src/terrain";
import { container, FakeBridge, HOME, item } from "./fake-bridge";
import { FakeCerebellum } from "./fake-cerebellum";

const RUNTIME_ROOT = join(import.meta.dir, "..");

const building = (id: string, x: number, y: number, w = 10, h = 10): TopologyBuilding => ({
  buildingDefId: id, x, y, w, h, bearing: "E", distance: 8, usableEntrances: 1, usableEntrancesBeyondScan: 0, lockedOrBlockedDoors: 0, climbableWindows: 0, openWalls: 0, residential: true, entrances: [],
});

const rig = (outside: boolean, own: string | null) => {
  const bridge = new FakeBridge({ multiplayer: false, roomName: outside ? "" : "kitchen" });
  bridge.player.isOutside = outside;
  bridge.player.buildingDefId = own;
  // the character stands at HOME; building A is the one next door to the east (x 104..114), building B is the one it may stand in (x 92..102)
  bridge.cerebellum.topologyData = { ...bridge.cerebellum.topologyData, buildings: [building("A", 104, 94), building("B", 92, 94)] };
  bridge.containerList = [
    container("obj:shelf-next-door", "bookcase", HOME.x + 5, HOME.y, 20, [item(1, "Book", "Book", "Literature", 0.2)]),
    container("obj:shelf-own", "bookcase", HOME.x - 3, HOME.y, 20, [item(2, "Pen", "Pen", "Misc", 0.1)]),
    container("obj:barrel-yard", "bin", HOME.x, HOME.y + 8, 20, [item(3, "Can", "Can", "Food", 0.3)]),
  ];
  bridge.fixtureList = [
    { kind: "water", name: "水槽", x: HOME.x + 6, y: HOME.y + 1, z: 0, distance: 6, state: "有水" },
    { kind: "water", name: "室外水龙头", x: HOME.x, y: HOME.y + 7, z: 0, distance: 7, state: "有水" },
    { kind: "stove", name: "炉灶", x: HOME.x - 4, y: HOME.y, z: 0, distance: 4, state: "关着" },
  ];
  return bridge;
};

describe("nothing behind a wall is offered: buildings by their bounding boxes", () => {
  test("buildingContaining: [x, x+w) × [y, y+h), null in the open", () => {
    const list = [building("A", 104, 94)];
    expect(buildingContaining(104, 94, list)?.buildingDefId).toBe("A");
    expect(buildingContaining(113.9, 103.9, list)?.buildingDefId).toBe("A");
    expect(buildingContaining(114, 100, list)).toBeNull();
    expect(buildingContaining(103.9, 100, list)).toBeNull();
    expect(buildingContaining(100, 100, undefined)).toBeNull();
  });

  test("sameSideOfWalls without a topology (an older bridge) filters nothing", () => {
    expect(sameSideOfWalls(null, null)(1, 1, false)).toBe(true);
  });

  test("outdoors: the shelf and the sink inside the house next door are not in [现场], not in knownKeys; the yard bin and the outdoor tap are", async () => {
    const situation = await readSituation(rig(true, null), { radius: 10 });
    expect(situation.text).not.toContain("shelf-next-door");
    expect(situation.text).not.toContain("shelf-own");
    expect(situation.text).not.toContain("炉灶");
    expect(situation.text).not.toContain("水槽");
    expect(situation.text).toContain("barrel-yard");
    expect(situation.text).toContain("室外水龙头");
    expect(situation.knownKeys.containers).toEqual(["obj:barrel-yard"]);
  });

  test("indoors: only the same building's boxes and fixtures; the neighbour's shelf and the yard's bin are left out", async () => {
    const bridge = rig(false, "B");
    const situation = await readSituation(bridge, { radius: 10 });
    expect(situation.text).toContain("shelf-own");
    expect(situation.text).toContain("炉灶");
    expect(situation.text).not.toContain("shelf-next-door");
    expect(situation.text).not.toContain("barrel-yard");
    expect(situation.knownKeys.containers).toEqual(["obj:shelf-own"]);
    // and the interaction menus are not read for what was left out
    const read = JSON.stringify(bridge.called("interactList") ?? []);
    expect(read).not.toContain(String(HOME.x + 6));
  });

  test("a stood-in building the topology does not list filters nothing (no guessing)", async () => {
    const situation = await readSituation(rig(false, "Z"), { radius: 10 });
    expect(situation.text).toContain("shelf-next-door");
  });
});

describe("the fence lure never costs a rejected plan", () => {
  const fences = (list: Array<[number, number]>) => ({ ok: true as const, fences: list.map(([x, y]) => FakeCerebellum.fence(x, y, { distance: 5, bearing: "N" })) }) as never;

  test("chooseFence: exact within a tile, else snapped to the nearest to the wanted spot, else the first", () => {
    const reply = fences([[2150, 6088], [2223, 6130], [2300, 6000]]);
    expect(chooseFence(reply, { x: 2223, y: 6131 })?.x).toBe(2223);
    expect(chooseFence(reply, { x: 2226, y: 6136 })?.x).toBe(2223); // off by a few tiles: snaps to the nearest one
    expect(chooseFence(reply, { x: 2290, y: 6010 })?.x).toBe(2300);
    expect(chooseFence(reply)?.x).toBe(2150);
    expect(chooseFence(fences([]), { x: 1, y: 1 })).toBeNull();
  });

  test("lure_to_fence with no fence, an old coordinate or a bad one compiles when a fence is near; with none at all it is refused", () => {
    const known = { doors: [], windows: [], containers: [], items: [], interactionRefs: [], beds: [], buildings: [], fences: [{ x: 2150, y: 6088 }], floor: 0 };
    for (const fence of [undefined, { x: 2223, y: 6136 }, { x: 1 }, "north"]) {
      const result = compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence", ...(fence === undefined ? {} : { fence }) } }] }, { knownKeys: known });
      expect(result.ok).toBe(true);
    }
    const none = compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence" } }] }, { knownKeys: { ...known, fences: [] } });
    expect(none.ok).toBe(false);
  });
});

describe("what the viewer reads", () => {
  test("no 小脑 in the plain words the executor shows (and the unreachable one is plain)", () => {
    const text = readFileSync(join(RUNTIME_ROOT, "src", "dag-executor.ts"), "utf8");
    expect(text).not.toContain("小脑");
    expect(text).toContain("过不去，中间隔着墙、锁着的门或矮护栏");
  });

  test("overlay.css: .branches may shrink inside the card (flex: 1 1 0, min-width: 0) and a capsule never overflows its row", () => {
    const css = readFileSync(join(RUNTIME_ROOT, "public", "overlay.css"), "utf8");
    const branches = /\n\.branches \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(branches).toContain("flex: 1 1 0");
    expect(branches).toContain("min-width: 0");
    const branch = /\n\.branch \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(branch).toContain("max-width: 100%");
    expect(branch).toContain("overflow: hidden");
    expect(branch).toContain("text-overflow: ellipsis");
  });
});
