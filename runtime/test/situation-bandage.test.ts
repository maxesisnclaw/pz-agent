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

  test("cloth and a towel are not dressings, and the picture says so plainly", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true, bitten: true }];
    bridge.inventoryItems = [item(11, "Sheet", "窗帘布", "clothing", 0.5), item(12, "DishTowel", "抹布", "clothing", 0.2)];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("敷料：随身没有");
    expect(text).toContain("布、毛巾、窗帘、衣服都不是敷料");
    expect(text).not.toContain("敷料：随身 窗帘布");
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
