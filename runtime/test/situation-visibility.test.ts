import { describe, expect, test } from "bun:test";
import { BridgeClient } from "../src/bridge-client";
import { fixtureLine, MAX_OTHER_ITEM_ENTRIES, otherCarriedItems, readSituation } from "../src/situation";
import type { FixtureEntry } from "../src/bridge-types";
import { FakeBridge, item } from "./fake-bridge";

const fixture = (kind: string, name: string, x: number, y: number, state: string): FixtureEntry => ({ kind, name, x, y, z: 0, distance: 0, state });

describe("the situation picture lists what the character carries and the furniture around", () => {
  test("carried things that no other line names are listed with ids and the short hints", async () => {
    const bridge = new FakeBridge();
    bridge.inventoryItems = [
      item(21, "TinnedBeans", "豆子罐头", "Food", 0.4, { food: { sealed: true, hungerChange: -0.2 } }),
      item(22, "TinOpener", "开罐器", "Tool", 0.2),
      item(23, "WaterBottleEmpty", "空水瓶", "Water", 0.1, { fluid: { amount: 0, capacity: 1 } }),
      item(24, "WaterBottleFull", "水瓶", "Water", 1, { fluid: { amount: 1, capacity: 1, cleanWater: true } }),
      item(25, "Pills", "止痛药", "Medical", 0.1, { medical: undefined }),
      item(26, "Book", "木工书", "Literature", 0.3, { book: { pages: 200 } }),
      item(27, "Shirt", "湿T恤", "Clothing", 0.3, { clothing: { bodyLocation: "Tshirt", wetness: 60 } }),
      item(28, "Cigarettes", "香烟", "Misc", 0.1),
      item(29, "Bat", "棒球棍", "Weapon", 1, { weapon: { maxRange: 1.2 } }),
      item(30, "Worn", "穿着的衬衫", "Clothing", 0.3, { equipped: true }),
    ];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    const line = text.split("\n").find((entry) => entry.startsWith("随身其他物品")) ?? "";
    expect(line).toContain("豆子罐头〔未开封〕（编号 21）");
    expect(line).toContain("开罐器（编号 22）");
    expect(line).toContain("空水瓶〔空容器〕（编号 23）");
    expect(line).toContain("水瓶（编号 24）");
    expect(line).toContain("木工书〔书〕（编号 26）");
    expect(line).toContain("湿T恤〔潮湿〕（编号 27）");
    expect(line).toContain("香烟（编号 28）");
    expect(line).toContain("discover_interactions");
    // the weapon has its own line, a worn garment is not "carried"
    expect(line).not.toContain("棒球棍");
    expect(text).toContain("能换的武器：棒球棍（编号 29）");
    expect(line).not.toContain("穿着的衬衫");
  });

  test("every listed id is a known key, and identical things share one entry", async () => {
    const bridge = new FakeBridge();
    bridge.inventoryItems = [
      ...Array.from({ length: 70 }, (_, index) => item(100 + index, `Junk${index}`, `杂物${index}`, "Misc", 0.01)),
      item(5, "TinnedBeans", "豆子罐头", "Food", 0.4, { food: { sealed: true } }),
      item(6, "TinnedBeans", "豆子罐头", "Food", 0.4, { food: { sealed: true } }),
    ];
    const situation = await readSituation(bridge, { radius: 8 });
    const line = situation.text.split("\n").find((entry) => entry.startsWith("随身其他物品")) ?? "";
    expect(line).toContain("豆子罐头 ×2〔未开封〕（编号 5／6）");
    const listed = [...line.matchAll(/编号 ([\d／…]+)/g)].flatMap((match) => match[1]!.split("／").filter((id) => /^\d+$/.test(id)).map(Number));
    expect(listed.length).toBeGreaterThan(5);
    for (const id of listed) expect(situation.knownKeys.items).toContain(id);
    expect(situation.knownKeys.items).toContain(5);
    expect(situation.knownKeys.items.length).toBeLessThanOrEqual(60);
  });

  test("at most 12 entries are listed and the rest are counted", () => {
    const items = Array.from({ length: 20 }, (_, index) => item(200 + index, `Thing${index}`, `东西${index}`, "Misc", 0.1));
    const other = otherCarriedItems(items, new Set());
    expect(other.ids.length).toBe(MAX_OTHER_ITEM_ENTRIES);
    expect(other.more).toBe(8);
    expect(other.text).toContain("另有 8 件没列");
    expect(otherCarriedItems([], new Set()).text).toBeNull();
    expect(otherCarriedItems([item(1, "A", "甲", "Misc", 1)], new Set([1])).text).toBeNull();
  });

  test("nearby fixtures are rendered with exact coordinates and the pointer to discover_interactions", async () => {
    const bridge = new FakeBridge();
    bridge.player.x = 100;
    bridge.player.y = 200;
    bridge.fixtureList = [
      fixture("light_switch", "电灯开关", 103, 200, "灭着"),
      fixture("water", "厨房水槽", 101, 201, "有水 4/10"),
      fixture("stove", "炉灶", 104, 203, "关着"),
      fixture("water", "远处水槽", 120, 200, "有水"),
    ];
    const situation = await readSituation(bridge, { radius: 8 });
    const line = situation.text.split("\n").find((entry) => entry.startsWith("附近设施")) ?? "";
    expect(line).toContain("discover_interactions");
    expect(line).toContain("水源「厨房水槽」(101, 201)，有水 4/10");
    expect(line).toContain("电灯开关「电灯开关」(103, 200)，灭着");
    expect(line).toContain("炉灶「炉灶」(104, 203)，关着");
    expect(line).not.toContain("远处水槽");
    expect(line.indexOf("厨房水槽")).toBeLessThan(line.indexOf("炉灶")); // nearest first
    expect(situation.raw.fixtures.map((entry) => entry.name)).toEqual(["厨房水槽", "电灯开关", "炉灶"]);
    expect(bridge.calls.find((call) => call.name === "nearbyFixtures")?.args).toBe(8);
  });

  test("no fixtures, or a bridge without the endpoint, leaves the line out and the rest intact", async () => {
    const bridge = new FakeBridge();
    expect(fixtureLine([])).toBeNull();
    expect((await readSituation(bridge, { radius: 8 })).text).not.toContain("附近设施");
    bridge.nearbyFixtures = async () => {
      throw new Error("404");
    };
    const situation = await readSituation(bridge, { radius: 8 });
    expect(situation.text).not.toContain("附近设施");
    expect(situation.text).toContain("体征：");
  });

  test("the client asks /nearby/fixtures with a clamped radius", async () => {
    const urls: string[] = [];
    const client = new BridgeClient({
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ ok: true, radius: 8, count: 0, fixtures: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await client.nearbyFixtures();
    await client.nearbyFixtures(99);
    expect(urls[0]).toContain("/nearby/fixtures?radius=8");
    expect(urls[1]).toContain("/nearby/fixtures?radius=12");
  });
});
