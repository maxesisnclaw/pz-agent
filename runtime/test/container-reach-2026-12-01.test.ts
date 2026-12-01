import { describe, expect, test } from "bun:test";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { scrubKeys, viewerText as serverViewerText } from "../src/broadcast";
import { compilePlan } from "../src/plan-dag";
import * as overlay from "../public/overlay.js";
import { container, FakeBridge, HOME, item } from "./fake-bridge";
import { until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake) });
  return { bridge, exec, wakes };
}

const settled = (exec: DagExecutor): boolean => !exec.planView || exec.planView.nodes.every((node) => node.state === "done" || node.state === "skipped");
const approaches = (bridge: FakeBridge) => bridge.cerebellum.adopted.filter((order) => order.stance === "approach");

const WASHER = "obj:2159,6086,0:2:0";

describe("loot_nearby / store_loot find a box far beyond 6 tiles and walk up to it first", () => {
  test("loot_nearby: a box 10 tiles away is found (24-tile scan with corpses) and approached before the transfer", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.containerList = [container(WASHER, "washer", HOME.x + 10, HOME.y, 20, [item(2, "Can", "罐头", "Food", 0.5)])];
    exec.load(plan({ title: "翻洗衣机", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: WASHER } }] }));
    await until(() => settled(exec), 4_000, "the loot");
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
    expect(approaches(bridge)).toHaveLength(1);
    expect(approaches(bridge)[0]!.anchor).toMatchObject({ x: HOME.x + 10, y: HOME.y });
    expect(bridge.called("transferItem")).toHaveLength(1);
    expect(bridge.containerOptionsSeen[0]).toMatchObject({ includeFloor: true, includeVehicles: true, includeCorpses: true });
    expect(bridge.calls.find((call) => call.name === "containers")!.args).toBe(24);
    expect(bridge.player.x).toBe(HOME.x + 10);
  });

  test("loot_nearby: a corpse container can be looted", async () => {
    const { bridge, exec, wakes } = rig();
    const key = "corpse:2159,6086,0:2";
    bridge.containerList = [container(key, "corpse", HOME.x + 3, HOME.y, 10, [item(5, "Bandage", "绷带", "FirstAid", 0.1)])];
    exec.load(plan({ title: "摸尸体", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: key } }] }));
    await until(() => settled(exec), 4_000, "the loot");
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
    expect(bridge.called("transferItem")).toHaveLength(1);
  });

  test("loot_nearby: a box on another floor is approached with its floor", async () => {
    const { bridge, exec } = rig();
    bridge.containerList = [container(WASHER, "washer", HOME.x + 2, HOME.y, 20, [item(2, "Can", "罐头", "Food", 0.5)], 1)];
    exec.load(plan({ title: "上楼翻", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: WASHER } }] }));
    await until(() => settled(exec), 4_000, "the loot");
    expect(approaches(bridge)[0]!.anchor).toMatchObject({ z: 1 });
    expect(bridge.called("transferItem")).toHaveLength(1);
  });

  test("loot_nearby: a box that is right here is not walked to", async () => {
    const { bridge, exec } = rig();
    bridge.containerList = [container(WASHER, "washer", HOME.x + 1, HOME.y, 20, [item(2, "Can", "罐头", "Food", 0.5)])];
    exec.load(plan({ title: "翻", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: WASHER } }] }));
    await until(() => settled(exec), 4_000, "the loot");
    expect(approaches(bridge)).toHaveLength(0);
    expect(bridge.called("transferItem")).toHaveLength(1);
  });

  test("loot_nearby: past 24 tiles it says so in plain words (not 现场没有)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.containerList = [container(WASHER, "washer", HOME.x + 30, HOME.y, 20, [item(2, "Can", "罐头", "Food", 0.5)])];
    exec.load(plan({ title: "翻", nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: WASHER } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]!.note).toContain("附近 24 格内找不到");
    expect(wakes[0]!.note).not.toContain("现场没有");
  });

  test("store_loot: a box 10 tiles away is approached first, then filled", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [item(7, "Hammer", "锤子", "Tool", 1)];
    bridge.containerList = [container(WASHER, "locker", HOME.x + 10, HOME.y, 30, [])];
    exec.load(plan({ title: "放东西", nodes: [{ id: "n1", action: { type: "store_loot", containerKey: WASHER } }] }));
    await until(() => settled(exec), 4_000, "the store");
    expect(wakes.filter((wake) => wake.event === "blocked")).toHaveLength(0);
    expect(approaches(bridge)).toHaveLength(1);
    expect(bridge.called("transferItem")).toHaveLength(1);
    expect(bridge.calls.find((call) => call.name === "containers")!.args).toBe(24);
    expect(bridge.player.x).toBe(HOME.x + 10);
  });
});

describe("no engine key reaches a viewer", () => {
  const keys = ["obj:2159,6086,0:2:0", "obj:2159,6086,-1:2:0", "corpse:2159,6086,0:2", "door:2159,6086,0:3", "window:2159,6086,1:4", "floor:2159,6086,0", "veh:12", "vehicle:7"];
  const leak = /\b(?:obj|corpse|door|window|floor|veh|vehicle):\d/;

  test("the overlay's viewerText scrubs every key, in any sentence", () => {
    for (const key of keys) {
      for (const line of [`现场没有 ${key} 这个箱子`, `把 3 件东西放进了 ${key}`, `从 \`${key}\` 拿了 1 件`, `附近没有 ${key}`, `翻 ${key} 之后位置没变`, `附近 24 格内找不到 ${key} 这个箱子（可能已被搬走）`]) {
        const shown = overlay.viewerText(line)!;
        expect(shown).not.toMatch(leak);
        expect(shown).not.toContain(key);
        expect(serverViewerText(line)).not.toMatch(leak);
      }
    }
    expect(overlay.viewerText("现场没有 obj:2159,6086,0:2:0 这个箱子")).toBe("找不到那个箱子");
    expect(overlay.viewerText("把 3 件东西放进了 obj:2159,6086,0:2:0")).toBe("把 3 件东西放进了那个箱子");
    expect(scrubKeys("现场没有 obj:2159,6086,0:2:0 这个箱子")).toBe("找不到那个箱子");
    expect(overlay.viewerText("现场没有 corpse:2159,6086,0:2 这个箱子")).not.toContain("corpse");
    expect(overlay.viewerText("现场没有 door:2159,6086,0:3 这扇门窗")).toBe("找不到那扇门");
  });

  test("the plan card text (title, reason, trigger note, dmn note) is scrubbed too", () => {
    const reason = overlay.planReason({ plan: { thinking: true, triggerNote: "现场没有 obj:2159,6086,0:2:0 这个箱子", reason: "去 window:1,2,0:3", dmnLabel: null, nodes: [] }, evolution: null } as never);
    expect(reason.text).not.toMatch(leak);
    const calm = overlay.planReason({ plan: { thinking: false, triggerNote: null, reason: "翻 corpse:1,2,0:3 身上的东西", dmnLabel: null, nodes: [] }, evolution: null } as never);
    expect(calm.text).not.toMatch(leak);
    const dmn = overlay.planReason({ plan: { dmnLabel: "顺手", dmnNote: "整理 obj:1,2,0:1:0", nodes: [] }, evolution: null } as never);
    expect(dmn.text).not.toMatch(leak);
    expect(overlay.goalLine({ plan: { title: "翻 door:1,2,0:3", nodes: [{}] }, goal: { label: "x" } } as never)).not.toMatch(leak);
  });
});
