import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import * as overlay from "../public/overlay.js";
import { BridgeClient, BridgeError } from "../src/bridge-client";
import type { FixtureEntry, GameItem, InteractOption, TvEntry } from "../src/bridge-types";
import { RUNTIME_ROOT } from "../src/config";
import { DagExecutor, isWeakWeapon, WEAK_SHOVE_LIMIT, worthStabbing, type PlanWake } from "../src/dag-executor";
import { EventQueue } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import { compilePlan, planView, type InteractionMap, type InteractionRef } from "../src/plan-dag";
import { PolicyStore } from "../src/policy";
import { fixtureTargets, groupItems, MAX_FIXTURE_TARGETS, MAX_ITEM_CLASSES, prefetchNative, PREFETCH_PACE_MS } from "../src/prefetch";
import { SYSTEM_PROMPT } from "../src/prompt";
import { prefetchVerdict, readSituation } from "../src/situation";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { sleep, until } from "./harness";

// ---- a small fake game: a kitchen with a sink, an oven, a light, a washer, a microwave, and a pack with a few things ----

const opt = (path: number[], label: string, fn: string, extra: Partial<InteractOption> = {}): InteractOption => ({ path, label, fn, class: "direct", available: true, reason: null, children: [], ...extra });
const group = (path: number[], label: string, children: InteractOption[]): InteractOption => ({ path, label, fn: null, class: "group", available: true, reason: null, children });
const fixture = (kind: string, name: string, x: number, y: number, state: string): FixtureEntry => ({ kind, name, x, y, z: 0, distance: 0, state });

const OPEN_CAN = "ISInventoryPaneContextMenu.onOpenCan";
const WEAR = "ISInventoryPaneContextMenu.onWearItems";
const RIP = "ISInventoryPaneContextMenu.onRipClothing";
const WRING = "ISInventoryPaneContextMenu.onWringClothing";
const READ = "ISInventoryPaneContextMenu.onLiteratureItems";
const DRINK = "ISWorldObjectContextMenu.onDrink";
const FILL = "ISWorldObjectContextMenu.onTakeWater";
const TOGGLE_STOVE = "ISWorldObjectContextMenu.onToggleStove";
const STOVE_SETTING = "ISWorldObjectContextMenu.onStoveSetting";
const LIGHT = "ISWorldObjectContextMenu.onToggleLight";

const bleeding = [{ part: "UpperArm_R", bleeding: true, scratched: true }];
const dressing = () => item(900, "RippedSheets", "碎布条", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 1 } });
const jeans = (id = 91, extra: Partial<GameItem> = {}) => item(id, "Trousers_Jeans", "牛仔裤", "Clothing", 0.5, { clothing: { bodyLocation: "Legs", wetness: 0 }, ...extra });

function kitchen(bridge = new FakeBridge({ multiplayer: false })) {
  bridge.player.x = HOME.x;
  bridge.player.y = HOME.y;
  bridge.inventoryItems = [
    item(88, "TinnedChili", "辣椒罐头", "Food", 0.4, { food: { sealed: true, hungerChange: -0.3 } }),
    jeans(91),
    item(95, "Paperback", "平装书", "Literature", 0.3, { book: { pages: 100 } }),
    item(54, "Socks", "短袜", "Clothing", 0.1, { clothing: { bodyLocation: "Socks", wetness: 70 } }),
  ];
  bridge.interactMenus.set("item:88", [opt([1], "开罐", OPEN_CAN), opt([2], "扔掉", "ISInventoryPaneContextMenu.onDropItems"), opt([3], "放置物品", "ISInventoryPaneContextMenu.onPlaceItemOnGround", { class: "needs_cursor", needs: "placeAt" })]);
  bridge.interactMenus.set("item:91", [opt([1], "穿上", WEAR), opt([2], "撕成碎布条", RIP), opt([3], "检查", "ISInventoryPaneContextMenu.onInspectClothing", { class: "panel" })]);
  bridge.interactMenus.set("item:95", [opt([1], "阅读", READ), opt([2], "装备[左手]", "ISInventoryPaneContextMenu.OnSecondWeapon")]);
  bridge.interactMenus.set("item:54", [opt([1], "拧干", WRING), opt([2], "穿上", WEAR)]);
  const x = HOME.x;
  const y = HOME.y;
  bridge.fixtureList = [
    fixture("water", "水槽", x + 1, y + 1, "有水"),
    fixture("stove", "烤箱", x + 4, y + 3, "关着"),
    fixture("stove", "白色微波炉", x + 4, y + 5, "关着"),
    fixture("light_switch", "电灯开关", x + 3, y, "灭着"),
    fixture("washer", "洗衣机", x + 5, y + 1, "停着"),
  ];
  bridge.interactMenus.set(`world:${x + 1},${y + 1}`, [group([1], "水槽", [opt([1, 1], "喝水", DRINK), opt([1, 2], "灌满水瓶", FILL), opt([1, 3], "洗衣物", "ISWorldObjectContextMenu.onWashClothing")]), opt([2], "移动至", "ISWorldObjectContextMenu.onWalkTo")]);
  bridge.interactMenus.set(`world:${x + 4},${y + 3}`, [group([1], "烤箱", [opt([1, 1], "开启", TOGGLE_STOVE), opt([1, 2], "烤箱设置", STOVE_SETTING, { class: "panel", needs: "oven" })])]);
  bridge.interactMenus.set(`world:${x + 4},${y + 5}`, [group([1], "白色微波炉", [opt([1, 1], "开启", TOGGLE_STOVE)])]);
  bridge.interactMenus.set(`world:${x + 3},${y}`, [group([1], "电灯开关", [opt([1, 1], "开启", LIGHT)])]);
  bridge.interactMenus.set(`world:${x + 5},${y + 1}`, [group([1], "洗衣机", [opt([1, 1], "开启", "ISWorldObjectContextMenu.onToggleClothingWasher")])]);
  bridge.craftRecipeList = [
    { name: "RipSheets", displayName: "撕碎布条", category: "Survival", timeTicks: 50, canPerform: true, inputsSummary: "床单", outputsSummary: "碎布条" },
    { name: "BreakGlass", displayName: "打碎玻璃", category: "Misc", timeTicks: 20, canPerform: true, inputsSummary: "玻璃", outputsSummary: "碎玻璃" },
    { name: "MakeNewspaperHat", displayName: "制作报纸帽", category: "Clothing", timeTicks: 80, canPerform: true, inputsSummary: "报纸", outputsSummary: "报纸帽" },
  ];
  return bridge;
}

const refLines = (text: string): string[] => text.split("\n").filter((line) => /#\d/.test(line));
const calls = (bridge: FakeBridge, kind: "item" | "world"): number => bridge.called("interactOptions").filter((call) => (call.args as { target: { kind: string } }).target.kind === kind).length;

describe("prefetch: what is read, how it is grouped and what is numbered", () => {
  test("items are grouped by (type, worn, wet, sealed/open): three sealed cans are one menu, an opened one and a wet one are their own", async () => {
    const bridge = kitchen();
    bridge.inventoryItems.push(
      item(89, "TinnedChili", "辣椒罐头", "Food", 0.4, { food: { sealed: true } }),
      item(90, "TinnedChili", "辣椒罐头", "Food", 0.4, { food: { sealed: true } }),
      item(92, "TinnedChili", "辣椒罐头", "Food", 0.4, { food: { sealed: false } }),
      jeans(93, { clothing: { bodyLocation: "Legs", wetness: 80 } }),
      jeans(94, { equipped: true }),
    );
    const groups = groupItems(bridge.inventoryItems);
    const cans = groups.filter((entry) => entry.first.fullType.endsWith("TinnedChili"));
    expect(cans.map((entry) => entry.ids)).toEqual([[88, 89, 90], [92]]);
    const trousers = groups.filter((entry) => entry.first.fullType.endsWith("Trousers_Jeans"));
    expect(trousers.map((entry) => ({ ids: entry.ids, wet: entry.wet, worn: entry.worn }))).toEqual(expect.arrayContaining([{ ids: [91], wet: false, worn: false }, { ids: [93], wet: true, worn: false }, { ids: [94], wet: false, worn: true }]));
    await readSituation(bridge, { radius: 10 });
    // one request per class, always for the first of its ids
    const asked = bridge.called("interactOptions").map((call) => call.args as { target: { kind: string; itemId?: number } }).filter((args) => args.target.kind === "item").map((args) => args.target.itemId);
    expect(asked.length).toBe(groups.length);
    expect(asked).toContain(88);
    expect(asked).not.toContain(89);
    expect(asked).not.toContain(90);
  });

  test(`at most ${MAX_ITEM_CLASSES} kinds of carried things get a menu read; the rest are still named`, async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = Array.from({ length: 15 }, (_, index) => item(300 + index, `Thing${index}`, `东西${index}`, "Misc", 0.1));
    for (const entry of bridge.inventoryItems) bridge.interactMenus.set(`item:${entry.id}`, [opt([1], "摆弄", "ISInventoryPaneContextMenu.onPlay")]);
    const situation = await readSituation(bridge, { radius: 10 });
    expect(calls(bridge, "item")).toBe(MAX_ITEM_CLASSES);
    expect(situation.interactions.size).toBe(MAX_ITEM_CLASSES);
    const unread = situation.text.split("\n").find((line) => line.startsWith("随身其他物品")) ?? "";
    expect(unread).toContain("discover_interactions");
    expect(unread.match(/东西\d+/g)).toHaveLength(3);
  });

  test(`at most ${MAX_FIXTURE_TARGETS} squares of furniture are read, one of each kind first, the microwave never`, async () => {
    const bridge = kitchen();
    bridge.fixtureList.push(fixture("water", "第二个水槽", HOME.x + 2, HOME.y + 2, "有水"), fixture("light_switch", "另一个开关", HOME.x + 2, HOME.y - 1, "灭着"), fixture("light_switch", "第三个开关", HOME.x - 2, HOME.y, "灭着"));
    bridge.tvList = [{ objectKey: "tv:1", name: "电视机", x: HOME.x - 3, y: HOME.y - 3, z: 0, distance: 0, on: false, powered: true, volume: 0.5, frequency: 0, channelName: null }] as TvEntry[];
    bridge.interactMenus.set(`world:${HOME.x - 3},${HOME.y - 3}`, [opt([1], "设备选项", "ISRadioAndTvMenu.openTvPanel", { class: "panel" })]);
    for (const [name, dx, dy] of [["第二个水槽", 2, 2], ["另一个开关", 2, -1], ["第三个开关", -2, 0]] as const) bridge.interactMenus.set(`world:${HOME.x + dx},${HOME.y + dy}`, [group([1], name, [opt([1, 1], "开启", LIGHT)])]);
    const situation = await readSituation(bridge, { radius: 10 });
    const worldCalls = bridge.called("interactOptions").map((call) => (call.args as { target: { kind: string; x: number; y: number } }).target).filter((target) => target.kind === "world");
    expect(worldCalls.length).toBeLessThanOrEqual(MAX_FIXTURE_TARGETS);
    expect(worldCalls).not.toContainEqual(expect.objectContaining({ x: HOME.x + 4, y: HOME.y + 5 })); // the microwave's menu is never even read
    const text = situation.text;
    expect(text).toContain("水槽");
    expect(text).toContain("烤箱");
    expect(text).toContain("电灯开关");
    expect(text).toContain("看电视");
    expect(text).not.toMatch(/微波炉[^」]*）：#/);
    // the targets that were not read keep the older way of being named (with their coordinates)
    expect(text).toContain("discover_interactions 传它的 x、y");
    // pure geometry: the same square is one target, kinds interleave
    const picked = fixtureTargets({ fixtures: bridge.fixtureList.map((entry) => ({ ...entry, distance: Math.hypot(entry.x - HOME.x, entry.y - HOME.y) })), tvs: [], beds: [] }, 4);
    expect(new Set(picked.read.map((target) => target.kind)).size).toBeGreaterThanOrEqual(3);
  });

  test("the recipes the character can make come from /craft/recipes?scope=canPerform&limit=15, without the one that smashes glass", async () => {
    const bridge = kitchen();
    const situation = await readSituation(bridge, { radius: 10 });
    expect(bridge.called("craftRecipes")[0]!.args).toEqual({ scope: "canPerform", limit: 15 });
    expect(situation.text).toContain("可做配方");
    expect(situation.text).toContain("RipSheets（撕碎布条）");
    expect(situation.text).toContain("MakeNewspaperHat（制作报纸帽）");
    expect(situation.text).not.toContain("BreakGlass");
  });

  test("noise stays out of the numbers: housekeeping, throwing away, window shortcuts, placement, unavailable and destructive entries", async () => {
    const bridge = kitchen();
    bridge.interactMenus.set("item:95", [opt([1], "阅读", READ), opt([2], "装备[左手]", "ISInventoryPaneContextMenu.OnSecondWeapon"), opt([3], "收藏", "ISInventoryPaneContextMenu.onFavoriteIt"), opt([4], "拆解", "ISDisassembleMenu.disassemble", { class: "destructive" }), opt([5], "灰的", "ISX.onGrey", { available: false, reason: "不行" }), opt([6], "制作", "ISEntityUI.OpenHandcraftWindow", { class: "panel" })]);
    const situation = await readSituation(bridge, { radius: 10 });
    const labels = [...situation.interactions.values()].map((entry) => entry.label);
    for (const noise of ["扔掉", "放置物品", "检查", "装备[左手]", "收藏", "拆解", "灰的", "制作", "移动至"]) expect(labels).not.toContain(noise);
    expect(labels).toEqual(expect.arrayContaining(["开罐", "穿上", "撕成碎布条", "阅读", "拧干", "喝水", "灌满水瓶", "洗衣物", "开启", "调烤箱旋钮"]));
    expect([...situation.interactions.values()].some((entry) => /Microwave/i.test(entry.fn))).toBe(false);
  });
});

describe("prefetch keeps the character from what the old eat button never allowed", () => {
  const EAT = "ISInventoryPaneContextMenu.onEatItems";
  const EQUIP = "ISInventoryPaneContextMenu.OnPrimaryWeapon";
  const eatMenu = [group([1], "吃", [opt([1, 1], "全部", EAT), opt([1, 2], "1/2", EAT), opt([1, 3], "1/4", EAT)]), opt([2], "放入容器", "ISInventoryPaneContextMenu.onPutItems")];

  test("all / half / a quarter is one number: the whole portion", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [item(1, "Carrots", "胡萝卜", "Food", 0.1, { food: { hungerChange: -0.1 } })];
    bridge.interactMenus.set("item:1", eatMenu);
    const situation = await readSituation(bridge, { radius: 10 });
    const eating = [...situation.interactions.values()].filter((entry) => entry.fn === EAT);
    expect(eating).toHaveLength(1);
    expect(eating[0]!.label).toBe("吃·全部");
    expect(situation.text).toMatch(/胡萝卜（编号 1）：#1 吃·全部\n/);
  });

  test("raw meat, rotten, tainted, burnt, frozen and poisonous food are not offered to be eaten (the menu would have let the character)", async () => {
    for (const food of [{ dangerousUncooked: true, cooked: false }, { rotten: true }, { tainted: true }, { burnt: true }, { frozen: true }, { poison: true }]) {
      const bridge = new FakeBridge({ multiplayer: false });
      bridge.inventoryItems = [item(1, "Steak", "生肉", "Food", 0.3, { food })];
      bridge.interactMenus.set("item:1", [...eatMenu, opt([3], "烹饪", "ISInventoryPaneContextMenu.onCookItem")]);
      const situation = await readSituation(bridge, { radius: 10 });
      const fns = [...situation.interactions.values()].map((entry) => entry.fn);
      expect(fns).not.toContain(EAT);
      expect(fns).toContain("ISInventoryPaneContextMenu.onCookItem"); // what can be done with it is still there
    }
    // cooked, it is food again
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [item(1, "Steak", "熟肉", "Food", 0.3, { food: { dangerousUncooked: true, cooked: true, hungerChange: -0.3 } })];
    bridge.interactMenus.set("item:1", eatMenu);
    expect([...(await readSituation(bridge, { radius: 10 })).interactions.values()].map((entry) => entry.fn)).toContain(EAT);
  });

  test("holding something in the hand is offered for weapons and tools, not for a paper tissue or a rag", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [
      item(1, "BreadKnife", "面包刀", "Weapon", 0.3, { weapon: { maxDamage: 0.7, condition: 5, conditionMax: 5 } }),
      item(2, "Wrench", "扳手", "Tool", 0.9),
      item(3, "Tissue", "纸巾", "Cleaning", 0.1, { drainable: { usesLeft: 8 } }),
      item(4, "DishCloth", "抹布", "Cleaning", 0.1),
    ];
    for (const id of [1, 2, 3, 4]) bridge.interactMenus.set(`item:${id}`, [opt([1], "装备[右手]", EQUIP)]);
    const held = [...(await readSituation(bridge, { radius: 10 })).interactions.values()].filter((entry) => entry.fn === EQUIP).map((entry) => entry.target.kind === "item" ? entry.target.itemId : -1);
    expect(held.sort()).toEqual([1, 2]);
  });
});
describe("the [现场] with #numbers", () => {
  test("the picture says what can be done with each thing and each piece of furniture, in the game's own words and with no engine names", async () => {
    const bridge = kitchen();
    const situation = await readSituation(bridge, { radius: 10 });
    const lines = refLines(situation.text);
    const joined = lines.join("\n");
    expect(joined).toMatch(/辣椒罐头〔未开封〕（编号 88）：#\d+ 开罐/);
    expect(joined).toMatch(/牛仔裤〔未穿〕（编号 91）：#\d+ 穿上 \/ #\d+ 撕成碎布条/);
    expect(joined).toMatch(/平装书〔书〕（编号 95）：#\d+ 阅读/);
    expect(joined).toMatch(/短袜〔未穿、潮湿〕（编号 54）：#\d+ 拧干 \/ #\d+ 穿上/);
    expect(joined).toMatch(/水槽（\d+,\d+，有水，[\d.]+ 米）：#\d+ 喝水 \/ #\d+ 灌满水瓶 \/ #\d+ 洗衣物/);
    expect(joined).toMatch(/烤箱（\d+,\d+，关着，[\d.]+ 米）：#\d+ 开启 \/ #\d+ 调烤箱旋钮（可带 oven）/);
    expect(joined).toMatch(/电灯开关（\d+,\d+，灭着，[\d.]+ 米）：#\d+ 开启/);
    expect(situation.text).toContain("可做配方");
    expect(situation.text).not.toMatch(/ISInventory|ISWorld|onToggle|onWear|path|fn:/);
  });

  test("every number is a known key and stands for the real target / path / fn the plan will press", async () => {
    const bridge = kitchen();
    const situation = await readSituation(bridge, { radius: 10 });
    expect(situation.knownKeys.interactionRefs).toEqual([...situation.interactions.keys()]);
    expect(situation.knownKeys.interactionRefs[0]).toBe("#1");
    const open = [...situation.interactions.entries()].find(([, entry]) => entry.fn === OPEN_CAN)!;
    expect(open[1]).toMatchObject({ target: { kind: "item", itemId: 88 }, path: [1], fn: OPEN_CAN, label: "开罐", class: "direct" });
    const sink = [...situation.interactions.values()].find((entry) => entry.fn === FILL)!;
    expect(sink).toMatchObject({ target: { kind: "world", x: HOME.x + 1, y: HOME.y + 1, z: 0 }, path: [1, 2], label: "灌满水瓶" });
    const compiled = compilePlan({ nodes: [{ action: { type: "interact", ref: open[0] } }] }, { knownKeys: situation.knownKeys, interactions: situation.interactions });
    expect(compiled.ok && compiled.plan.nodes[0]!.action).toMatchObject({ type: "interact", target: { kind: "item", itemId: 88 }, fn: OPEN_CAN });
  });

  test("a number whose item is gone by the time the plan runs is answered by the game itself (not by a stale guess), in words", async () => {
    const bridge = kitchen();
    const situation = await readSituation(bridge, { radius: 10 });
    const stale = [...situation.interactions.entries()].find(([, entry]) => entry.fn === OPEN_CAN)![0];
    bridge.interactMenus.delete("item:88"); // the can was eaten in the meantime
    const result = compilePlan({ nodes: [{ action: { type: "interact", ref: stale } }] }, { interactions: situation.interactions });
    if (!result.ok) throw new Error(result.error);
    const wakes: PlanWake[] = [];
    const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
    exec.load(result.plan);
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("不在手边");
    await exec.stop("test");
  });
});
describe("a fight pays nothing for any of it", () => {
  const hunter = (distance: number, extra: Record<string, unknown> = {}) => ({ id: 7, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra });

  test("a zombie within six tiles that can reach the character (or is after it): zero menu requests, zero recipe requests, no #numbers, the older lines stay", async () => {
    for (const zombie of [hunter(3), hunter(5.5, { meleeReachable: false }), hunter(4, { targetsPlayer: false })]) {
      const bridge = kitchen();
      bridge.setZombies([zombie]);
      const situation = await readSituation(bridge, { radius: 10 });
      expect(situation.prefetch.skipped).toBe("combat");
      expect(situation.prefetch.calls).toBe(0);
      expect(bridge.called("interactOptions")).toHaveLength(0);
      expect(bridge.called("craftRecipes")).toHaveLength(0);
      expect(situation.interactions.size).toBe(0);
      expect(situation.knownKeys.interactionRefs).toEqual([]);
      expect(situation.text).not.toMatch(/#\d/);
      expect(situation.text).not.toContain("可做配方");
      expect(situation.text).toContain("能穿的衣物：牛仔裤（编号 91）"); // the plain list is still there
    }
  });

  test("a zombie that is far, or walled off and not after the character, does not stop the look around", async () => {
    for (const zombie of [hunter(9), hunter(4, { meleeReachable: false, targetsPlayer: false, sameBuilding: false, visible: false })]) {
      const bridge = kitchen();
      bridge.setZombies([zombie]);
      const situation = await readSituation(bridge, { radius: 10 });
      expect(situation.prefetch.skipped).toBeNull();
      expect(situation.interactions.size).toBeGreaterThan(0);
    }
  });

  test("an active placement cursor, a sleeping character, a look-only read and a missing state skip it too", async () => {
    const withCursor = kitchen();
    withCursor.player.placementCursor = "ISPlace3DItemCursor";
    expect((await readSituation(withCursor, { radius: 10 })).prefetch.skipped).toBe("cursor");
    expect(withCursor.called("interactOptions")).toHaveLength(0);
    const asleep = kitchen();
    asleep.player.isAsleep = true;
    expect((await readSituation(asleep, { radius: 10 })).prefetch.skipped).toBe("asleep");
    const lookOnly = kitchen();
    const picture = await readSituation(lookOnly, { radius: 10, prefetch: false });
    expect(picture.prefetch.skipped).toBe("off");
    expect(lookOnly.called("interactOptions")).toHaveLength(0);
    expect(prefetchVerdict(null, [], undefined)).toBe("no_state");
  });
});

describe("one menu at a time, a clock on the whole thing", () => {
  const bareInput = (bridge: FakeBridge) => ({ items: bridge.inventoryItems, fixtures: [], tvs: [], beds: [] });

  test("the requests are spread one per frame: a pause between menus the game really built, none after a refused one", async () => {
    const bridge = kitchen();
    const pauses: number[] = [];
    const result = await prefetchNative(bridge, bareInput(bridge), { sleep: async (ms) => void pauses.push(ms) });
    expect(result.stats.calls).toBe(4);
    expect(pauses).toEqual([PREFETCH_PACE_MS, PREFETCH_PACE_MS, PREFETCH_PACE_MS]);
    bridge.interactMenus.clear();
    const refused: number[] = [];
    const none = await prefetchNative(bridge, bareInput(bridge), { sleep: async (ms) => void refused.push(ms) });
    expect(none.stats.failures).toBe(4);
    expect(refused).toEqual([]);
    expect(none.items).toHaveLength(0);
    expect(none.unreadItems).toHaveLength(4);
  });

  test("the whole prefetch stops asking for menus when its time budget is spent, and says so", async () => {
    const bridge = kitchen();
    let clock = 0;
    const result = await prefetchNative(bridge, bareInput(bridge), { budgetMs: 2_500, now: () => (clock += 1_000), sleep: async () => undefined });
    expect(result.stats.truncated).toBe(true);
    expect(result.stats.calls).toBeLessThan(4);
    expect(result.items.length + result.unreadItems.length).toBeGreaterThan(0);
  });

  test("a paused game (or a menu somebody else is using) ends it at once, with the reason", async () => {
    const bridge = kitchen();
    let asked = 0;
    bridge.interactOptions = async () => {
      asked += 1;
      throw new BridgeError("http", "/interact/options", "game_paused", 409, "game_paused");
    };
    const situation = await readSituation(bridge, { radius: 10 });
    expect(asked).toBe(1);
    expect(situation.prefetch.skipped).toBe("paused");
    expect(situation.interactions.size).toBe(0);
    expect(bridge.called("craftRecipes")).toHaveLength(0);
  });

  test("the menu time the game spent is reported: the sum and the slowest one", async () => {
    const bridge = kitchen();
    const result = await prefetchNative(bridge, bareInput(bridge), { paceMs: 0 });
    expect(result.stats.menuMsTotal).toBe(4); // the fake bridge says 1 ms a menu
    expect(result.stats.menuMsMax).toBe(1);
  });
});

describe("the engine: the numbers L2 saw are the numbers its plan is compiled against", () => {
  function engineRig(bridge: FakeBridge) {
    const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "测试", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), log: (event, data) => logs.push({ event, data: data ?? {} }), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    return { engine, logs };
  }

  test("the wake picture hands out the numbers and logs what the prefetch cost; submit_plan resolves a number of that picture", async () => {
    const bridge = kitchen();
    const { engine, logs } = engineRig(bridge);
    await engine.tick();
    const text = await engine.situationText();
    expect(refLines(text).length).toBeGreaterThan(3);
    const stats = logs.find((entry) => entry.event === "situation_prefetch")!.data;
    expect(stats).toMatchObject({ skipped: null, failures: 0, truncated: false });
    expect(stats.calls as number).toBeGreaterThan(5);
    expect(stats.menuMsMax).toBe(1);
    const shown = (engine as unknown as { shownInteractions: InteractionMap }).shownInteractions;
    const wear = [...shown.entries()].find(([, entry]) => entry.fn === WEAR && entry.target.kind === "item" && entry.target.itemId === 91)![0];
    // the pack changes before the plan arrives: the numbers are still the ones that were shown
    bridge.inventoryItems.push(item(99, "Hat", "帽子", "Clothing", 0.1));
    const accepted = await engine.submitPlan({ title: "穿裤子", reason: "先把裤子穿上", nodes: [{ action: { type: "interact", ref: wear } }] });
    expect(accepted.ok).toBe(true);
    await until(() => bridge.called("interactInvoke").length > 0, 2_000, "the press");
    expect(bridge.called("interactInvoke")[0]!.args).toMatchObject({ target: { kind: "item", itemId: 91 }, path: [1], expectFn: WEAR });
    // the look-only read the plan is checked against reads no menus
    expect(logs.filter((entry) => entry.event === "situation_prefetch")).toHaveLength(1);
    await engine.cancelPlan("test");
  });

  test("a number that was never shown is refused with the ones that were, and nothing is pressed", async () => {
    const bridge = kitchen();
    const { engine } = engineRig(bridge);
    await engine.tick();
    await engine.situationText();
    const refused = await engine.submitPlan({ title: "乱写", nodes: [{ action: { type: "interact", ref: "#77" } }] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.issues.join(" ")).toContain("#1");
    expect(bridge.called("interactInvoke")).toHaveLength(0);
  });
});

describe("running the feeds: dialog, text, square, stove dial, television", () => {
  const rig = () => {
    const bridge = kitchen();
    const wakes: PlanWake[] = [];
    const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
    return { bridge, exec, wakes };
  };
  const settled = (exec: DagExecutor): boolean => exec.planView?.nodes.every((node) => node.state === "done" || node.state === "skipped") ?? true;
  const refs = (entries: Array<[string, InteractionRef]>): InteractionMap => new Map(entries);
  const plan = (raw: unknown, interactions: InteractionMap) => {
    const result = compilePlan(raw, { interactions });
    if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
    return result.plan;
  };

  test("the bed's yes/no dialog is answered by the plan (confirm is passed), and the step is done when the character is asleep", async () => {
    const { bridge, exec } = rig();
    const SLEEP = "ISWorldObjectContextMenu.onSleep";
    bridge.interactMenus.set("world:105,100", [opt([1], "睡觉", SLEEP, { class: "needs_input", needs: "confirm" })]);
    bridge.interactEffects.set(SLEEP, () => {
      setTimeout(() => {
        bridge.player.isAsleep = true;
      }, 40);
    });
    exec.load(plan({ nodes: [{ action: { type: "interact", ref: "#1" } }] }, refs([["#1", { target: { kind: "world", x: 105, y: 100 }, path: [1], fn: SLEEP, label: "睡觉", class: "needs_input", needs: "confirm" }]])));
    await until(() => settled(exec), 3_000, "the step");
    expect(bridge.called("interactInvoke")[0]!.args).toMatchObject({ expectFn: SLEEP, confirm: true });
    expect(bridge.player.isAsleep).toBe(true);
    expect(exec.planView?.nodes[0]!.state).toBe("done");
  });

  test("a square to place on and a text to type travel with the press; a refused placement says so in plain words", async () => {
    const { bridge, exec, wakes } = rig();
    const PLACE = "ISInventoryPaneContextMenu.onPlaceItemOnGround";
    bridge.interactMenus.set("item:88", [opt([4], "放置物品", PLACE, { class: "needs_cursor", needs: "placeAt" })]);
    exec.load(plan({ nodes: [{ action: { type: "interact", target: { itemId: 88 }, path: [4], fn: PLACE, placeAt: { x: 101, y: 100, z: 0 } } }] }, new Map()));
    await until(() => settled(exec), 3_000, "the placement");
    expect(bridge.called("interactInvoke")[0]!.args).toMatchObject({ placeAt: { x: 101, y: 100, z: 0 }, expectFn: PLACE });
    const RENAME = "ISInventoryPaneContextMenu.onRenameBag";
    bridge.interactMenus.set("item:95", [group([6], "更多", [opt([6, 4], "重命名", RENAME, { class: "needs_input", needs: "inputText" })])]);
    exec.load(plan({ nodes: [{ action: { type: "interact", target: { itemId: 95 }, path: [6, 4], fn: RENAME, inputText: "我的钥匙" } }] }, new Map()));
    await until(() => bridge.called("interactInvoke").length === 2 && settled(exec), 3_000, "the rename");
    expect(bridge.called("interactInvoke")[1]!.args).toMatchObject({ inputText: "我的钥匙" });
    bridge.interactFailures.push({ code: "invalid_placement" });
    exec.load(plan({ nodes: [{ action: { type: "interact", target: { itemId: 88 }, path: [4], fn: PLACE, placeAt: { x: 101, y: 100 } } }] }, new Map()));
    await until(() => wakes.some((wake) => wake.event === "blocked"), 2_000, "the refusal");
    const refusal = wakes.find((wake) => wake.event === "blocked")!;
    expect(refusal.note).toContain("那一格放不下");
    expect(refusal.note).not.toMatch(/invalid_placement/);
  });

  test("the stove dial: its values travel with the press, the report is read back, the window is closed by its own token and the HUD stays", async () => {
    const { bridge, exec } = rig();
    bridge.interactMenus.set(`world:${HOME.x + 4},${HOME.y + 3}`, [group([1], "烤箱", [opt([1, 2], "烤箱设置", STOVE_SETTING, { class: "panel", needs: "oven" })])]);
    bridge.interactWindows.set(STOVE_SETTING, { className: "ISOvenUI", title: "" });
    bridge.uiStatusFeeds.set("ui-1", { ok: true, pressed: true, activatedBefore: false, activatedAfter: true, temp: 200, timer: 30, powered: true });
    const entry = { target: { kind: "world" as const, x: HOME.x + 4, y: HOME.y + 3 }, path: [1, 2], fn: STOVE_SETTING, label: "烤箱设置", class: "panel", needs: "oven" as const };
    exec.load(plan({ nodes: [{ action: { type: "interact", ref: "#1", oven: { want: "on", temp: 200, timer: "30" } } }] }, refs([["#1", entry]])));
    await until(() => bridge.called("interactInvoke").length > 0, 1_000, "the press");
    expect(bridge.called("interactInvoke")[0]!.args).toMatchObject({ oven: { want: "on", temp: 200, timer: 30 } });
    // the dial is up while the step runs (it stays a couple of seconds so it can be read)
    expect(bridge.openWindows.map((window) => window.className)).toContain("ISOvenUI");
    await until(() => settled(exec), 4_000, "the step");
    expect(bridge.closedTokens).toEqual(["ui-1"]);
    expect(bridge.openWindows.map((window) => window.className)).toEqual(["ISInventoryPage", "ISEquippedItem", "ISHotbar"]); // only its own window went
    expect(bridge.called("interactUiStatus").length).toBeGreaterThan(0);
  });

  test("a stove with no electricity blocks the step in words", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.interactMenus.set(`world:${HOME.x + 4},${HOME.y + 3}`, [group([1], "烤箱", [opt([1, 2], "烤箱设置", STOVE_SETTING, { class: "panel", needs: "oven" })])]);
    bridge.interactWindows.set(STOVE_SETTING, { className: "ISOvenUI", title: "" });
    bridge.uiStatusFeeds.set("ui-1", { ok: true, pressed: false, err: "no_power", powered: false });
    const entry = { target: { kind: "world" as const, x: HOME.x + 4, y: HOME.y + 3 }, path: [1, 2], fn: STOVE_SETTING, label: "烤箱设置", class: "panel", needs: "oven" as const };
    exec.load(plan({ nodes: [{ action: { type: "interact", ref: "#1" } }] }, refs([["#1", entry]])));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("没通电");
    expect(bridge.closedTokens).toEqual(["ui-1"]);
  });

  test("the television's device panel is only a dial: the set is switched on, low", async () => {
    const { bridge, exec } = rig();
    const PANEL = "ISRadioAndTvMenu.openTvPanel";
    bridge.tvList = [{ objectKey: "tv:102,100,0:3", name: "电视", x: HOME.x + 2, y: HOME.y, z: 0, distance: 0, on: false, powered: true, volume: 0.9, frequency: 0, channelName: null }] as TvEntry[];
    bridge.interactMenus.set(`world:${HOME.x + 2},${HOME.y}`, [opt([1], "设备选项", PANEL, { class: "panel" })]);
    bridge.interactWindows.set(PANEL, { className: "ISRadioWindow", title: "" });
    exec.load(plan({ nodes: [{ action: { type: "interact", ref: "#1" } }] }, refs([["#1", { target: { kind: "world", x: HOME.x + 2, y: HOME.y }, path: [1], fn: PANEL, label: "看电视", class: "panel" }]])));
    await until(() => settled(exec), 5_000, "the viewing");
    expect(bridge.called("tv")[0]!.args).toMatchObject({ objectKey: "tv:102,100,0:3", power: true, volume: 0.15 });
    expect(bridge.closedTokens).toEqual(["ui-1"]);
  });
});

describe("a weak weapon is never swung at a zombie it cannot knock down (soak-060: a worn rake, ten swings, a bitten character)", () => {
  const rake = (extra: Record<string, unknown> = {}) => ({ id: 61, name: "叶耙 (破旧)", fullType: "Base.Rake", maxDamage: 0.5, maxRange: 1.6, condition: 2, conditionMax: 4, twoHanded: true, ranged: false, ...extra });
  const hunter = (distance = 0.9) => ({ id: 5, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true });
  function fightRig(weapon: ReturnType<typeof rake>) {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.equippedWeapon = weapon as never;
    bridge.player.meleeReach = weapon.maxRange;
    const wakes: PlanWake[] = [];
    const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
    return { bridge, exec, wakes };
  }
  const fight = (title = "打") => {
    const result = compilePlan({ title, nodes: [{ id: "n1", action: { type: "fight_nearest", maxSwings: 20 } }] });
    if (!result.ok) throw new Error(result.error);
    return result.plan;
  };

  test("the judgement: worn farm tools and bare hands are weak, a crowbar is not; only a small one-handed blade is worth stabbing with", () => {
    expect(isWeakWeapon({ equippedWeapon: rake() as never })).toBe(true);
    expect(isWeakWeapon({ equippedWeapon: rake({ maxDamage: 1.1, condition: 1, conditionMax: 10 }) as never })).toBe(true); // about to break
    expect(isWeakWeapon({ equippedWeapon: rake({ maxDamage: 1.0, condition: 2, conditionMax: 20, twoHanded: true }) as never })).toBe(true); // a decent head worn to a stick
    expect(isWeakWeapon({ equippedWeapon: rake({ name: "撬棍", maxDamage: 2, condition: 9, conditionMax: 10, twoHanded: false }) as never })).toBe(false);
    expect(isWeakWeapon({ equippedWeapon: null })).toBe(true);
    expect(worthStabbing({ equippedWeapon: rake() as never })).toBe(false);
    expect(worthStabbing({ equippedWeapon: rake({ name: "小刀", maxDamage: 0.6, condition: 5, conditionMax: 8, twoHanded: false }) as never })).toBe(true);
    expect(worthStabbing({ equippedWeapon: rake({ name: "断刃", maxDamage: 0.6, condition: 1, conditionMax: 8, twoHanded: false }) as never })).toBe(false);
  });

  test("a worn rake only shoves; when the shoves do not drop the zombie the step gives up with a reason before the bites pile up", async () => {
    const { bridge, exec, wakes } = fightRig(rake());
    bridge.setZombies([hunter()]);
    bridge.landingBlows = 50; // every shove lands and drops nothing
    exec.load(fight());
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(bridge.attacks.length).toBe(WEAK_SHOVE_LIMIT);
    expect(bridge.attacks.every((attack) => attack.mode === "shove")).toBe(true); // never "melee" with the rake
    expect(wakes[0]).toMatchObject({ event: "blocked", nodeId: "n1" });
    expect(wakes[0]!.note).toContain("太弱");
    expect(wakes[0]!.note).toContain("换武器");
    expect(wakes[0]!.note).not.toMatch(/weak_weapon/);
  });

  test("a worn rake that does drop the zombie with a shove still gets the stomp: shove first, then step on it", async () => {
    const { bridge, exec } = fightRig(rake());
    bridge.setZombies([hunter()]);
    exec.load(fight());
    await until(() => exec.planView === null || exec.planView.nodes.every((node) => node.state === "done"), 4_000, "the kill");
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "stomp"]);
  });

  test("a small one-handed blade is stabbed with after four shoves that dropped nothing", async () => {
    const { bridge, exec } = fightRig(rake({ id: 62, name: "小刀", maxDamage: 0.6, condition: 6, conditionMax: 8, twoHanded: false, maxRange: 1.0 }));
    bridge.setZombies([hunter(0.8)]);
    bridge.landingBlows = 4;
    exec.load(fight());
    await until(() => exec.planView === null || exec.planView.nodes.every((node) => node.state === "done"), 4_000, "the kill");
    expect(bridge.attacks.map((attack) => attack.mode)).toEqual(["shove", "shove", "shove", "shove", "melee", "stomp"]);
  });

  test("a better weapon in the pack replaces a weak one while nothing is near", async () => {
    const { bridge, exec } = fightRig(rake());
    bridge.inventoryItems = [item(70, "Crowbar", "撬棍", "Weapon", 2, { weapon: { maxDamage: 2, minDamage: 1, maxRange: 1.3, condition: 9, conditionMax: 10, twoHanded: false } })];
    bridge.setZombies([hunter(4)]);
    bridge.player.nearestZombies[0]!.targetsPlayer = false;
    exec.load(fight());
    await until(() => bridge.called("equipWeapon").length > 0, 2_000, "the swap");
    expect(bridge.called("equipWeapon")[0]!.args).toBe(70);
    expect(bridge.player.equippedWeapon?.name).toBe("撬棍");
    await exec.stop("test");
  });
});

describe("a bleeding character is never left to bleed for the model's ten seconds", () => {
  test("a plan that wrote nothing for bleeding dresses the wound at once (ask_l2:bandage_now is the unwritten default)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [dressing()];
    const wakes: PlanWake[] = [];
    const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
    const result = compilePlan({ default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] });
    if (!result.ok) throw new Error(result.error);
    expect(result.plan.nodes[0]!.on.bleeding).toBeUndefined();
    expect(result.plan.nodes[0]!.branches.bleeding).toBe("ask_l2:bandage_now");
    exec.load(result.plan);
    await sleep(20);
    bridge.player.injuries = bleeding;
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "bandage_now" });
    await until(() => bridge.called("bandage").length > 0, 1_500, "the bandage");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 1_500, "the wound dressed");
  });
});

describe("what the viewer reads", () => {
  test("/overlay shows the game's own words for a #number step: no #, no function names, no engine words", () => {
    const refs = new Map([["#3", { target: { kind: "item" as const, itemId: 88 }, path: [1], fn: OPEN_CAN, label: "开罐", class: "direct" }]]);
    const result = compilePlan({ title: "开个罐头吃", nodes: [{ id: "n1", action: { type: "interact", ref: "#3" } }, { id: "n2", action: { type: "interact", ref: 3 }, label: "#3 继续吃" }] }, { interactions: refs });
    if (!result.ok) throw new Error(result.error);
    const view = planView(result.plan, { currentNodeId: "n1" });
    // the step label is the game's word; an author label that reads like a number or an engine name is replaced
    expect(view.nodes[0]!.label).toBe("开罐");
    expect(view.nodes[1]!.label).not.toContain("onOpenCan");
    const win = new Window();
    win.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(readFileSync(join(RUNTIME_ROOT, "public", "overlay.html"), "utf8"))![1]!.replace(/<script[\s\S]*?<\/script>/g, "");
    overlay.renderDag(win.document as unknown as Document, { plan: view });
    const shown = win.document.body.textContent ?? "";
    expect(shown).toContain("开罐");
    expect(shown).not.toMatch(/#\d|interact|onOpenCan|ISInventory|uiToken|bandage_now|ask_l2/);
  });
});

describe("what the model is told", () => {
  test("the prompt sends the model to the numbers and the recipe line, in one round, and lets the character live", () => {
    for (const must of ["#编号", "可做配方", "一轮就把看到的串成连贯的 3 到 5 步", "interact", "craft", "开灯", "拉上窗帘", "关火", "水槽喝水", "灌满", "读技能书", "看电视", "拧干", "微波炉绝对不用", "bandage", "z:1", "只在要去更远的屋子"]) expect(SYSTEM_PROMPT).toContain(must);
    // the retired buttons are not taught any more, and the old discourage-exploring wording is gone
    for (const gone of ["wear_clothing", "rip_clothing", "equip_weapon", "watch_tv", "maintain_needs", "还是用固定动作，更快"]) expect(SYSTEM_PROMPT).not.toContain(gone);
    expect(SYSTEM_PROMPT).not.toMatch(/\d{3,}/);
  });
});

describe("bridge 0.6.1 protocol (client side)", () => {
  function recorder() {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new BridgeClient({
      fetchImpl: (async (url: string, init?: { body?: string }) => {
        sent.push({ url, body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    return { client, sent };
  }

  test("invoke carries placeAt / inputText / confirm / oven as written, ui_status asks by token", async () => {
    const { client, sent } = recorder();
    await client.interactInvoke({ target: { kind: "item", itemId: 7 }, path: [4], expectFn: "ISInventoryPaneContextMenu.onPlaceItemOnGround", placeAt: { x: 2153, y: 6091, z: 0 } });
    await client.interactInvoke({ target: { kind: "item", itemId: 7 }, path: [6, 4], expectFn: "ISInventoryPaneContextMenu.onRenameBag", inputText: "MyKeys" });
    await client.interactInvoke({ target: { kind: "world", x: 1, y: 2 }, path: [1], expectFn: "ISWorldObjectContextMenu.onSleep", confirm: true });
    await client.interactInvoke({ target: { kind: "world", x: 1, y: 2 }, path: [1, 2], expectFn: STOVE_SETTING, oven: { want: "on", temp: 200, timer: 30 } });
    await client.interactUiStatus("ui-3");
    expect(sent.map((entry) => new URL(entry.url).pathname)).toEqual(["/interact/invoke", "/interact/invoke", "/interact/invoke", "/interact/invoke", "/interact/ui_status"]);
    expect(sent[0]!.body.placeAt).toEqual({ x: 2153, y: 6091, z: 0 });
    expect(sent[1]!.body.inputText).toBe("MyKeys");
    expect(sent[2]!.body.confirm).toBe(true);
    expect(sent[3]!.body.oven).toEqual({ want: "on", temp: 200, timer: 30 });
    expect(sent[4]!.body).toEqual({ token: "ui-3" });
  });

  test("the Java side implements the contract: version, routes, the feeds' own final calls, validation before the click, targeted close", () => {
    const root = join(RUNTIME_ROOT, "..", "bridge", "src", "pzagent");
    const bridge = readFileSync(join(root, "Bridge.java"), "utf8");
    const lua = readFileSync(join(root, "action", "InteractLua.java"), "utf8");
    const java = readFileSync(join(root, "action", "GenericInteract.java"), "utf8");
    expect(bridge).toContain('VERSION = "0.7.0"');
    // 0.6.2: the engine's verdict on every timed action, installed by a tick task and reported in /state
    const tracker = readFileSync(join(root, "action", "ActionTracker.java"), "utf8");
    const stateReport = readFileSync(join(root, "perception", "StateReport.java"), "utf8");
    expect(bridge).toContain("pump.everyTick(ActionTracker::ensureInstalled)");
    expect(stateReport).toContain("ActionTracker.report()");
    for (const hook of ['wrap(a, "perform"', 'wrap(a, "stop"', 'wrap(a, "forceCancel"', "Q.add = function", "Q.addAfter = function", "T.RING_MAX = 32"]) expect(tracker).toContain(hook);
    expect(tracker).toContain('"actionSeq"');
    expect(tracker).toContain('"recentActions"');
    expect(tracker).toContain('"invalid"');
    expect(bridge).toContain('"/interact/ui_status"');
    expect(bridge).toContain("averageFPS");
    // the stove dial: knobs written into the stove, then the dial's own OK button; applied the moment the window exists
    expect(lua).toContain("A.applyOven");
    expect(lua).toMatch(/ui:ChangeKnob\(\)/);
    expect(lua).toMatch(/ui:onClick\(ui\.ok\)/);
    expect(lua).toContain('tostring(self.Type) == "ISOvenUI"');
    // the placement cursor: validated with its own isValid, then tryBuild
    expect(lua).toMatch(/cursor:isValid\(sq, false\)/);
    expect(lua).toMatch(/cursor:tryBuild\(x, y, z\)/);
    expect(lua).toContain("invalid_placement");
    // the text box and the dialog: filled in and confirmed through their own yes button
    expect(lua).toMatch(/el\.entry:setText\(feed\.inputText\)/);
    expect(lua).toMatch(/el:onClick\(el\.yes\)/);
    // not fed: still a 409 unsupported_interactive_input
    expect(lua).toContain("unsupported_interactive_input");
    // windows stay bound to their operation: only the token's own elements are closed, no global clearing
    expect(lua).toContain("function A.closeUi(id)");
    expect(lua).not.toMatch(/UIManager\.getUI\(\)[^\n]*removeFromUIManager/);
    expect(java).toContain("placeAt");
    expect(java).toContain("inputText");
    expect(java).toContain("oven.temp must be between 0 and 300");
    expect(java).toContain("uiStatus");
  });
});
