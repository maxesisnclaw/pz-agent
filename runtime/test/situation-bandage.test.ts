import { describe, expect, test } from "bun:test";
import { readSituation } from "../src/situation";
import { container, FakeBridge, item } from "./fake-bridge";

describe("the situation picture and dressings", () => {
  test("a carried bandage is named with its id", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.inventoryItems = [item(11, "Bandage", "绷带", "medical", 0.1, { medical: { canBandage: true, bandagePower: 1 } })];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("敷料：随身 绷带（编号 11）");
  });

  test("cloth and a towel are not dressings, the picture says so, and a bite is named as the death sentence it is", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true, bitten: true }];
    bridge.inventoryItems = [item(11, "Sheet", "窗帘布", "clothing", 0.5), item(12, "DishTowel", "抹布", "clothing", 0.2)];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("敷料：随身没有绷带，身上也没有能脱能撕的棉布衣服");
    expect(text).not.toContain("敷料：随身 窗帘布");
    expect(text).toContain("致命：UpperArm_R 被咬了");
    expect(text).toContain("别坐在屋里干等");
  });

  test("a spare cotton garment or a sheet that is not worn is offered as something to tear into rags", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.inventoryItems = [
      item(41, "Tshirt", "旧T恤", "Clothing", 0.3, { clothing: { bodyLocation: "Tshirt" }, rippable: "RipClothing" }),
      item(42, "Sheet", "床单", "Material", 1, { rippable: "RipSheets" }),
      item(43, "Worn", "穿着的衬衫", "Clothing", 0.3, { equipped: true, rippable: "RipClothing" }),
    ];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("撕布料候选：旧T恤（编号 41）、床单（编号 42，床单一撕约 10 条）");
    expect(text).not.toContain("穿着的衬衫（编号 43）");
    expect(text).toContain("rip_clothing");
    expect(text).not.toContain("撕布条这里做不到");
  });

  test("a pack near the limit says to stop taking things", async () => {
    const bridge = new FakeBridge({ maxWeight: 8 });
    bridge.inventoryItems = [item(51, "Brick", "砖头", "Misc", 7.2)];
    bridge.player.inventoryWeight = 7.2;
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("接近上限：别再往身上拿");
  });

  test("a bandage inside a nearby box is tagged where it is listed", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.containerList = [
      container("obj:101,100,0:1:0", "crate", 101, 100, 20, [
        item(21, "Bandage", "绷带", "medical", 0.1, { medical: { canBandage: true }, container: "obj:101,100,0:1:0" }),
        item(22, "Sheet", "窗帘布", "clothing", 0.5, { container: "obj:101,100,0:1:0" }),
      ]),
    ];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("绷带〔敷料〕（21）");
    expect(text).toContain("窗帘布（22）");
  });
});
