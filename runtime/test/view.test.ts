import { describe, expect, test } from "bun:test";
import type { BuildingEntry, PlayerState } from "../src/bridge-types";
import { briefTaskEnd, briefTaskStart, describeAbort, TASK_NAMES } from "../src/briefs";
import { ExploredBuildings } from "../src/explored";
import { FeedLog } from "../src/feed";
import { PolicyStore } from "../src/policy";
import { safehouseFromState, scanStorage } from "../src/safehouse";
import { buildCharacterView, buildRadar, compassWord, injuryLines, regionLabel, runStateOf, strategyView } from "../src/view";
import { container, FakeBridge, HOME } from "./fake-bridge";
import { makeRig } from "./harness";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stateOf = async (overrides: Partial<PlayerState> = {}): Promise<PlayerState> => ({ ...(await new FakeBridge().state()), ...overrides });

describe("character view for the header and status card", () => {
  test("satiety and hydration are 1 - hunger / 1 - thirst; weight warns only past the 75 % return line", async () => {
    const rig = makeRig();
    const light = await stateOf({ health: 0.87, hunger: 0.37, thirst: 0.6, inventoryWeight: 10, maxWeight: 20 });
    const view = buildCharacterView(rig.engine.status(), light, rig.policy.get());
    expect(view).toMatchObject({ health: 87, satiety: 63, hydration: 40, weight: { current: 10, max: 20, ratio: 0.5, returnLine: 0.75, over: false } });
    const heavy = buildCharacterView(rig.engine.status(), await stateOf({ inventoryWeight: 15.2, maxWeight: 20 }), rig.policy.get());
    expect(heavy.weight).toMatchObject({ over: true });
    expect(buildCharacterView(rig.engine.status(), await stateOf({ inventoryWeight: 15, maxWeight: 20 }), rig.policy.get()).weight!.over).toBe(false); // exactly on the line is not over
  });

  test("the three run states and their labels", () => {
    expect(runStateOf({ paused: false, loggedOut: false, online: true })).toBe("active");
    expect(runStateOf({ paused: true, loggedOut: false, online: true })).toBe("paused");
    expect(runStateOf({ paused: false, loggedOut: true, online: false })).toBe("logged_out");
    expect(runStateOf({ paused: false, loggedOut: false, online: false })).toBe("offline");
    const rig = makeRig();
    const status = rig.engine.status();
    expect(buildCharacterView(status, null, rig.policy.get())).toMatchObject({ runState: "offline", runStateLabel: "未在游戏中", health: null, weight: null, region: "未知", gameDay: null });
    expect(buildCharacterView({ ...status, online: true }, null, rig.policy.get()).runStateLabel).toBe("代管中");
    expect(buildCharacterView({ ...status, paused: true }, null, rig.policy.get()).runStateLabel).toBe("已暂停（手动接管）");
    expect(buildCharacterView({ ...status, loggedOut: true }, null, rig.policy.get()).runStateLabel).toBe("已安全退服");
  });

  test("game day and clock come from the state; the area is named, never bare coordinates", async () => {
    const rig = makeRig();
    const home = await stateOf({ gameDay: 3, gameTime: "1993-07-11 09:05" });
    const view = buildCharacterView(rig.engine.status(), home, rig.policy.get());
    expect(view).toMatchObject({ gameDay: 3, clock: "09:05", region: "测试屋（厨房）", focus: "出门搜刮" });
    const policy = rig.policy.get();
    expect(regionLabel(await stateOf({ x: HOME.x + 40, y: HOME.y, isOutside: true, roomName: null, buildingId: null }), policy)).toBe("测试屋东侧 40 米外");
    expect(regionLabel(await stateOf({ x: HOME.x, y: HOME.y - 30, isOutside: true, roomName: null, buildingId: null }), policy)).toBe("测试屋北侧 30 米外");
    expect(regionLabel(await stateOf({ x: HOME.x + 2, y: HOME.y, isOutside: true, roomName: null, buildingId: null }), policy)).toBe("测试屋门口"); // outside is never "at home", however close
    expect(regionLabel(await stateOf({ x: HOME.x + 40, y: HOME.y, isOutside: false, roomName: "bedroom", buildingId: 9 }), policy)).toBe("室内（卧室）");
    for (const label of ["测试屋东侧 40 米外", "室内（卧室）", "测试屋（厨房）"]) expect(label).not.toMatch(/\d+\s*,\s*\d+/);
    expect(compassWord({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("东");
    expect(compassWord({ x: 0, y: 0 }, { x: 0, y: -10 })).toBe("北");
    expect(compassWord({ x: 0, y: 0 }, { x: -7, y: 7 })).toBe("西南");
  });

  test("a strategy change note reaches the page without engine code names", () => {
    const store = new PolicyStore(null);
    store.updateStrategy({ scavengeRadius: 40 }, "按指示出门搜刮，先把重心改成 scavenge");
    const meta = strategyView(store.get()).scavengeRadius.meta;
    expect(meta.reason).toBe("按指示出门搜刮，先把重心改成搜刮");
    expect(meta.reason).not.toMatch(/scavenge|L[012]\b/);
  });

  test("injuries are plain Chinese with the bandage state", () => {
    expect(injuryLines([{ part: "Hand_L", bleeding: true }, { part: "ForeArm_R", scratched: true, bandaged: true }, { part: "Foot_R", stitched: true }])).toEqual(["左手出血（未包扎）", "右前臂擦伤（已包扎）"]);
  });
});

describe("radar model", () => {
  const building = (defId: number, x: number, y: number, extra: Partial<BuildingEntry> = {}): BuildingEntry => ({ buildingId: defId, defId, residential: true, loaded: true, playerInside: false, roomTypes: {}, minX: x - 3, maxX: x + 3, minY: y - 3, maxY: y + 3, centerX: x, centerY: y, distance: 5, distanceToCenter: 8, zombiesInside: 0, zombiesAround6: 0, entrances: { doors: 1, doorsUnlocked: 1, windows: 0, windowsClimbable: 0, list: [] }, ...extra });

  test("zombies, houses with their ledger status, and the nearest threat that counts (walled-off ones do not)", async () => {
    const rig = makeRig();
    const explored = new ExploredBuildings(null);
    explored.set(2, "cleared");
    const state = await stateOf({
      nearestZombies: [
        { distance: 3, x: 1, y: 1, floor: 0, targetsPlayer: false, visible: false, sameBuilding: false },
        { distance: 6, x: 2, y: 2, floor: 0, targetsPlayer: true, visible: true, sameBuilding: true },
        { distance: 9, x: 3, y: 3, floor: 0, targetsPlayer: false, visible: true, sameBuilding: false },
        { distance: 4, x: 3, y: 3, floor: 1, targetsPlayer: false },
      ],
    });
    const radar = buildRadar(state, rig.policy.get(), [building(1, 120, 100), building(2, 80, 100), building(3, 100, 70, { residential: false })], explored);
    expect(radar.zombies).toHaveLength(3); // the one upstairs is not on this floor
    expect(radar.nearestThreat).toEqual({ distance: 6, indoors: 1 });
    expect(radar.buildings.map((entry) => [entry.id, entry.status])).toEqual([[1, "unvisited"], [2, "cleared"]]);
    expect(radar.safehouse).toMatchObject({ name: "测试屋", radius: 6 });
    expect(radar.scavengeRadius).toBe(30);
    expect(buildRadar(null, rig.policy.get(), [], explored)).toMatchObject({ player: null, zombies: [], nearestThreat: null });
  });
});

describe("strategy view and briefs", () => {
  test("every strategy item carries value, lock and the change stamp", () => {
    const store = new PolicyStore(null);
    store.updateStrategy({ focus: "rest" }, "受伤了先养着");
    const view = strategyView(store.get());
    expect(view.focus).toMatchObject({ value: "rest", locked: false, meta: { updatedBy: "assistant", reason: "受伤了先养着" } });
    expect(view.curfew).toMatchObject({ locked: true });
    expect(view.noSmashGlass).toMatchObject({ value: true, locked: true });
    expect(view.safehouse).toBeNull();
  });

  test("task briefs are plain Chinese with no engine words", () => {
    for (const name of Object.values(TASK_NAMES)) expect(name).not.toMatch(/L[012]|Bridge|compact|stateSeq|SSE|policy|Guarded/i);
    expect(briefTaskStart("scavenge_neighborhood", "l2")).toBe("开始：出门逐栋搜刮附近民宅");
    expect(briefTaskStart("shelter_and_lock", "l0")).toBe("自动：回安全屋并锁好门窗");
    expect(briefTaskEnd("scavenge_neighborhood", { status: "done", detail: { taken: ["a", "b"], cleared: [1] } })).toBe("出门逐栋搜刮附近民宅完成：搜完1栋，拿到2件");
    expect(briefTaskEnd("unload_to_base", { status: "done", detail: { moved: 5 } })).toBe("把东西整理进基地仓库完成：入库5件");
    expect(briefTaskEnd("shelter_and_lock", { status: "failed", detail: { reason: "unreachable" } })).toBe("回安全屋并锁好门窗没做成：走不到那里");
    expect(briefTaskEnd("scavenge_nearby", { status: "aborted" }, "curfew 20-6")).toBe("搜刮安全屋周边的箱柜被打断：到宵禁时间了");
    expect(describeAbort("zombie inside the 8-tile warning distance")).toBe("附近有僵尸靠近");
    expect(describeAbort("preempted by shelter_and_lock")).toBe("先去回安全屋并锁好门窗");
    expect(describeAbort("paused by control")).toBe("已暂停代管");
  });
});

describe("feed and neighbourhood ledger", () => {
  test("the feed keeps order, notifies listeners, caps its length and replays what a reconnecting page missed", () => {
    const feed = new FeedLog(() => new Date("2026-11-28T09:00:00Z"));
    const seen: string[] = [];
    feed.onPush((item) => seen.push(`${item.kind}:${item.text}`));
    feed.push("pub", "  在吗 ", { author: "阿狸" });
    feed.push("assistant", "回屋了");
    const third = feed.push("user", "盘点食物");
    expect(seen).toEqual(["pub:在吗", "assistant:回屋了", "user:盘点食物"]);
    expect(feed.recent(2).map((item) => item.id)).toEqual([2, 3]);
    expect(feed.since(1).map((item) => item.id)).toEqual([2, third.id]);
    for (let i = 0; i < 400; i++) feed.push("assistant", `n${i}`);
    expect(feed.recent(1000)).toHaveLength(300);
  });

  test("the ledger is persisted atomically and survives a restart; a damaged file starts empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-explored-"));
    try {
      const file = join(dir, "explored-buildings.json");
      const ledger = new ExploredBuildings(file, () => new Date("2026-11-28T09:00:00Z"));
      ledger.set(5, "cleared", { x: 10, y: 20, note: "拿到3件" });
      ledger.set(6, "locked_all");
      ledger.set(7, "skipped_danger");
      ledger.set(7, "unvisited"); // back to the implicit default: not stored
      expect(JSON.parse(readFileSync(file, "utf8")).buildings.map((entry: { id: number }) => entry.id)).toEqual([5, 6]);
      const reloaded = new ExploredBuildings(file);
      expect(reloaded.statusOf(5)).toBe("cleared");
      expect(reloaded.get(5)).toMatchObject({ x: 10, y: 20, note: "拿到3件" });
      expect(reloaded.summary()).toEqual({ unvisited: 0, cleared: 1, skipped_danger: 0, locked_all: 1 });
      expect(reloaded.statusOf(99)).toBe("unvisited");
      writeBroken(file);
      expect(new ExploredBuildings(file).list()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function writeBroken(file: string) {
  require("node:fs").writeFileSync(file, "{not json", "utf8");
}

describe("set the current building as the safehouse", () => {
  test("fridges, cupboards, shelves and boxes in range are pinned to the first route that takes them; appliances, vehicles and far boxes are not", () => {
    const store = new PolicyStore(null);
    const boxes = [
      container("obj:fridge", "fridge", 101, 100, 20),
      container("obj:freezer", "freezer", 102, 100, 20),
      container("obj:cupboard", "cupboard", 103, 101, 20),
      container("obj:shelf", "shelves", 104, 100, 20),
      container("obj:books", "bookshelf", 100, 103, 20),
      container("obj:med", "medicine", 100, 104, 10),
      container("obj:crate", "crate", 99, 99, 40),
      container("obj:wardrobe", "wardrobe", 98, 100, 40),
      container("obj:micro", "microwave", 101, 101, 5),
      container("obj:far", "fridge", 160, 100, 20),
      container("vehicle:3:TruckBed", "TruckBed", 101, 102, 60),
      container("floor:100,100,0", "floor", 100, 100, 0),
      container("obj:upstairs", "crate", 100, 100, 40, [], 1),
    ];
    const scan = scanStorage(boxes, store.get().storageMap, { x: 100, y: 100, z: 0 }, 8, store.get().hardSafety.forbiddenApplianceTypes);
    const keys = Object.fromEntries(scan.storageMap.routes.map((route) => [route.id, route.containerKeys]));
    expect(keys).toEqual({
      perishable: ["obj:fridge", "obj:freezer"],
      dry_food: ["obj:cupboard", "obj:shelf"],
      medical: ["obj:med"],
      books: ["obj:books"],
      gear: ["obj:crate"],
    });
    expect(scan.storageMap.fallback.containerKeys).toEqual(["obj:wardrobe"]);
    expect(scan.summary.find((entry) => entry.id === "perishable")).toMatchObject({ containers: 2 });
    // everything else about the storage map is kept
    expect(scan.storageMap.vehicleKeepBlacklist).toEqual(store.get().storageMap.vehicleKeepBlacklist);
    expect(scan.storageMap.routes[0]!.label).toBe(store.get().storageMap.routes[0]!.label);
    // pinned keys from an earlier house are dropped, not merged
    const second = scanStorage([], scan.storageMap, { x: 5, y: 5, z: 0 }, 8, []);
    expect(second.storageMap.routes.every((route) => route.containerKeys!.length === 0)).toBe(true);
  });

  test("the safehouse record takes the building the character stands in", async () => {
    const state = await stateOf({ x: 100.26, y: 99.94, z: 0, buildingId: 42 });
    expect(safehouseFromState(state)).toEqual({ name: "安全屋", x: 100.3, y: 99.9, z: 0, radius: 8, buildingId: 42 });
    expect(safehouseFromState(state, { name: " 老家 ", radius: 12 })).toMatchObject({ name: "老家", radius: 12 });
  });
});
