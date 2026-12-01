import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildingEntry, SectorEntry, TopologyBuilding, TopologyOpening } from "../src/bridge-types";
import { MapLedger, VISIT_GAP_MS } from "../src/map-ledger";
import { compilePlan } from "../src/plan-dag";
import { readSituation } from "../src/situation";
import { chooseFence, fenceAnchors, fenceLine, floorLabel, pickOpenDirection, sectorLines, topologyLines } from "../src/terrain";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { FakeCerebellum } from "./fake-cerebellum";

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-ledger-"));
  dirs.push(dir);
  return join(dir, "map-ledger.json");
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const clock = (start = Date.parse("2026-12-01T01:00:00Z")) => {
  const state = { t: start };
  return { state, now: () => new Date(state.t) };
};

describe("map ledger: what this life learned about the neighbourhood", () => {
  test("one record per building: a second sighting or a second visit within the gap does not count twice", () => {
    const time = clock();
    const ledger = new MapLedger({ file: null, generation: () => 1, now: time.now });
    ledger.see("4151", { x: 135, y: 100 });
    ledger.see("4151", { x: 135, y: 100 });
    ledger.visit("4151");
    ledger.visit("4151");
    time.state.t += VISIT_GAP_MS - 1;
    ledger.visit("4151");
    expect(ledger.list()).toHaveLength(1);
    expect(ledger.get("4151")).toMatchObject({ visits: 1, x: 135, y: 100 });
    time.state.t += 2;
    ledger.visit("4151");
    expect(ledger.get("4151")!.visits).toBe(2);
  });

  test("a house is 已搜空 once something was looted there and every box seen is empty; seeing loot again takes the mark back", () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    ledger.observeContainers("9", [{ key: "obj:a", count: 3 }, { key: "obj:b", count: 1 }]);
    expect(ledger.get("9")).toMatchObject({ remaining: 4, searchedOut: false });
    ledger.recordLoot("9", { containerKey: "obj:a", taken: 3, left: 0 });
    expect(ledger.get("9")).toMatchObject({ remaining: 1, searchedOut: false, lootRuns: 1 });
    ledger.recordLoot("9", { containerKey: "obj:b", taken: 1, left: 0 });
    expect(ledger.get("9")).toMatchObject({ remaining: 0, searchedOut: true, lootRuns: 2 });
    expect(ledger.tag("9")).toBe("已搜空");
    ledger.observeContainers("9", [{ key: "obj:c", count: 2 }]); // a new box with things in it
    expect(ledger.tag("9")).toBeNull();
    // three empty boxes seen with no loot step at all is the same (somebody else emptied it)
    ledger.observeContainers("10", [{ key: "a", count: 0 }, { key: "b", count: 0 }, { key: "c", count: 0 }]);
    expect(ledger.tag("10")).toBe("已搜空");
    ledger.observeContainers("11", [{ key: "a", count: 0 }]);
    expect(ledger.tag("11")).toBeNull();
  });

  test("a house with no way in is 全锁, and a visit later (a way was found) lifts it", () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    ledger.markLocked("77");
    expect(ledger.tag("77")).toBe("全锁");
    expect(ledger.openLeads().map((record) => record.id)).not.toContain("77");
    ledger.visit("77");
    expect(ledger.tag("77")).toBeNull();
  });

  test("clues are deduplicated by kind and place (a car that moved a metre is the same car), newest first, capped", () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    expect(ledger.noteClue({ kind: "vehicle", x: 100, y: 100, note: "车" })).toBe(true);
    expect(ledger.noteClue({ kind: "vehicle", x: 101, y: 99, note: "车" })).toBe(false);
    expect(ledger.noteClue({ kind: "water", x: 100, y: 100, note: "水" })).toBe(true);
    expect(ledger.noteClue({ kind: "vehicle", x: 140, y: 100, note: "另一辆" })).toBe(true);
    expect(ledger.clues().map((clue) => clue.kind)).toEqual(["vehicle", "water", "vehicle"]);
    for (let i = 0; i < 60; i++) ledger.noteClue({ kind: "tools", x: 1000 + i * 10, y: 0, note: "工具房" });
    expect(ledger.clues().length).toBe(40);
  });

  test("the safehouse's supplies are one brief that is replaced, not appended", () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    ledger.noteSafehouse({ food: 3, drink: 2, medical: 1, weapons: 1, clothing: 0, other: 9, containers: 4 });
    ledger.noteSafehouse({ food: 5, drink: 2, medical: 0, weapons: 1, clothing: 2, other: 12, containers: 4 });
    expect(ledger.safehouseSupplies()).toMatchObject({ food: 5, medical: 0, clothing: 2, containers: 4 });
  });

  test("it is persisted to the file and read back; a damaged file starts empty", () => {
    const file = tempFile();
    const ledger = new MapLedger({ file, generation: () => 3 });
    ledger.visit("4151", { x: 135, y: 100 });
    ledger.markLocked("77");
    ledger.noteClue({ kind: "water", x: 1, y: 2, note: "水" });
    const again = new MapLedger({ file, generation: () => 3 });
    expect(again.get("4151")).toMatchObject({ visits: 1 });
    expect(again.tag("77")).toBe("全锁");
    expect(again.clues()).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).generation).toBe(3);
    // a file nobody can read is not worth stopping for
    writeFileSync(file, "{ not json");
    expect(new MapLedger({ file, generation: () => 3 }).list()).toEqual([]);
  });

  test("a new generation starts from a clean ledger: in memory at once, on disk with the next change, and an old file is ignored", () => {
    const file = tempFile();
    let generation = 1;
    const ledger = new MapLedger({ file, generation: () => generation });
    ledger.visit("4151");
    ledger.markLocked("77");
    ledger.noteSafehouse({ food: 1, drink: 1, medical: 1, weapons: 1, clothing: 1, other: 1, containers: 1 });
    expect(ledger.summary()).toMatchObject({ generation: 1, buildings: 2, allLocked: 1 });
    generation = 2;
    expect(ledger.list()).toEqual([]);
    expect(ledger.safehouseSupplies()).toBeNull();
    expect(ledger.summary()).toMatchObject({ generation: 2, buildings: 0 });
    ledger.visit("999");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ generation: 2 });
    expect(new MapLedger({ file, generation: () => 2 }).list().map((record) => record.id)).toEqual(["999"]);
    // a file written for another life is not read by this one
    expect(new MapLedger({ file, generation: () => 7 }).list()).toEqual([]);
  });
});

// ---- the semantic space as the thinking layer reads it -------------------------------------------------------------------

const opening = (kind: TopologyOpening["kind"], x: number, y: number, state: Partial<TopologyOpening["state"]> = {}, extra: Partial<TopologyOpening> = {}): TopologyOpening => ({
  kind,
  x,
  y,
  side: "N",
  from: { x, y: y + 1, roomDefId: "1", room: "kitchen", outside: false },
  to: { x, y, roomDefId: null, room: null, outside: true },
  state: { open: false, locked: false, edgeKind: "door_openable", ...state },
  passableNow: !state.locked,
  reachable: true,
  ...extra,
});

const topoBuilding = (id: string, extra: Partial<TopologyBuilding> = {}): TopologyBuilding => ({
  buildingDefId: id,
  x: 130,
  y: 95,
  w: 10,
  h: 10,
  bearing: "E",
  distance: 28,
  usableEntrances: 2,
  usableEntrancesBeyondScan: 0,
  lockedOrBlockedDoors: 1,
  climbableWindows: 1,
  openWalls: 0,
  residential: true,
  entrances: [],
  ...extra,
});

const sector = (dir: SectorEntry["dir"], clearDist: number, extra: Partial<SectorEntry> = {}): SectorEntry => ({ dir, clearDist, blockedBy: clearDist >= 20 ? "none" : "wall", firstWallDist: null, lowFenceDist: null, doorDist: null, doorState: null, windowDist: null, indoorOutdoorToggleDist: null, zombies: 0, nearestZombie: null, ...extra });
const ring = (clear: Partial<Record<SectorEntry["dir"], number>>, extra: Partial<Record<SectorEntry["dir"], Partial<SectorEntry>>> = {}): SectorEntry[] =>
  (["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const).map((dir) => sector(dir, clear[dir] ?? 20, extra[dir]));

describe("[现场]: topology, eight sectors, fences and the buildings around, fused with the ledger", () => {
  function rig() {
    const bridge = new FakeBridge({ multiplayer: false, roomName: "kitchen" });
    bridge.player.buildingDefId = "4151";
    bridge.buildingList = [
      { buildingId: 2, defId: 4152, buildingDefId: "4152", residential: true, loaded: true, playerInside: false, roomTypes: { bedroom: 2 }, minX: 130, maxX: 140, minY: 95, maxY: 105, centerX: 135, centerY: 100, distance: 0, distanceToCenter: 0, zombiesInside: 2, zombiesAround6: 1, entrances: { doors: 2, doorsUnlocked: 1, windows: 1, windowsClimbable: 1, list: [] } } as unknown as BuildingEntry,
      { buildingId: 3, defId: 4153, buildingDefId: "4153", residential: false, loaded: true, playerInside: false, roomTypes: { pharmacy: 1 }, minX: 90, maxX: 96, minY: 70, maxY: 78, centerX: 93, centerY: 74, distance: 0, distanceToCenter: 0, zombiesInside: 0, zombiesAround6: 0, entrances: { doors: 1, doorsUnlocked: 0, windows: 0, windowsClimbable: 0, list: [] } } as unknown as BuildingEntry,
    ];
    bridge.cerebellum.topologyData = {
      reachableRooms: [
        { roomDefId: "1", name: "kitchen", buildingDefId: "4151", floor: 0, areaSquares: 12, dist: 0, zombies: 0 },
        { roomDefId: "2", name: "livingroom", buildingDefId: "4151", floor: 0, areaSquares: 30, dist: 4, zombies: 1 },
        { roomDefId: "3", name: "bedroom", buildingDefId: "4151", floor: 0, areaSquares: 20, dist: 9, zombies: 0 },
        { roomDefId: null, name: "outside", buildingDefId: null, floor: 0, areaSquares: 200, dist: 6, zombies: 0 },
      ],
      openings: [opening("door", 103, 99, { open: false }), opening("window", 98, 101, { open: false, edgeKind: "window_climb" }), opening("door", 100, 95, { locked: true, edgeKind: "door_locked" })],
      buildings: [topoBuilding("4152"), topoBuilding("4153", { bearing: "NW", distance: 31, usableEntrances: 0, climbableWindows: 0, lockedOrBlockedDoors: 1 })],
    };
    bridge.cerebellum.sectorData = ring({ N: 9, NE: 20, E: 2, SE: 6, S: 18, SW: 7, W: 1, NW: 8 }, { E: { blockedBy: "low_fence", zombies: 2, nearestZombie: 5 }, NE: { zombies: 1, nearestZombie: 9 } });
    bridge.cerebellum.fenceData = [FakeCerebellum.fence(2150, 6088, { distance: 6, bearing: "NE", zombiesS1: 3, zombiesS2: 0, suggestedStand: "S2" })];
    return bridge;
  }

  test("the picture says where the character stands, which rooms can be reached through open edges and unlocked doors, and the way out", async () => {
    const text = (await readSituation(rig(), { radius: 8 })).text;
    expect(text).toContain("位置拓扑：在 kitchen（厨房），本栋编号 4151");
    expect(text).toContain("可走到的房间（含经未锁门）：kitchen（厨房）（脚下）、livingroom（客厅） 4 步，里面 1 只怪、bedroom（卧室） 9 步");
    expect(text).toContain("出口：窗(98,101，2 米)关着，能翻（先开再翻）、门(103,99，3 米)关着，能推开");
    expect(text).toContain("另有 1 扇门锁死或封死");
    expect(text).not.toContain("outside");
  });

  test("a house of two floors: every room carries its floor, the upstairs ones say they are reached by the stairs, the flight is listed (bridge 0.7.0 /topology)", async () => {
    const downstairs = rig();
    downstairs.cerebellum.topologyData = {
      ...downstairs.cerebellum.topologyData,
      reachableRooms: [
        { roomDefId: "1", name: "kitchen", buildingDefId: "4151", floor: 0, z: 0, viaStairs: false, areaSquares: 12, dist: 0, zombies: 0 },
        { roomDefId: "2", name: "livingroom", buildingDefId: "4151", floor: 0, z: 0, viaStairs: false, areaSquares: 30, dist: 4, zombies: 0 },
        { roomDefId: "5", name: "bedroom", buildingDefId: "4151", floor: 1, z: 1, viaStairs: true, areaSquares: 11, dist: 14, zombies: 0 },
        { roomDefId: "6", name: "bathroom", buildingDefId: "4151", floor: 1, z: 1, viaStairs: true, areaSquares: 6, dist: 19, zombies: 1 },
        { roomDefId: null, name: "outside", buildingDefId: null, floor: 0, z: 0, viaStairs: false, areaSquares: 200, dist: 6, zombies: 0 },
      ],
      stairs: [{ axis: "N", foot: { x: 2149, y: 6090, z: 0 }, landing: { x: 2149, y: 6086, z: 1 }, bottomTile: { x: 2149, y: 6089, z: 0 }, lowerRoom: "hall", upperRoom: "hall" }],
    };
    const text = (await readSituation(downstairs, { radius: 8 })).text;
    expect(text).toContain("位置拓扑：在 kitchen（厨房）（1楼），本栋编号 4151");
    expect(text).toContain("本栋可达房间：kitchen（厨房）(1楼)（脚下）、livingroom（客厅）(1楼) 4 步、bedroom（卧室）(2楼，走楼梯) 14 步、bathroom（浴室）(2楼，走楼梯) 19 步，里面 1 只怪");
    expect(text).toContain("楼梯：(2149,6090) 1楼 hall（过道）↔2楼 hall（过道）");
    expect(text).not.toContain("可走到的房间（含经未锁门）");
  });

  test("upstairs the same house reads the other way round: the ground-floor rooms are the ones reached by the stairs", () => {
    const lines = topologyLines({
      origin: { x: 2151, y: 6090, z: 1, roomDefId: "5", room: "bedroom", buildingDefId: "4151", inside: true },
      radius: 20, bfsRadius: 20, bfsSquares: 300,
      reachableRooms: [
        { roomDefId: "5", name: "bedroom", buildingDefId: "4151", floor: 1, z: 1, viaStairs: false, areaSquares: 11, dist: 0, zombies: 0 },
        { roomDefId: "1", name: "kitchen", buildingDefId: "4151", floor: 0, z: 0, viaStairs: true, areaSquares: 15, dist: 16, zombies: 0 },
        { roomDefId: "2", name: "livingroom", buildingDefId: "4151", floor: 0, z: 0, viaStairs: true, areaSquares: 30, dist: 9, zombies: 0 },
      ],
      openings: [], fences: [], cached: false, computeMs: 1,
    });
    expect(lines[0]).toContain("在 bedroom（卧室）（2楼）");
    expect(lines[0]).toContain("本栋可达房间：bedroom（卧室）(2楼)（脚下）、livingroom（客厅）(1楼，走楼梯) 9 步、kitchen（厨房）(1楼，走楼梯) 16 步");
    expect(floorLabel(0)).toBe("1楼");
    expect(floorLabel(1)).toBe("2楼");
    expect(floorLabel(-1)).toBe("地下1层");
  });

  test("a one-floor house reads exactly as before (no floor labels, no stairs line)", async () => {
    const text = (await readSituation(rig(), { radius: 8 })).text;
    expect(text).not.toContain("楼梯：");
    expect(text).not.toContain("走楼梯");
  });

  test("the eight sectors: open ones best first, zombies, and what is shut right beside the character — in one or two lines", async () => {
    const text = (await readSituation(rig(), { radius: 8 })).text;
    const lines = text.split("\n");
    const open = lines.find((line) => line.startsWith("八方向通畅："))!;
    expect(open).toContain("南 18 米");
    expect(open.indexOf("南 18")).toBeLessThan(open.indexOf("北 9"));
    expect(open).toContain("direction 用 N/NE/E/SE/S/SW/W/NW");
    const side = lines[lines.indexOf(open) + 1]!;
    expect(side).toContain("有僵尸：东北 1 只（最近 9 米）、东 2 只（最近 5 米）");
    expect(side).toContain("紧邻阻挡：东 2 格就是矮护栏、西 1 格就是墙");
    expect(sectorLines(null)).toEqual([]);
  });

  test("the tactical ground: the fence with its coordinates, the way it lies and which side to stand on", async () => {
    const situation = await readSituation(rig(), { radius: 8 });
    expect(situation.text).toContain("战术地形（combat 的 lure_to_fence 自动借最近的可用护栏，不用写坐标）：矮护栏，东北 6 米，怪在南侧→站北侧");
    expect(situation.knownKeys.fences).toEqual([{ x: 2150, y: 6088 }]);
    // the plan compiler checks a lure against exactly these
    const ok = compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence", fence: { x: 2150, y: 6088 } } }] }, { knownKeys: situation.knownKeys });
    expect(ok.ok).toBe(true);
    const wrong = compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence", fence: { x: 1, y: 1 } } }] }, { knownKeys: situation.knownKeys });
    // an off or stale coordinate is never a reason to refuse the plan (the executor snaps to the nearest fence); no fence at all still is
    expect(wrong.ok).toBe(true);
    expect(compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence" } }] }, { knownKeys: { ...situation.knownKeys, fences: [] } }).ok).toBe(false);
  });

  test("the buildings around: id, bearing, how many unlocked doors can really be reached, windows, who is in and around, and the ledger's marks", async () => {
    const bridge = rig();
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    ledger.markLocked("4153");
    ledger.recordLoot("4152", { containerKey: "obj:a", taken: 2, left: 0 });
    ledger.observeContainers("4152", [{ key: "obj:a", count: 0 }]);
    const text = (await readSituation(bridge, { radius: 8, ledger, safehouse: { name: "家", x: 100, y: 100, z: 0, radius: 6, buildingId: 7, buildingDefId: "4151" } })).text;
    expect(text).toContain("周边建筑（enter_building 抄“编号”");
    const first = text.split("\n").find((line) => line.includes("编号 4152"))!;
    expect(first).toContain("民宅｜东边 28 米｜可进：2 扇未锁门可达、1 扇窗可翻（要 allowWindow）、1 扇锁死｜屋内 2 只、周边 1 只");
    expect(first).toContain("〔已搜空〕");
    const second = text.split("\n").find((line) => line.includes("编号 4153"))!;
    expect(second).toContain("没有走得到的未锁门");
    expect(second).toContain("〔全锁〕");
    expect(text).toContain("地图账本：进过");
    expect(text).toContain("搜空 1 栋、全锁 1 栋");
  });

  test("the safehouse is marked 自家安全屋 on its own line, and what it holds is a brief the ledger keeps", async () => {
    const bridge = rig();
    bridge.player.buildingDefId = "4151";
    bridge.cerebellum.topologyData = { ...bridge.cerebellum.topologyData, buildings: [topoBuilding("4151", { x: 95, y: 95, distance: 3, bearing: "N" })] };
    bridge.containerList = [container("obj:fridge", "fridge", HOME.x + 1, HOME.y, 20, [item(1, "Apple", "Apple", "Food", 0.4, { food: {} }), item(2, "Water", "Water", "Drink", 0.5, { fluid: { amount: 1, capacity: 1, cleanWater: true } as never }), item(3, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true } })])];
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    const home = { name: "家", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingId: 7, buildingDefId: "4151" };
    const text = (await readSituation(bridge, { radius: 8, ledger, safehouse: home })).text;
    expect(text).toContain("自家安全屋");
    expect(text).toContain("安全屋存货：食物 1、饮水 1、医疗 1");
    expect(ledger.tag("4151")).toBeNull(); // home is never searched out
  });

  test("a look teaches the ledger: the building stood in (a visit and what its boxes hold), cars, water, a pharmacy seen on the way", async () => {
    const bridge = rig();
    bridge.containerList = [container("obj:drawer", "dresser", HOME.x + 1, HOME.y, 20, [item(1, "Pen", "Pen", "Misc", 0.1)]), container("veh:car:trunk", "TruckBed", HOME.x + 5, HOME.y, 100)];
    bridge.fixtureList = [{ kind: "water", name: "水槽", x: HOME.x + 2, y: HOME.y, z: 0, distance: 0, state: "有水" }];
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    await readSituation(bridge, { radius: 8, ledger });
    expect(ledger.get("4151")).toMatchObject({ visits: 1, remaining: 1 });
    const kinds = ledger.clues().map((clue) => clue.kind);
    expect(kinds).toContain("vehicle");
    expect(kinds).toContain("water");
    expect(kinds).toContain("medical");
    expect(ledger.get("4152")).toBeDefined(); // seen from outside
    // looking again at the same room changes nothing
    const before = JSON.stringify(ledger.list());
    await readSituation(bridge, { radius: 8, ledger });
    expect(JSON.stringify(ledger.list())).toBe(before);
  });

  test("a bridge older than 0.7.0 (no /topology, /sectors, /fences) still gets the plain picture, with the plain building line", async () => {
    const bridge = rig();
    bridge.cerebellum.missing = true;
    const situation = await readSituation(bridge, { radius: 8 });
    expect(situation.text).not.toContain("位置拓扑");
    expect(situation.text).not.toContain("八方向通畅");
    expect(situation.text).not.toContain("战术地形");
    expect(situation.text).toContain("周边：2 栋");
    expect(situation.text).toContain("编号 4152");
    expect(situation.knownKeys.fences).toBeUndefined();
    // no fence knowledge means no refusal either
    expect(compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence" } }] }, { knownKeys: situation.knownKeys }).ok).toBe(true);
  });

  test("the plan compiler checks building ids, beds and door keys of the new actions against the picture", async () => {
    const bridge = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y)];
    bridge.addBed("bed:1", "goodBed", HOME.x + 2, HOME.y);
    const { knownKeys } = await readSituation(bridge, { radius: 8 });
    expect(knownKeys.buildings).toEqual(expect.arrayContaining(["4152", "4153"]));
    const unknown = compilePlan({ nodes: [{ action: { type: "enter_building", buildingDefId: "999999" } }] }, { knownKeys });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues.join(" ")).toContain("不在 [现场] 的周边建筑里");
    expect(compilePlan({ nodes: [{ action: { type: "enter_building", buildingDefId: "4152" } }] }, { knownKeys }).ok).toBe(true);
    const door404 = compilePlan({ nodes: [{ action: { type: "combat", stance: "hold_doorway", doorKey: "door:nope" } }] }, { knownKeys });
    expect(door404.ok).toBe(false);
    expect(compilePlan({ nodes: [{ action: { type: "combat", stance: "hold_doorway", doorKey: "door:front" } }] }, { knownKeys }).ok).toBe(true);
    const bed = compilePlan({ nodes: [{ action: { type: "approach", target: { kind: "bed", key: "obj:9,9,0:bed" } } }] }, { knownKeys: { ...knownKeys, beds: ["obj:1,1,0:bed"] } });
    expect(bed.ok).toBe(false);
  });
});

describe("terrain readers", () => {
  test("pickOpenDirection prefers a far, zombie-free wedge and skips shut ones; with nothing open it says so", () => {
    const reply = { origin: { x: 0, y: 0, z: 0 }, range: 20, sectors: ring({ N: 3, NE: 8, E: 12, SE: 5, S: 2, SW: 18, W: 16, NW: 4 }, { SW: { zombies: 2, nearestZombie: 4 } }) };
    expect(pickOpenDirection(reply)).toBe("W");
    expect(pickOpenDirection(reply, { avoid: ["W"] })).toBe("E");
    expect(pickOpenDirection({ ...reply, sectors: ring({ N: 1, NE: 1, E: 1, SE: 1, S: 1, SW: 1, W: 1, NW: 1 }) })).toBeNull();
    expect(pickOpenDirection(null)).toBeNull();
  });

  test("fences: the one asked for within a tile, else the nearest standable one; none is none", () => {
    const reply = { origin: { x: 0, y: 0, z: 0 }, radius: 16, count: 2, fences: [FakeCerebellum.fence(10, 10, { distance: 4 }), FakeCerebellum.fence(20, 20, { distance: 9 })] };
    expect(chooseFence(reply, { x: 20, y: 21 })!.x).toBe(20);
    expect(chooseFence(reply)!.x).toBe(10);
    expect(chooseFence({ ...reply, fences: [] })).toBeNull();
    expect(fenceAnchors(reply).map((anchor) => anchor.x)).toEqual([10, 20]);
    expect(fenceLine([])).toBeNull();
  });

  test("an outdoor character gets the doors and windows beside it, not a room list", () => {
    const lines = topologyLines({ origin: { x: 100, y: 100, z: 0, roomDefId: null, room: null, buildingDefId: null, inside: false }, radius: 20, bfsRadius: 20, bfsSquares: 10, reachableRooms: [], openings: [opening("door", 103, 99)], fences: [], cached: false, computeMs: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("在室外");
    expect(lines[0]).toContain("门(103,99)关着，能推开");
  });
});
