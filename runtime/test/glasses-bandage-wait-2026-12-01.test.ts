import { describe, expect, test } from "bun:test";
import type { InteractOption } from "../src/bridge-types";
import { pickWearable } from "../src/dag-executor";
import { isPrescriptionGlasses } from "../src/items";
import { compilePlan, MAX_WAIT_SECONDS } from "../src/plan-dag";
import { prefetchNative } from "../src/prefetch";
import { SYSTEM_PROMPT } from "../src/prompt";
import { readSituation } from "../src/situation";
import { FakeBridge, item } from "./fake-bridge";

const opt = (path: number[], label: string, fn: string): InteractOption => ({ path, label, fn, class: "direct", available: true, reason: null, children: [] });
const WEAR = "ISInventoryPaneContextMenu.onWearItems";
const UNEQUIP = "ISInventoryPaneContextMenu.onUnEquip";
const glasses = (id: number, type: string, extra: Record<string, unknown> = {}) => item(id, type, "眼镜", "Clothing", 0.1, { clothing: { bodyLocation: "Eyes", wetness: 0 }, ...extra } as never);

describe("prescription glasses: never put on, always removable", () => {
  test("only the vision-correcting kinds count; goggles, sunglasses, aviators and shooting glasses do not", () => {
    for (const type of ["Glasses_Normal", "Glasses_Reading", "Glasses_Prescription", "Glasses_CatsEye", "Glasses_Eyepatch"]) expect(isPrescriptionGlasses(`Base.${type}`)).toBe(true);
    for (const type of ["Glasses_SafetyGoggles", "Glasses_Sun", "Glasses_Aviators", "Glasses_Shooting"]) expect(isPrescriptionGlasses(`Base.${type}`)).toBe(false);
  });

  test("the DMN never dresses the character in them, but still picks other garments", () => {
    const normal = glasses(1, "Glasses_Normal");
    const shirt = item(2, "Shirt", "衬衫", "Clothing", 0.3, { clothing: { bodyLocation: "Shirt", wetness: 0 } });
    expect(pickWearable({ backBag: null }, [normal], new Set())).toBeNull();
    expect(pickWearable({ backBag: null }, [normal, shirt], new Set())?.id).toBe(2);
    expect(pickWearable({ backBag: null }, [glasses(3, "Glasses_Sun")], new Set())?.id).toBe(3);
  });

  test("prefetch drops 'put on' for carried prescription glasses, keeps 'take off' for worn ones and 'put on' for sunglasses", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [glasses(10, "Glasses_Reading"), glasses(11, "Glasses_Normal", { equipped: true }), glasses(12, "Glasses_Sun")];
    bridge.interactMenus.set("item:10", [opt([1], "穿上", WEAR), opt([2], "丢弃", "ISInventoryPaneContextMenu.onDropItems")]);
    bridge.interactMenus.set("item:11", [opt([1], "脱下", UNEQUIP)]);
    bridge.interactMenus.set("item:12", [opt([1], "穿上", WEAR)]);
    const result = await prefetchNative(bridge, { items: bridge.inventoryItems, fixtures: [], tvs: [], beds: [] }, { paceMs: 0 });
    const fns = (id: number) => [...result.interactions.values()].filter((ref) => ref.target.kind === "item" && ref.target.itemId === id).map((ref) => ref.fn);
    expect(fns(10)).not.toContain(WEAR);
    expect(fns(11)).toEqual([UNEQUIP]);
    expect(fns(12)).toEqual([WEAR]);
  });

  test("[现场] tells the character it is wearing prescription glasses; sunglasses are not mentioned", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.inventoryItems = [glasses(11, "Glasses_Normal", { equipped: true })];
    const text = (await readSituation(bridge, { radius: 8, prefetch: false })).text;
    expect(text).toContain("正戴着度数眼镜");
    bridge.inventoryItems = [glasses(12, "Glasses_Sun", { equipped: true }), glasses(13, "Glasses_Reading")];
    const other = (await readSituation(bridge, { radius: 8, prefetch: false })).text;
    expect(other).not.toContain("正戴着度数眼镜");
    expect(other).not.toContain("Glasses_Reading");
  });
});

describe("a dirty dressing is named in the wound line", () => {
  const wounds = async (injuries: unknown[]) => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.injuries = injuries as never;
    const text = (await readSituation(bridge, { radius: 8, prefetch: false })).text;
    return text.split("\n").find((line) => line.startsWith("伤势：")) ?? "";
  };
  test("bandageLife <= 0 says the dressing is dirty, with or without pain", async () => {
    expect(await wounds([{ part: "左脚", bandaged: true, pain: 47, bandageLife: 0 }])).toBe("伤势：左脚(已包扎，痛47，绷带脏了，建议换干净布/绷带)");
    expect(await wounds([{ part: "右手", bandaged: true, pain: 3, bandageLife: -1 }])).toContain("右手(已包扎，绷带脏了");
    expect(await wounds([{ part: "右手", bandaged: true, pain: 3, bandageLife: 12 }])).toBe("伤势：没有伤口");
    expect(await wounds([{ part: "右手", bandaged: false, bandageLife: 0, scratched: true }])).not.toContain("绷带脏了");
  });
});

describe("the compiler refuses idling in waits", () => {
  const compile = (nodes: unknown[]) => compilePlan({ nodes });
  test("two waits in a row are refused with a reason that points at what to do instead", () => {
    const result = compile([{ action: { type: "wait", seconds: 10, sit: true } }, { action: { type: "wait", seconds: 10 } }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join(" ")).toContain("连续两个 wait");
  });
  test("a wait between other steps, and short waits of 3-30 s, still compile", () => {
    expect(compile([{ action: { type: "wait", seconds: 3 } }, { action: { type: "sleep" } }, { action: { type: "wait", seconds: 30 } }]).ok).toBe(true);
    expect(compile([{ action: { type: "wait", seconds: 15, sit: true } }]).ok).toBe(true);
  });
  test(`one wait longer than ${MAX_WAIT_SECONDS} s is refused`, () => {
    expect(compile([{ action: { type: "wait", seconds: 31 } }]).ok).toBe(false);
    for (const seconds of [120, 300, 600]) {
      const result = compile([{ action: { type: "wait", seconds } }]);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues.join(" ")).toContain("wait.seconds");
    }
  });
});

describe("the prompt carries the pain and glasses guidance", () => {
  test("painkillers instead of chained waits, and no glasses for the not short-sighted", () => {
    expect(SYSTEM_PROMPT).toContain("Painkillers");
    expect(SYSTEM_PROMPT).toContain("绝不靠连写 wait");
    expect(SYSTEM_PROMPT).toContain("不近视不要戴普通/老花眼镜");
  });
});
