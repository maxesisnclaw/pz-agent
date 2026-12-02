import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { AlertLog } from "../src/alerts";
import { actionSteps, buildBroadcast, buildVitals, scrubTerms, viewerText, WEIGHT_NEAR_LIMIT, ZOMBIE_ALERT_METERS, zombieBrief, zombieText } from "../src/broadcast";
import { RUNTIME_ROOT } from "../src/config";
import { createControlHandler } from "../src/control-server";
import { ExploredBuildings } from "../src/explored";
import { EXPERIMENT_POOL, EvolutionLedger, GenerationCycle, type GenerationStatus, type RespawnPort } from "../src/generations";
import { isBareJsonText, L2Brain, type BrainSession } from "../src/l2-brain";
import { ObsController } from "../src/obs-controller";
import { PolicyStore } from "../src/policy";
import type { PlanView } from "../src/plan-dag";
import { baseFoodStock, describeLogout, reportClassOf, ShiftTracker, type ShiftSummary } from "../src/shift";
import { TokenCostLedger, type CostWindow } from "../src/token-cost";
import { regionLabel } from "../src/view";
import * as overlay from "../public/overlay.js";
import * as standby from "../public/standby.js";
import * as live from "../public/live.js";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const TOKEN = "m3-test-token";
const quietSession: BrainSession = { systemPrompt: "x", prompt: async () => undefined, compact: async () => ({}), contextUsage: () => ({ tokens: 1, contextWindow: 1_000_000 }), subscribe: () => () => undefined, dispose: () => undefined };

function liveRig(options: { obs?: ObsController; cost24h?: () => CostWindow; generation?: () => GenerationStatus } = {}) {
  const rig = makeRig();
  const alerts = new AlertLog();
  const brain = new L2Brain({ session: quietSession, engine: rig.engine, events: rig.events, policy: rig.policy });
  const handle = createControlHandler({ token: TOKEN, engine: rig.engine, brain, policy: rig.policy, events: rig.events, alerts, obs: options.obs, cost24h: options.cost24h, generation: options.generation });
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await handle(new Request(`http://x${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a page
    }
    return { status: response.status, text, json, headers: response.headers };
  };
  return { ...rig, handle, call };
}

const beans = (id: number) => item(id, "TinnedBeans", "Tinned Beans", "Food", 0.5, { food: { hungerChange: -0.2, calories: 260 } });
const crowbar = (id: number) => item(id, "Crowbar", "Crowbar", "Tool", 1.5);
const bandage = (id: number) => item(id, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true } });
const fuel = (id: number) => item(id, "PetrolCan", "Petrol Can", "Tool", 2, { fluid: { amount: 2, capacity: 4 } });
const policy = () => new PolicyStore(null).get();

describe("shift tracker", () => {
  const clockAt = () => {
    const clock = { t: 1_000_000 };
    return { clock, now: () => clock.t };
  };

  test("before the character has been in the game there is nothing to report", () => {
    const summary = new ShiftTracker(null).summary();
    expect(summary).toMatchObject({ startedAt: null, active: false, aliveMs: 0, clearedHouses: 0, stored: { total: 0, highlight: 0, highlights: [] } });
    expect(summary.baseFood).toEqual({ days: null, kcal: 0, scannedAt: null });
  });

  test("how long the shift lasted: running while online, frozen at the logout, and a new one starts after it", () => {
    const { clock, now } = clockAt();
    const tracker = new ShiftTracker(null, now);
    tracker.onOnline(true, { loggedOut: false });
    clock.t += 90 * 60_000;
    expect(tracker.summary()).toMatchObject({ active: true, aliveMs: 90 * 60_000 });
    tracker.recordLogout("control: owner");
    clock.t += 30 * 60_000; // time passes while the menu is up
    tracker.onOnline(false, { loggedOut: true });
    expect(tracker.summary()).toMatchObject({ active: false, aliveMs: 90 * 60_000, logout: { label: "你在控制台让角色安全退服" } });
    tracker.onOnline(true, { loggedOut: false });
    expect(tracker.summary()).toMatchObject({ active: true, aliveMs: 0, logout: null });
  });

  test("a dropout of a few minutes is the same shift, a long one or a logout is a new shift", () => {
    const { clock, now } = clockAt();
    const tracker = new ShiftTracker(null, now, 3 * 60_000);
    const stack = policy();
    tracker.onOnline(true, { loggedOut: false });
    tracker.recordStored(crowbar(1), stack);
    clock.t += 60_000;
    tracker.onOnline(false, { loggedOut: false });
    clock.t += 2 * 60_000;
    tracker.onOnline(true, { loggedOut: false });
    expect(tracker.summary().stored.total).toBe(1);
    clock.t += 60_000;
    tracker.onOnline(false, { loggedOut: false });
    clock.t += 10 * 60_000;
    tracker.onOnline(true, { loggedOut: false });
    expect(tracker.summary().stored.total).toBe(0);
  });

  test("highlights are the treasure table and the wishlist; identical items stack, different ones stay separate lines", () => {
    const store = new PolicyStore(null);
    store.update({ wishlist: [{ id: "w", match: "Bandage", label: "绷带", maxCount: 5, mode: "auto_grab", addedBy: "user" }] });
    const tracker = new ShiftTracker(null);
    tracker.onOnline(true, { loggedOut: false });
    for (const entry of [crowbar(1), bandage(2), bandage(3), beans(4), beans(5), fuel(6), item(7, "Sledgehammer", "Sledgehammer", "Weapon", 3), item(8, "Socks", "Socks", "Clothing", 0.1)]) tracker.recordStored(entry, store.get());
    const { stored } = tracker.summary();
    expect(stored.total).toBe(8);
    expect(stored.highlights.map((line) => `${line.name} ×${line.count}|${line.classLabel}|${line.source}`)).toEqual(["绷带 ×2|医疗|wishlist", "撬棍 ×1|工具武器|treasure", "汽油桶 ×1|工具武器|treasure", "大锤 ×1|工具武器|treasure"]);
    expect(stored.highlight).toBe(stored.highlights.reduce((sum, line) => sum + line.count, 0));
    expect(stored.highlight).toBe(5);
    expect(stored.byClass.reduce((sum, entry) => sum + entry.count, 0)).toBe(stored.total);
  });

  test("a fuel can is a tool in the report, not a drink", () => {
    expect(reportClassOf(fuel(1), policy())).toBe("tool_weapon");
    expect(reportClassOf(item(2, "WaterBottle", "Water Bottle", "Misc", 0.6, { fluid: { amount: 1, capacity: 1, cleanWater: true } }), policy())).toBe("drink");
  });

  test("base food: calories (or the hunger bar when none are given) over 2000 a day; spoiled, appliance and floor food does not count", () => {
    const stock = baseFoodStock(
      [
        container("obj:fridge", "fridge", 0, 0, 40, [item(1, "Steak", "Steak", "Food", 1, { food: { calories: 1000, cooked: true } }), item(2, "Old", "Old Milk", "Food", 1, { food: { calories: 900, rotten: true } })]),
        container("obj:cupboard", "cupboard", 1, 0, 40, [beans(3), item(4, "Crackers", "Crackers", "Food", 0.2, { food: { hungerChange: -0.2 } })]),
        container("obj:stove", "stove", 2, 0, 5, [item(5, "Pie", "Pie", "Food", 1, { food: { calories: 5000 } })]),
        container("floor:1,1,0", "floor", 1, 1, 0, [item(6, "Apple", "Apple", "Food", 0.2, { food: { calories: 800 } })]),
        container("obj:books", "bookshelf", 3, 0, 20, [item(7, "Book", "Novel", "Literature", 0.3, { book: {} })]),
      ],
      policy(),
    );
    expect(stock).toEqual({ kcal: 1000 + 260 + 400, days: 0.8 });
  });

  test("the base food figure only changes when the boxes were really read", () => {
    const tracker = new ShiftTracker(null);
    tracker.onOnline(true, { loggedOut: false });
    tracker.recordBaseScan([container("obj:cupboard", "cupboard", 0, 0, 40, Array.from({ length: 8 }, (_, index) => beans(index + 1)))], policy());
    expect(tracker.summary().baseFood).toMatchObject({ days: 1, kcal: 2080 });
    tracker.recordBaseScan([{ ...container("obj:cupboard", "cupboard", 0, 0, 40), itemsPending: true }], policy());
    expect(tracker.summary().baseFood.days).toBe(1);
  });

  test("houses emptied counts only what was cleared since the shift began", () => {
    const stamp = { value: new Date(2026, 10, 28, 9, 0) };
    const explored = new ExploredBuildings(null, () => stamp.value);
    const clock = { t: new Date(2026, 10, 28, 9, 30).getTime() };
    explored.set(1, "cleared"); // before the shift
    const tracker = new ShiftTracker(explored, () => clock.t);
    tracker.onOnline(true, { loggedOut: false });
    stamp.value = new Date(2026, 10, 28, 10, 0);
    explored.set(2, "cleared");
    explored.set(3, "skipped_danger");
    explored.set(4, "cleared");
    expect(tracker.summary().clearedHouses).toBe(2);
  });

  test("why the character left, in plain words", () => {
    expect(describeLogout("desperate: bodyHealth 12, bleeding 3 part(s), zombie on top of the character")).toBe("角色受了重伤，僵尸贴身，已自动安全退服");
    expect(describeLogout("control: owner")).toBe("你在控制台让角色安全退服");
    expect(describeLogout("l2: 天黑了，屋里粮食够了")).toBe("助手判断退服：天黑了，屋里粮食够了");
    expect(describeLogout("whatever")).toBe("已安全退服");
  });
});

describe("the engine feeds the shift report", () => {
  test("a real unload run puts the haul into the report: totals, highlights and the base boxes' food", async () => {
    const rig = liveRig();
    rig.policy.update({ wishlist: [{ id: "w", match: "Hammer", label: "锤子", maxCount: 5, mode: "auto_grab", addedBy: "user" }] });
    rig.bridge.inventoryItems = [beans(1), crowbar(2), item(5, "Hammer", "Hammer", "Weapon", 1.5)]; // a bandage would stay in the pack: it is on the carry-keep list
    rig.bridge.containerList = [container("obj:cupboard", "cupboard", HOME.x + 1, HOME.y, 20), container("obj:medcab", "medicine", HOME.x + 2, HOME.y, 10), container("obj:locker", "locker", HOME.x + 3, HOME.y, 40), container("obj:crate", "crate", HOME.x + 4, HOME.y, 40)];
    await rig.engine.tick();
    expect(rig.engine.shift.summary().active).toBe(true);
    const order = await rig.engine.submitIntent({ kind: "unload_to_base" });
    expect(order.accepted).toBe(true);
    await until(() => rig.engine.status().task === null, 5_000, "unload");
    const summary = rig.engine.shift.summary();
    expect(summary.stored.total).toBe(3);
    expect(summary.stored.highlights.map((line) => `${line.name}×${line.count}`).sort()).toEqual(["撬棍×1", "锤子×1"]);
    expect(summary.stored.highlight).toBe(2);

    // the next scan at home counts what is now in the cupboard
    await sleep(5);
    rig.engine.shift.recordBaseScan((await rig.bridge.containers(12)).containers, rig.policy.get());
    expect(rig.engine.shift.summary().baseFood.kcal).toBeGreaterThan(0);
  });

  test("moving things between base boxes is not new stock", async () => {
    const rig = liveRig();
    rig.bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 40, [beans(1)]), container("obj:cupboard", "cupboard", HOME.x + 2, HOME.y, 40)];
    await rig.engine.tick();
    await rig.engine.submitIntent({ kind: "unload_to_base", sourceContainerKey: "obj:crate" });
    await until(() => rig.engine.status().task === null, 5_000, "unload");
    expect(rig.bridge.find("obj:cupboard")!.items).toHaveLength(1);
    expect(rig.engine.shift.summary().stored.total).toBe(0);
  });

  test("the engine scans the base boxes once in a while, only from the safehouse", async () => {
    const rig = liveRig();
    rig.bridge.containerList = [container("obj:cupboard", "cupboard", HOME.x + 1, HOME.y, 40, [beans(1), beans(2)])];
    await rig.engine.tick();
    expect(rig.engine.shift.summary().baseFood).toMatchObject({ kcal: 520 });
    const baseScans = () => rig.bridge.called("containers").filter((call) => call.args === 10).length; // the base look is 10 tiles wide, the ambient look 4
    expect(baseScans()).toBe(1);
    await rig.engine.tick();
    expect(baseScans()).toBe(1); // not again within the minute
    const away = liveRig();
    away.bridge.moveTo(HOME.x + 60, HOME.y);
    away.bridge.player.buildingId = null;
    await away.engine.tick();
    expect(away.engine.shift.summary().baseFood.days).toBeNull();
  });

  test("status separates \"bridge answered\" from the last answer's content", async () => {
    const rig = liveRig();
    await rig.engine.tick();
    expect(rig.engine.status()).toMatchObject({ bridgeReachable: true, inGame: true, gameState: "IngameState", online: true });
    const original = rig.bridge.health.bind(rig.bridge);
    rig.bridge.health = async () => {
      throw new Error("connection refused");
    };
    await rig.engine.tick();
    expect(rig.engine.status()).toMatchObject({ bridgeReachable: false, inGame: false, online: false });
    rig.bridge.health = original;
  });

  test("a change listener hears about pause, resume, bridge loss, menu state and logout - once per change", async () => {
    const rig = liveRig();
    const seen: string[] = [];
    rig.engine.onChange(() => {
      const status = rig.engine.status();
      seen.push(`${status.bridgeReachable ? "up" : "down"}/${status.gameState}/${status.paused ? "paused" : "auto"}/${status.loggedOut ? "out" : "in"}`);
    });
    await rig.engine.tick();
    await rig.engine.tick();
    await rig.engine.pause();
    rig.engine.resume();
    expect(seen).toEqual(["up/IngameState/auto/in", "up/IngameState/paused/in", "up/IngameState/auto/in"]);
    seen.length = 0;
    await rig.engine.safeLogout("control: owner");
    expect(seen[0]).toBe("up/IngameState/auto/out"); // the stream is told before the game starts leaving
    expect(seen.at(-1)).toBe("up/MainScreenState/auto/out");
    expect(rig.engine.shift.summary().logout?.label).toBe("你在控制台让角色安全退服");
  });
});

describe("what the stream pages are shown", () => {
  async function scenario() {
    const rig = liveRig();
    rig.policy.update({ needs: { hungerSoft: 0.9, hungerUrgent: 0.95, thirstSoft: 0.9, thirstUrgent: 0.95 } });
    rig.bridge.player.name = "艾琳";
    rig.bridge.player.gameDay = 3;
    rig.bridge.player.gameTime = "1993-07-11 09:05";
    rig.bridge.player.hunger = 0.37;
    rig.bridge.player.thirst = 0.6;
    rig.bridge.player.endurance = 0.9;
    rig.bridge.player.health = 0.87;
    rig.bridge.setZombies([{ distance: 12, x: HOME.x + 12, y: HOME.y, visible: true, sameBuilding: false }, { distance: 14, x: HOME.x + 14, y: HOME.y, visible: false, sameBuilding: true }]);
    await rig.engine.tick();
    return rig;
  }
  const status = async (rig: Awaited<ReturnType<typeof scenario>>) => (await rig.call("GET", "/control/status")).json;

  test("GET /control/status carries the broadcast picture and the OBS state next to everything else", async () => {
    const rig = await scenario();
    const body = await status(rig);
    expect(body.obs).toEqual({ enabled: false, connected: false, currentScene: null, targetScene: null });
    expect(body.broadcast.mode).toBe("ai");
    expect(body.broadcast.header).toMatchObject({ name: "艾琳", statusLabel: "AI 操作中", paused: false, gameDay: 3, clock: "09:05" });
    expect(body.broadcast.shift.active).toBe(true);
  });

  test("the live stream's status events carry it too", async () => {
    const rig = await scenario();
    const response = await rig.handle(new Request(`http://x/control/events?token=${TOKEN}`));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 2_000;
    while (!/event: status\ndata: .*"broadcast"/.test(text) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(text).toMatch(/event: status\ndata: .*"broadcast"/);
  });

  test("states: playing -> ai, owner has the keyboard -> human, logout / menu / bridge gone -> standby", async () => {
    const rig = await scenario();
    expect((await status(rig)).broadcast.mode).toBe("ai");
    await rig.call("POST", "/control/pause");
    const paused = (await status(rig)).broadcast;
    expect(paused.mode).toBe("human");
    expect(paused.header).toMatchObject({ statusLabel: "本人接管中", paused: true });
    await rig.call("POST", "/control/resume");
    rig.bridge.gameState = "MainScreenState";
    await rig.engine.tick();
    const menu = (await status(rig)).broadcast;
    expect(menu.mode).toBe("standby");
    expect(menu.standby.title).toBe("休息中，等待上线");
    rig.bridge.gameState = "IngameState";
    await rig.engine.tick();
    expect((await status(rig)).broadcast.mode).toBe("ai");
    await rig.call("POST", "/control/safe_logout", { reason: "owner" });
    const out = (await status(rig)).broadcast;
    expect(out.mode).toBe("standby");
    expect(out.standby.title).toBe("已安全退服，暂停挂机");
    expect(out.standby.recent[0].text).toBe("你在控制台让角色安全退服"); // newest first
  });

  test("the top bar says the same things in the same slots in both states; only the capsule text and the paused flag differ", async () => {
    const rig = await scenario();
    const ai = (await status(rig)).broadcast.header;
    await rig.call("POST", "/control/pause");
    const human = (await status(rig)).broadcast.header;
    expect({ ...ai, statusLabel: "", paused: false }).toEqual({ ...human, statusLabel: "", paused: false });
    expect([ai.statusLabel, human.statusLabel]).toEqual(["AI 操作中", "本人接管中"]);
  });

  test("vitals keep one colour; only near-the-limit load and critical values change it and say so", () => {
    const fine = buildVitals({ health: 0.87, hunger: 0.37, thirst: 0.6, endurance: 0.9, inventoryWeight: 10, maxWeight: 20 } as never);
    expect(fine.map((vital) => `${vital.label}${vital.percent}${vital.tone}`)).toEqual(["生命87normal", "饱食63normal", "水分40normal", "耐力90normal", "负重50normal"]);
    const bad = buildVitals({ health: 0.2, hunger: 0.9, thirst: 0.1, endurance: 0.1, inventoryWeight: 18, maxWeight: 20 } as never);
    expect(bad.map((vital) => [vital.label, vital.tone, vital.flag])).toEqual([["生命", "warn", "(危急)"], ["饱食", "warn", "(危急)"], ["水分", "normal", null], ["耐力", "warn", "(危急)"], ["负重", "warn", "(接近上限)"]]);
    expect(WEIGHT_NEAR_LIMIT).toBeLessThan(0.9);
    expect(buildVitals(null).every((vital) => vital.percent === null)).toBe(true);
  });

  test("the step bar: 3 or 4 steps, done / current / to do, following what the task reports", () => {
    const steps = (kind: string, progress: string) => actionSteps({ kind, progress } as never).map((step) => `${step.state[0]}:${step.label}`).join(" ");
    expect(steps("scavenge_neighborhood", "翻 箱柜")).toBe("d:出门 c:翻箱搜刮 t:回家入库");
    expect(steps("scavenge_neighborhood", "去 100,100 附近的民宅")).toBe("c:出门 t:翻箱搜刮 t:回家入库");
    expect(steps("scavenge_neighborhood", "unloading 3 item(s), round 1")).toBe("d:出门 d:翻箱搜刮 c:回家入库");
    expect(steps("scavenge_nearby", "heading back to 安全屋")).toBe("d:出门 d:翻箱搜刮 c:回家入库");
    expect(steps("shelter_and_lock", "closing and locking exterior openings")).toBe("d:走回安全屋 c:锁好门窗 t:拉上窗帘");
    expect(steps("watch_tv", "看节目")).toBe("d:回安全屋 d:打开电视 c:看节目 t:关电视");
    expect(actionSteps(null)).toEqual([]);
    for (const kind of ["scavenge_neighborhood", "scavenge_nearby", "unload_to_base", "shelter_and_lock", "maintain_needs", "watch_tv", "read_book", "opportunistic_grab"] as const) {
      const count = actionSteps({ kind, progress: "starting" }).length;
      expect(count).toBeGreaterThanOrEqual(3);
      expect(count).toBeLessThanOrEqual(4);
    }
  });

  test("distances are metres everywhere and no dotted fragments get through", () => {
    expect(viewerText("先把搜刮半径收窄到40格，离安全屋 12 格")).toBe("先把搜刮半径收窄到40 米，离安全屋 12 米");
    expect(viewerText("安全屋东南侧 15 格外")).toBe("安全屋东南侧 15 米外");
    expect(viewerText("拿到3件 · 入库 · 完成")).toBe("拿到3件，入库，完成");
  });

  test("the right card: goal with radius in metres and houses emptied today, nearest zombie in metres with indoor and total counts, two newest public lines tagged by who spoke", async () => {
    const rig = await scenario();
    rig.engine.explored.set(11, "cleared");
    rig.engine.explored.set(12, "cleared");
    rig.engine.explored.set(13, "skipped_danger");
    rig.engine.feed.push("pub", "第一条", { author: "阿狸" });
    rig.engine.feed.push("pub", "收到", { author: "艾琳", own: true });
    rig.engine.feed.push("pub", "第三条", { author: "老周" });
    rig.engine.feed.push("assistant", "半径收窄到 40 格，天黑前回屋", { tag: "decision" });
    const broadcast = (await status(rig)).broadcast;
    expect(broadcast.goal).toEqual({ label: "搜刮周边民宅", brief: "周边搜刮 30 米", radiusMeters: 30, clearedToday: 2 });
    expect(broadcast.zombie).toEqual({ nearestMeters: 12, indoors: 1, around: 2, text: "室内 1 只，最近 12 米（周边 2 只）", level: "alert", brief: "最近僵尸 12 米（警戒）" });
    expect(broadcast.chat.map((line: any) => [line.role, line.tag, line.text])).toEqual([["ai", "AI 艾琳", "收到"], ["teammate", "队友 老周", "第三条"]]);
    expect(broadcast.decision.text).toBe("半径收窄到 40 米，天黑前回屋");
    expect(broadcast.human.lastChat.tag).toBe("队友 老周");
  });

  test("with nothing hunting nearby the zombie row says so", async () => {
    const rig = await scenario();
    rig.bridge.setZombies([]);
    await rig.engine.tick();
    expect((await status(rig)).broadcast.zombie).toEqual({ nearestMeters: null, indoors: 0, around: 0, text: "近距无威胁", level: "safe", brief: "近距无僵尸（安全）" });
  });

  test("one set of numbers, one sentence: never \"no zombies nearby\" next to \"73 around\"", async () => {
    expect(zombieText({ nearestMeters: null, indoors: 0, around: 73 }, false)).toBe("近距无威胁（已加载区 73 只）");
    expect(zombieText({ nearestMeters: null, indoors: 0, around: 0 }, true)).toBe("近距无威胁");
    expect(zombieText({ nearestMeters: 11, indoors: 0, around: 73 }, false)).toBe("室内 0 只，最近屋外 11 米（周边 73 只）");
    expect(zombieText({ nearestMeters: 5, indoors: 2, around: 73 }, false)).toBe("室内 2 只，最近 5 米（周边 73 只）");
    expect(zombieText({ nearestMeters: 11, indoors: 0, around: 73 }, true)).toBe("最近僵尸 11 米（周边 73 只）");
    // the walled-off zombies of the loaded area: far, outside, no line of sight, not hunting -> no threat, and the text says so
    const rig = await scenario();
    rig.bridge.setZombies(Array.from({ length: 73 }, (_, index) => ({ distance: 30 + index, x: HOME.x + 30 + index, y: HOME.y, visible: false, sameBuilding: false })));
    await rig.engine.tick();
    const zombie = (await status(rig)).broadcast.zombie;
    expect(zombie).toEqual({ nearestMeters: null, indoors: 0, around: 73, text: "近距无威胁（已加载区 73 只）", level: "safe", brief: "近距无僵尸（安全）" });
    expect(zombie.text).not.toContain("附近没有僵尸");
  });

  test("a safehouse whose name already holds the room name is not said twice", () => {
    const home = { name: "客厅安全屋", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingId: 7 };
    const at = (roomName: string | null) => ({ x: HOME.x, y: HOME.y, z: 0, buildingId: 7, isOutside: false, roomName }) as never;
    const store = (name: string) => ({ safehouse: { ...home, name } }) as never;
    expect(regionLabel(at("livingroom"), store("客厅安全屋"))).toBe("客厅安全屋");
    expect(regionLabel(at("kitchen"), store("客厅安全屋"))).toBe("客厅安全屋（厨房）");
    expect(regionLabel(at("kitchen"), store("安全屋"))).toBe("安全屋（厨房）");
    expect(regionLabel(at(null), store("安全屋"))).toBe("安全屋");
  });

  test("a decision from before the character entered the game again is gone; a new one shows", async () => {
    const rig = await scenario();
    rig.engine.feed.push("assistant", "退服已确认 已经在主菜单", { tag: "decision" });
    rig.bridge.gameState = "MainScreenState";
    await rig.engine.tick();
    rig.bridge.gameState = "IngameState";
    await rig.engine.tick();
    const back = (await status(rig)).broadcast;
    expect(back.mode).toBe("ai");
    expect(back.decision).toBeNull();
    expect(back.human.lastBrief?.text ?? "").not.toContain("退服已确认");
    rig.engine.feed.push("assistant", "回来了，先在家附近转转", { tag: "decision" });
    expect((await status(rig)).broadcast.decision.text).toBe("回来了，先在家附近转转");
  });

  test("the standby summary is strictly newest first by real time, whatever order the lines were written in", async () => {
    const rig = await scenario();
    const stamp = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const push = (at: string, text: string) => {
      const item = rig.engine.feed.push("assistant", text, { tag: "task" });
      item.at = at;
    };
    push(stamp(41), "甲");
    push(stamp(40), "乙");
    push(stamp(45), "丙");
    await rig.call("POST", "/control/safe_logout", { reason: "owner" });
    const recent = (await status(rig)).broadcast.standby.recent;
    const times = recent.map((line: { at: string }) => Date.parse(line.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(recent.map((line: { text: string }) => line.text).filter((text: string) => "甲乙丙".includes(text))).toEqual(["乙", "甲", "丙"]);
    // the page puts them in the same order, and also repairs a feed that arrives scrambled
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("standby.html"));
    const scrambled = { ...(await status(rig)).broadcast, standby: { ...(await status(rig)).broadcast.standby, recent: [recent.at(-1), recent[1], recent[0], ...recent.slice(2, -1)] } };
    const facts = standby.renderStandby(win.document as unknown as Document, scrambled, new Date());
    expect(facts.recent.map((row: { text: string }) => row.text).filter((text: string) => "甲乙丙".includes(text))).toEqual(["乙", "甲", "丙"]);
    expect(facts.recent[0].text).toBe("你在控制台让角色安全退服"); // the logout is the newest of all
  });

  test("the take-over bar: last brief is the newest task or decision line, never a pause note", async () => {
    const rig = await scenario();
    rig.engine.feed.push("assistant", "出门逐栋搜刮附近民宅完成：搜完2栋，拿到9件", { tag: "task" });
    await rig.call("POST", "/control/pause");
    const human = (await status(rig)).broadcast.human;
    expect(human.lastBrief.text).not.toContain("暂停");
    expect(human.lastBrief.text.length).toBeGreaterThan(0);
  });

});

// ---- the page files -------------------------------------------------------------------------------------------------------

const read = (name: string) => readFileSync(join(RUNTIME_ROOT, "public", name), "utf8");
const bodyOf = (html: string) => /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");
const PAGE_FILES = ["overlay.html", "overlay.js", "overlay.css", "standby.html", "standby.js", "standby.css", "live.js", "live.css"];
const BANNED = [/\bL[012]\b/, /Bridge/i, /compact/i, /policy\.json/i, /stateSeq/i, /\bSSE\b/, /Guarded Intent/i, /\u00b7/, /IngameState/, /MainScreen/, /\bundefined\b/, /\bnull\b(?![\s,;)])/, /TODO/, /小脑/];

describe("stream page files", () => {
  for (const name of PAGE_FILES) {
    test(`${name}: no engine words, no middle dots, no secrets`, () => {
      // the approved prototype writes three middle dots: the capsule `第 N 代 · 状态`, the title `跨代进化 · 第 N 代`,
      // and the fired answer of the route box (`被发现（2 只） → 先拉开距离 · 重新规划中`)
      const text = read(name)
        .replaceAll("`第 ${generation} 代 · ${broadcast.header.statusLabel}`", "")
        .replaceAll("跨代进化 · 第 ${generation} 代", "")
        .replaceAll(" · 重新规划中", "");
      for (const banned of BANNED) if (!(name.endsWith(".js") && /undefined|null/.test(String(banned)))) expect(text).not.toMatch(banned);
      expect(text).not.toMatch(/PZ_CONTROL_TOKEN|Bearer [A-Za-z0-9_-]{16,}/);
      expect(text).not.toMatch(/[\u00b7\u2022\u30fb]/);
    });
  }

  test("changelog.json (the version card's words): no engine words, no middle dots, no latin words, no secrets", () => {
    const text = readFileSync(join(RUNTIME_ROOT, "changelog.json"), "utf8");
    for (const banned of BANNED) expect(text).not.toMatch(banned);
    expect(text).not.toMatch(/[\u00b7\u2022\u30fb]/);
    expect(text).not.toMatch(/PZ_CONTROL_TOKEN|Bearer [A-Za-z0-9_-]{16,}/);
    // what the viewer reads is Chinese: the only latin letters are the version numbers
    const lines = (JSON.parse(text) as { releases: Array<{ items: string[]; summary: string }> }).releases.flatMap((release) => [...release.items, release.summary]);
    for (const line of lines) expect(line).not.toMatch(/[A-Za-z]/);
  });

  test("the real token from runtime/.env (when there is one) is in no page file", () => {
    const envFile = join(RUNTIME_ROOT, ".env");
    if (!existsSync(envFile)) return;
    const token = /^PZ_CONTROL_TOKEN=(.+)$/m.exec(readFileSync(envFile, "utf8"))?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (!token) return;
    for (const name of PAGE_FILES) expect(read(name)).not.toContain(token);
  });

  test("both pages and their files are served without a token, with no store and a tight policy; API routes still need one", async () => {
    const rig = liveRig();
    for (const path of ["/overlay", "/standby", "/overlay.js", "/overlay.css", "/standby.js", "/standby.css", "/live.js", "/live.css"]) {
      const page = await rig.call("GET", path, undefined, null);
      expect([path, page.status]).toEqual([path, 200]);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(page.text).not.toContain(TOKEN);
    }
    expect((await rig.call("GET", "/overlay", undefined, null)).headers.get("content-type")).toContain("text/html");
    expect((await rig.call("GET", "/control/status", undefined, null)).status).toBe(401);
    expect((await rig.call("POST", "/control/obs/scene", { scene: "standby" }, null)).status).toBe(401);
  });

  test("the pages read their token from the address (?token=) or the owner's saved copy, and talk to the stream with it", () => {
    expect(live.tokenFromLocation("?token=abc&x=1")).toBe("abc");
    expect(live.tokenFromLocation("?preview=1", "saved")).toBe("saved");
    expect(live.tokenFromLocation("?token=%20%20", "saved")).toBe("saved");
    expect(live.tokenFromLocation("")).toBe("");
    const source = read("live.js");
    expect(source).toContain("Authorization: `Bearer ${token}`");
    expect(source).toContain("/control/events?token=");
    expect(source).toContain("缺少访问令牌");
  });

  test("overlay is transparent over the game; the two cards of the approved prototype sit in the gaps of the game's own HUD; type follows the frame up to 15 px", () => {
    const css = read("overlay.css");
    expect(css).toMatch(/html,\s*body\s*{[^}]*background:\s*transparent/);
    // below 1920 px everything scales with the frame; above it the type stops at 15 px (a 1440p or 4K source must not blow the cards up)
    expect(css).toMatch(/html\s*{[^}]*font-size:\s*clamp\(7px,\s*0\.78125vw,\s*15px\)/);
    expect(read("live.css")).toMatch(/html\s*{\s*font-size:\s*min\(1\.25vw,\s*2\.2222vh\)/);
    const sizes = [...css.matchAll(/font-size:\s*([\d.]+)rem/g)].map((match) => Number(match[1]));
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(0.7); // only the preview-only HUD labels are this small
    // the biggest type on the page is the danmaku reply (25 px at 1920, 1.6667rem), then the action lines (proto-A-v2: 20 px, 1.34rem fresh 22 px 1.46rem) and the version card's two lines (20 px, 1.3333rem)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1.6667);
    expect(sizes.filter((size) => size > 1.25).sort()).toEqual([1.3333, 1.34, 1.46, 1.6667]);
    // top right: 290 px wide at 15 px type, 40 px from the top (2.6667rem: under the game's own ~32 px top bar with the container
    // counter such as 冰箱 0/40), 200 px from the right edge (10.4167% of 1920): right of it the game's own speed strip
    // (x 1750..1910, y 6..40) keeps every pixel; never anchored on the left
    expect(css).toMatch(/\.topbar\s*{[^}]*top:\s*2\.6667rem[^}]*right:\s*10\.4167%[^}]*width:\s*19\.3333rem/);
    expect(2.6667 * 15).toBeCloseTo(40, 0); // below the vanilla top bar (about 32 px tall), not on top of it
    expect(2.6667 * 15).toBeGreaterThan(32);
    expect(1920 - 0.104167 * 1920).toBeCloseTo(1720, 0); // the right edge lands at 1720, clear of the speed strip
    expect(1920 - 0.104167 * 1920 - 19.3333 * 15).toBeCloseTo(1430, 0); // and the box is 290 px wide, so x 1430..1720
    expect(css).not.toMatch(/\.topbar\s*{[^}]*left:/);
    expect(css).not.toMatch(/\.topbar\s*{[^}]*grid-template-columns/);
    expect(css).not.toMatch(/\.topbar \.name\s*{[^}]*(text-overflow|overflow:\s*hidden)/); // the whole name is shown
    // bottom right: 760 px wide (50.6667rem), right edge 40 px in (2.0833%), bottom edge 48 px up (4.4444% of 1080): x 1120..1880;
    // the corner anchor is the one column `.br-stack` (the danmaku reply card above, the AI card under it)
    expect(css).toMatch(/\.br-stack\s*{[^}]*right:\s*2\.0833%[^}]*bottom:\s*4\.4444%/);
    expect(css).not.toMatch(/\.panel\s*{[^}]*(right|bottom):/);
    expect(0.044444 * 1080).toBeCloseTo(48, 0);
    expect(css).toMatch(/body\[data-mode="ai"\]\s+\.panel\.ai\s*{[^}]*width:\s*50\.6667rem/);
    expect(50.6667 * 15).toBeCloseTo(760, 0);
    // the 24 h spend strip and its 2 px share bar
    expect(css).toMatch(/\.cbar\s*{[^}]*height:\s*2px/);
    expect(css).toMatch(/\.cost \.tok \.cr b\s*{\s*color:\s*#7db4e8/);
    expect(css).toMatch(/\.steps li\.arr\s*{[^}]*border:\s*0/);
    // the game's own chat box (bottom left) is not drawn again
    expect(css).not.toMatch(/\.chat\b/);
    expect(read("overlay.html")).not.toMatch(/ov-chat|class="chat"/);
    expect(read("overlay.js")).not.toMatch(/renderChat|ov-chat/);
    // the HUD zones are drawn in the preview only; the mood icons zone is y 85..360 of 1080
    expect(css).toMatch(/\.guides\s*{\s*display:\s*none/);
    expect(css).toMatch(/body\.preview\s+\.guides\s*{[^}]*display:\s*block/);
    expect(css).toMatch(/\.g-moodle\s*{[^}]*top:\s*7\.9%[^}]*height:\s*25\.4%/);
    // the only raw viewport unit left is the one clamp() on html
    expect(css.replace(/\/\*[\s\S]*?\*\//g, "").match(/\d\s*vw/g)).toHaveLength(1);
  });

  test("the only middle dots in the page files: the capsule, the evolution title and the fired answer of the route box", () => {
    // the third one is the prototype's `被发现（2 只） → 先拉开距离 · 重新规划中`: it says the route is being redrawn, nothing else
    expect(read("overlay.js").match(/\u00b7/g)).toHaveLength(2);
    expect(read("overlay.js")).toContain("`第 ${generation} 代 · ${broadcast.header.statusLabel}`");
    expect(read("overlay.js")).toContain(" · 重新规划中");
    expect(read("standby.js")).toContain("跨代进化 · 第 ${generation} 代");
    expect(read("overlay.html") + read("standby.html") + read("overlay.css") + read("standby.css")).not.toMatch(/\u00b7/);
  });

  test("standby is opaque, sized for 16:9 and draws the orange countdown capsule only when it is not hidden", () => {
    const css = read("standby.css");
    expect(css).toMatch(/html,\s*body\s*{[^}]*background:\s*#0c1114/);
    expect(css).toMatch(/\.stats\s*{[^}]*repeat\(4,/);
    expect(css).toMatch(/\.count\s*{[^}]*background:\s*var\(--warn\)/);
    expect(css).toMatch(/\.count\[hidden\]\s*{\s*display:\s*none/);
    expect(css).toMatch(/\.stat:nth-child\(3\)\s+\.s\s*{[^}]*white-space:\s*nowrap/); // the loot detail is one line
    expect(read("standby.html")).toMatch(/<div class="count" id="sb-count" hidden>/);
  });
});

// ---- v2 fixtures: a cost ledger, living and dead generations ----------------------------------------------------------------

function costLedger() {
  const ledger = new TokenCostLedger({ price: { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 }, currencyRate: 7.2, currencySymbol: "¥" });
  ledger.record("m", { input: 480_000, output: 90_000, cacheRead: 12_640_000, cacheWrite: 0 });
  return ledger;
}

const respawnPort = (): RespawnPort => ({
  standby: async () => undefined,
  safeLogout: async () => ({ ok: true }),
  newSingleplayer: async () => ({}),
  waitForLoading: async () => true,
  clickToStart: async () => ({}),
  waitForInGame: async () => true,
  onGenerationStart: async () => undefined,
});

/** Generation 4 is alive, with its question handed out. */
function livingCycle(generation = 4) {
  const ledger = new EvolutionLedger(null);
  ledger.advanceGeneration(generation);
  return new GenerationCycle({ ledger, respawn: respawnPort() });
}

/** Generation 3 just died: the second life was the best one, two lives in a row hit the same wall, the next question is picked. */
async function deadCycle(clock: { t: number }, delayMs = 272_000) {
  const ledger = new EvolutionLedger(null);
  ledger.advanceGeneration(3);
  ledger.addChampion({ generation: 2, saveName: null, survivedMs: (6 * 60 + 4) * 60_000, gameDays: 6, zombieKills: 20, clearedHouses: 5, storedItems: 138, playbook: "靠潜行拿书包与撬棍，避开主街清 5 栋民宅", endedAt: "2026-11-28T00:00:00.000Z" });
  ledger.addBottleneck("缺趁手武器", 2);
  ledger.addBottleneck("缺趁手武器", 3);
  const cycle = new GenerationCycle({ ledger, respawn: respawnPort(), now: () => clock.t, respawnDelayMs: delayMs });
  await cycle.onDeath(
    { generation: 3, saveName: null, aliveMs: 11_520_000, gameDays: 6, zombieKills: 17, clearedHouses: 6, storedItems: 138, cause: "倒下时 2 只僵尸在 4 格内，生命 6%", telemetry: [], actions: [] },
    { cause: "厨房耐力 31% 时 1v2 被咬未及时包扎", detail: "", condition: "耐力低于 40% 且徒手", instead: "先退回安全屋恢复或换武器，不硬拼", bottleneck: null, experimentResult: "两只落单僵尸可以正面打", playbook: "" },
  );
  return cycle;
}

/** What a stand-by screen shows for a character that is not in the game: the engine offline, the shift numbers of the prototype. */
async function awayBroadcast(generation: GenerationCycle | null, shiftOverride: Partial<ShiftSummary> = {}, withCost = true) {
  const rig = liveRig();
  rig.bridge.player.name = "陈默";
  await rig.engine.tick();
  rig.bridge.gameState = "MainScreenState";
  await rig.engine.tick();
  const shift: ShiftSummary = {
    ...rig.engine.shift.summary(),
    startedAt: "2026-11-28T10:56:00.000Z",
    endedAt: "2026-11-28T14:08:00.000Z",
    active: false,
    aliveMs: (3 * 60 + 12) * 60_000,
    gameDaysElapsed: 5,
    gameMinutesElapsed: 5 * 1440 + 19 * 60,
    clearedHouses: 6,
    kills: { total: 17, solo: 14, crowded: 3 },
    stored: { total: 138, highlight: 0, highlights: [], byClass: [{ label: "食物", count: 52 }, { label: "杂物", count: 46 }, { label: "工具武器", count: 31 }, { label: "医疗", count: 9 }] },
    logout: null,
    lastKnown: { name: "陈默", gameDay: 6, clock: "21:03" },
    ...shiftOverride,
  };
  const feed = rig.engine.feed;
  const stamp = (hhmm: string) => `2026-11-28T${hhmm}:00.000Z`;
  for (const [at, text] of [["13:41", "第 4 栋搜空，击杀落单僵尸 2 只"], ["13:49", "在第 5 栋仓库翻出 3 盒罐头，带回基地"], ["14:07", "被 2 只僵尸围在厨房，左臂被咬，继续翻柜"]] as const) feed.push("assistant", text, { tag: "task" }).at = stamp(at);
  return buildBroadcast({ status: rig.engine.status(), state: rig.engine.latestState(), policy: rig.policy.get(), feed: feed.recent(), explored: new ExploredBuildings(null), shift, cost24h: withCost ? costLedger().window24h() : null, generation: generation?.status() ?? null });
}

describe("overlay rendering", () => {
  async function drawn(setup?: (rig: ReturnType<typeof liveRig>) => Promise<void> | void, withCost = true) {
    const cycle = livingCycle(4);
    const cost = costLedger();
    const rig = liveRig({ generation: () => cycle.status(), cost24h: withCost ? () => cost.window24h() : undefined });
    rig.policy.update({ needs: { hungerSoft: 0.9, hungerUrgent: 0.95, thirstSoft: 0.9, thirstUrgent: 0.95 } });
    rig.bridge.player.name = "艾琳";
    rig.bridge.setZombies([{ distance: 24, x: HOME.x + 24, y: HOME.y, visible: true, sameBuilding: false }]);
    await rig.engine.tick();
    rig.engine.feed.push("pub", "晚点去北边吗", { author: "阿狸" });
    await setup?.(rig);
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("overlay.html"));
    const broadcast = (await rig.call("GET", "/control/status")).json.broadcast;
    overlay.renderOverlay(win.document as unknown as Document, broadcast);
    const text = (id: string) => win.document.getElementById(id)!.textContent;
    return { win, broadcast, text, doc: win.document, rig };
  }

  test("AI in charge: name, `第 N 代 · AI 操作中`, game time and region in the capsule", async () => {
    const { doc, text } = await drawn();
    expect(doc.body.dataset.mode).toBe("ai");
    expect(text("ov-name")).toBe("艾琳");
    expect(text("ov-status")).toBe("第 4 代 · AI 操作中");
    expect(text("ov-clock")).toBe("游戏第 2 天 12:00");
    expect(text("ov-region")).toBe("测试屋（厨房）");
    expect(doc.getElementById("ov-chat")).toBeNull(); // the game's own chat box stays the only one
    expect(doc.body.textContent).not.toContain("阿狸");
  });

  test("the card top: 24 h model spend in yuan, the four token figures in M with two decimals, a share bar of input, output and cache read", async () => {
    const { doc, text, broadcast } = await drawn();
    expect(broadcast.cost24h).toMatchObject({ inputM: 0.48, outputM: 0.09, cacheReadM: 12.64, cacheWriteM: 0, local: 2.38 });
    expect(doc.querySelector("#ov-cost small")!.textContent).toBe("AI 近 24h 花费");
    expect(text("ov-cny")).toBe("¥2.38");
    expect([...doc.querySelectorAll("#ov-cost .tok span")].map((node: any) => node.textContent)).toEqual(["输入0.48M", "输出0.09M", "缓存读12.64M", "缓存写0.00M"]);
    const widths = [...doc.querySelectorAll("#ov-cbar i")].map((node: any) => Number.parseFloat(node.style.width));
    expect(widths).toEqual([3.6, 0.7, 95.7]); // 0.48 / 0.09 / 12.64 of 13.21 M
    expect(doc.getElementById("ov-cost")!.hasAttribute("hidden")).toBe(false);
  });

  test("no spend ledger: the cost strip and its bar are put away, nothing like NaN is drawn", async () => {
    const { doc } = await drawn(undefined, false);
    expect(doc.getElementById("ov-cost")!.hasAttribute("hidden")).toBe(true);
    expect(doc.getElementById("ov-cbar")!.hasAttribute("hidden")).toBe(true);
    expect(doc.body.textContent).not.toMatch(/NaN|undefined|null/);
  });

  test("vitals: hunger, thirst, stamina and load as `7.4 / 上限 12`; goal on the left, the threat phrase on the right", async () => {
    const { doc, text } = await drawn();
    expect([...doc.querySelectorAll("#ov-vitals .vital")].map((node: any) => node.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/^饥饿\d+%$/), expect.stringMatching(/^口渴\d+%$/), expect.stringMatching(/^耐力\d+%$/), expect.stringMatching(/^负重[\d.]+ \/ 上限 [\d.]+$/)]));
    expect(doc.querySelectorAll("#ov-vitals .vital")).toHaveLength(4); // health only joins the row once it is critical
    expect(text("ov-goal")).toBe("目标：搜刮周边民宅");
    expect(text("ov-zombie")).toBe("最近僵尸 24 米（安全）");
    expect(doc.getElementById("ov-zombie")!.classList.contains("alert")).toBe(false);
  });

  test("a close zombie is an alert and says so; a critical value turns warning-coloured and health joins the row", async () => {
    const { doc, text } = await drawn(async (rig) => {
      rig.bridge.setZombies([{ distance: 9, x: HOME.x + 9, y: HOME.y, visible: true, sameBuilding: false }]);
      rig.bridge.player.health = 0.2;
      await rig.engine.tick();
    });
    expect(text("ov-zombie")).toBe("最近僵尸 9 米（警戒）");
    expect(doc.getElementById("ov-zombie")!.classList.contains("alert")).toBe(true);
    const warn = [...doc.querySelectorAll("#ov-vitals .vital.warn")].map((node: any) => node.textContent);
    expect(warn.some((line: string) => line.startsWith("生命"))).toBe(true);
    expect(warn.every((line: string) => line.includes("(危急)"))).toBe(true);
  });

  test("pain from the game's sleep-blocking threshold (25) joins the row as `疼痛 剧痛 睡不着` in the warning colour; below it the row stays clean", async () => {
    const painRow = async (pain: number) => {
      const { doc, broadcast } = await drawn(async (rig) => {
        rig.bridge.player.pain = pain;
        await rig.engine.tick();
      });
      return { rows: [...doc.querySelectorAll("#ov-vitals .vital")].map((node: any) => ({ text: node.textContent as string, warn: node.classList.contains("warn") as boolean })), broadcast };
    };
    const clean = await painRow(24);
    expect(clean.broadcast.vitals.some((vital: { key: string }) => vital.key === "pain")).toBe(false);
    expect(clean.rows).toHaveLength(4);
    expect(clean.rows.some((row: { text: string }) => row.text.includes("疼痛"))).toBe(false);
    const sore = await painRow(56);
    expect(sore.rows).toHaveLength(5);
    expect(sore.rows.find((row: { text: string }) => row.text.startsWith("疼痛"))).toEqual({ text: "疼痛剧痛睡不着", warn: true });
    expect(sore.broadcast.vitals.find((vital: { key: string }) => vital.key === "pain")).toMatchObject({ label: "疼痛", tone: "warn", flag: "睡不着", text: "剧痛" });
    expect((await painRow(90)).rows.find((row: { text: string }) => row.text.startsWith("疼痛"))!.text).toBe("疼痛极痛睡不着");
  });

  test("pain words by degree: 25-49 中度, 50-74 剧痛, 75 and up 极痛; nothing below 25, nothing without a state or a reading", () => {
    const pain = (value: unknown) => buildVitals({ health: 1, hunger: 0.1, thirst: 0.1, endurance: 1, inventoryWeight: 1, maxWeight: 20, pain: value } as never).find((vital) => vital.key === "pain");
    expect(pain(0)).toBeUndefined();
    expect(pain(24.9)).toBeUndefined();
    expect(pain(25)).toMatchObject({ text: "中度", tone: "warn", flag: "睡不着", percent: 25 });
    expect(pain(49.9)).toMatchObject({ text: "中度" });
    expect(pain(50)).toMatchObject({ text: "剧痛" });
    expect(pain(74)).toMatchObject({ text: "剧痛" });
    expect(pain(75)).toMatchObject({ text: "极痛" });
    expect(pain(100)).toMatchObject({ text: "极痛" });
    expect(pain(undefined)).toBeUndefined();
    expect(buildVitals(null).some((vital) => vital.key === "pain")).toBe(false);
    // it sits between the stamina and the load, so the row reads hunger, thirst, stamina, pain, load
    expect(buildVitals({ health: 1, hunger: 0.1, thirst: 0.1, endurance: 1, inventoryWeight: 1, maxWeight: 20, pain: 60 } as never).map((vital) => vital.key)).toEqual(["health", "satiety", "hydration", "endurance", "pain", "weight"]);
    expect(overlay.vitalRows([{ key: "pain", label: "疼痛", percent: 60, tone: "warn", flag: "睡不着", text: "剧痛" }])).toEqual([{ label: "疼痛", value: "剧痛", warn: true, flag: "睡不着" }]);
  });

  test("a running task shows the arrow strip: done, current, to do, with arrows between", async () => {
    const { doc, text } = await drawn(async (rig) => {
      void rig.engine.startTask("scavenge_neighborhood", async (ctx) => {
        ctx.report("翻 箱柜");
        await ctx.clock.sleep(5_000, ctx.signal).catch(() => undefined);
        return { status: "aborted", summary: "x" };
      }, { origin: "l2" });
      await sleep(20);
    });
    expect([...doc.querySelectorAll("#ov-steps li:not(.arr)")].map((node: any) => `${node.className}:${node.textContent}`)).toEqual(["done:出门", "current:翻箱搜刮", "todo:回家入库"]);
    expect(doc.querySelectorAll("#ov-steps li.arr")).toHaveLength(2);
    expect(text("ov-steps")).toBe("出门→翻箱搜刮→回家入库");
  });

  test("idle: the strip says the character is looking around; the reason line shows this life's question first, never an engine word", async () => {
    const { doc, text } = await drawn();
    expect(text("ov-steps")).toBe("暂时空闲，正在观察周边");
    expect(text("ov-decision")).toBe("决策理由当前课题：遇到一两只落单僵尸时迎战一次，记录挥击次数和掉血");
    expect(doc.getElementById("ov-decision")!.classList.contains("muted")).toBe(false);
    expect(doc.body.textContent).not.toMatch(/\bL[012]\b|undefined|NaN|Server/);
  });

  // ---- the mini route box of the approved v2 prototype ----
  const planOf = (over: Partial<PlanView> = {}): PlanView => ({
    title: "把厨房翻一遍",
    reason: "窗外有动静，先拿罐头再回屋锁门",
    nodes: [
      { id: "n1", label: "走到厨房", state: "done" },
      { id: "n2", label: "翻橱柜", state: "current" },
      { id: "n3", label: "拿走罐头", state: "pending" },
      { id: "n4", label: "回屋锁门", state: "pending" },
    ],
    activeBranches: [],
    thinking: false,
    whileThinkingLabel: null,
    triggerNote: null,
    ...over,
  });
  async function withPlan(plan: PlanView | null) {
    const { win, broadcast } = await drawn();
    broadcast.plan = plan;
    overlay.renderOverlay(win.document as unknown as Document, broadcast);
    return { win, doc: win.document };
  }
  const branchesOf = [
    { conditionLabel: "一只僵尸贴脸", targetLabel: "迎战", isAskL2: false, hit: false },
    { conditionLabel: "两只以上僵尸贴脸", targetLabel: "先背向拉开再决定", isAskL2: true, hit: false },
    { conditionLabel: "身上在流血", targetLabel: "先迎战推击再决定", isAskL2: true, hit: false },
    { conditionLabel: "耐力见底", targetLabel: "回屋锁门", isAskL2: false, hit: false },
  ];

  test("the route box: the plan's steps on one row, done ticked, the active one solid, arrows between, the goal line naming the route", async () => {
    const { doc } = await withPlan(planOf());
    expect((doc.getElementById("ov-dag") as any).hidden).toBe(false);
    expect((doc.getElementById("ov-steps") as any).hidden).toBe(true);
    expect([...doc.querySelectorAll("#ov-dag-flow .node")].map((node: any) => node.className)).toEqual(["node done", "node current", "node pending", "node pending"]);
    expect([...doc.querySelectorAll("#ov-dag-flow .node")].map((node: any) => node.textContent)).toEqual(["✓ 走到厨房", "翻橱柜", "拿走罐头", "回屋锁门"]);
    expect(doc.querySelectorAll("#ov-dag-flow .arr")).toHaveLength(3);
    expect(doc.querySelector("#ov-dag-flow .node.current .dot")).not.toBeNull();
    expect(doc.getElementById("ov-goal")!.textContent).toBe("行动路线：把厨房翻一遍");
    expect(doc.getElementById("ov-decision")!.textContent).toBe("思路窗外有动静，先拿罐头再回屋锁门");
  });

  test("the little line under the active step: 2 px by 9 px, its x read from the laid-out box, not a fixed offset", async () => {
    const { doc } = await withPlan(planOf());
    const current = doc.querySelector("#ov-dag-flow .node.current") as any;
    const dag = doc.getElementById("ov-dag") as any;
    expect(overlay.anchorCenter({ offsetLeft: 120, offsetWidth: 60 })).toBe(150);
    expect(dag.style.getPropertyValue("--anchor-x")).toBe(`${overlay.anchorCenter(current)}px`);
    const css = read("overlay.css");
    expect(css).toMatch(/\.dag-link\s*{[^}]*width:\s*2px[^}]*height:\s*0\.6rem/);
    expect(css).toMatch(/\.dag-link\s*{[^}]*left:\s*var\(--link-x/);
    // a real box: move the step, re-read the layout, and the line moves with it
    Object.defineProperty(current, "offsetLeft", { value: 260, configurable: true });
    Object.defineProperty(current, "offsetWidth", { value: 72, configurable: true });
    overlay.alignAnchor(doc as unknown as Document);
    expect(dag.style.getPropertyValue("--anchor-x")).toBe("296px");
  });

  test("the sudden turns: three answers at most, the jump-ahead one green, the wake-the-thinking one orange, under a dashed rule", async () => {
    const { doc } = await withPlan(planOf({ activeBranches: branchesOf as any }));
    expect((doc.getElementById("ov-dag-branches") as any).hidden).toBe(false);
    expect(doc.getElementById("ov-dag-tag")!.textContent).toBe("突发预案");
    expect(doc.querySelectorAll("#ov-branches .branch")).toHaveLength(3); // the fourth would overflow the card
    expect([...doc.querySelectorAll("#ov-branches .branch")].map((node: any) => node.className)).toEqual(["branch", "branch ask", "branch ask"]);
    expect([...doc.querySelectorAll("#ov-branches .branch")].map((node: any) => node.textContent)).toEqual(["一只僵尸贴脸→迎战", "两只以上僵尸贴脸→先背向拉开再决定", "身上在流血→先迎战推击再决定"]);
    const css = read("overlay.css");
    expect(css).toMatch(/\.dag-branches\s*{[^}]*border-top:\s*1px dashed rgba\(62, 224, 156, 0\.3\)/);
    expect(css).toMatch(/\.branch\.ask\s*{[^}]*background:\s*rgba\(255, 179, 71, 0\.14\)/);
  });

  test("something fired: the active step, its answer and the tag turn orange; the answer that fired is solid, steps jumped over go dashed and half-faded", async () => {
    const { doc } = await withPlan(planOf({
      thinking: true,
      whileThinkingLabel: "背向拉开",
      triggerNote: "第 2 步「翻橱柜」遇到“两只以上僵尸贴脸”",
      nodes: [
        { id: "n1", label: "走到厨房", state: "done" },
        { id: "n2", label: "翻橱柜", state: "current" },
        { id: "n3", label: "拿走罐头", state: "skipped" },
        { id: "n4", label: "回屋锁门", state: "skipped" },
      ],
      activeBranches: branchesOf.map((branch) => ({ ...branch, hit: branch.conditionLabel === "两只以上僵尸贴脸" })) as any,
    }));
    expect(doc.getElementById("ov-dag")!.classList.contains("thinking")).toBe(true);
    expect(doc.querySelector("#ov-dag-flow .node.current")!.className).toBe("node current thinking");
    expect([...doc.querySelectorAll("#ov-dag-flow .node.skipped")].map((node: any) => node.className)).toEqual(["node skipped", "node skipped"]);
    expect(doc.getElementById("ov-dag-tag")!.textContent).toBe("触发预案");
    expect(doc.querySelector("#ov-branches .branch.hit")!.textContent).toBe("两只以上僵尸贴脸→先背向拉开再决定 · 重新规划中");
    expect(doc.getElementById("ov-dag-branches")!.classList.contains("triggered")).toBe(true);
    expect(doc.getElementById("ov-decision")!.textContent).toBe("应变第 2 步「翻橱柜」遇到“两只以上僵尸贴脸”");
    const css = read("overlay.css");
    expect(css).toMatch(/\.branch\.hit\s*{[^}]*background:\s*var\(--warn\)/);
    expect(css).toMatch(/\.dag-branches\.triggered \.branch:not\(\.hit\)\s*{\s*opacity:\s*0\.36/);
    expect(css).toMatch(/\.dag\.thinking \.dag-branches\s*{[^}]*border-top-color:\s*rgba\(255, 179, 71, 0\.45\)/);
    expect(doc.body.textContent).not.toMatch(/DAG|L[012]|ask_l2|contingency|\bnode\b/i);
  });

  test("no plan yet: the route box is put away and the old arrow strip is back, under the goal line as before", async () => {
    const { doc } = await withPlan(null);
    expect((doc.getElementById("ov-dag") as any).hidden).toBe(true);
    expect((doc.getElementById("ov-steps") as any).hidden).toBe(false);
    expect(doc.querySelectorAll("#ov-dag-flow .node")).toHaveLength(0);
    expect(doc.getElementById("ov-goal")!.textContent).toBe("目标：搜刮周边民宅");
    expect(doc.getElementById("ov-decision")!.textContent).toMatch(/^决策理由/);
  });

  test("the newest decision wins over the question, with engine words scrubbed; a decision that only repeats the goal is not shown", async () => {
    const newest = await drawn((rig) => {
      rig.engine.feed.push("assistant", "L1：先把搜刮半径收窄到40格", { tag: "decision" });
    });
    expect(newest.text("ov-decision")).toBe("决策理由先把搜刮半径收窄到40 米");
    const repeat = await drawn((rig) => {
      rig.engine.feed.push("assistant", "搜刮周边民宅", { tag: "decision" });
    });
    expect(repeat.text("ov-decision")).toBe("决策理由当前课题：遇到一两只落单僵尸时迎战一次，记录挥击次数和掉血");
  });

  test("taking over: `第 N 代 · 本人接管中`, the card is put away and one thin line of vitals remains", async () => {
    const ai = await drawn();
    const human = await drawn(async (rig) => {
      await rig.call("POST", "/control/pause");
    });
    expect(human.doc.body.dataset.mode).toBe("human");
    expect(human.doc.body.dataset.who).toBe("human");
    expect(human.text("ov-status")).toBe("第 4 代 · 本人接管中");
    for (const id of ["ov-name", "ov-clock", "ov-region"]) expect(human.text(id)).toBe(ai.text(id));
    expect(human.text("hm-vitals")).toMatch(/^饥饿\d+%口渴\d+%耐力\d+%负重[\d.]+ \/ 上限 [\d.]+$/);
    expect(human.doc.querySelectorAll("#hm-vitals .vital")).toHaveLength(4);
    for (const gone of ["hm-brief", "hm-chat", "hm-chat-tag", "hm-health", "hm-weight"]) expect(human.doc.getElementById(gone)).toBeNull();
    const css = read("overlay.css");
    expect(css).toMatch(/body\[data-mode="ai"\]\s+\.panel\.ai\s*{[^}]*display:\s*block/);
    expect(css).toMatch(/body\[data-mode="human"\]\s+\.panel\.human\s*{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.panel\s*{[^}]*display:\s*none/); // anything not selected by the mode stays away
  });

  test("without a generation record the capsule is just the state", async () => {
    const rig = liveRig();
    await rig.engine.tick();
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("overlay.html"));
    overlay.renderOverlay(win.document as unknown as Document, (await rig.call("GET", "/control/status")).json.broadcast);
    expect(win.document.getElementById("ov-status")!.textContent).toBe("AI 操作中");
  });

  test("when the standby screen is up, nothing of the game stays on the overlay", async () => {
    const { doc } = await drawn(async (rig) => {
      await rig.call("POST", "/control/safe_logout", { reason: "owner" });
    });
    expect(doc.body.dataset.mode).toBe("hidden");
    expect(read("overlay.css")).toMatch(/body\[data-mode="hidden"\]\s+\.topbar\s*{\s*display:\s*none/);
  });

  test("helpers: game clock words, durations, truncation, M figures, yuan, countdown", () => {
    expect(live.gameClockText(3, "09:05")).toBe("游戏第 3 天 09:05");
    expect(live.gameClockText(null, null)).toBe("游戏时间未知");
    expect(live.formatDuration(30_000)).toBe("不足 1 分钟");
    expect(live.formatDuration(25 * 60_000)).toBe("25 分钟");
    expect(live.formatDuration((2 * 60 + 15) * 60_000)).toBe("2 小时 15 分");
    expect(live.truncate("一二三四五六七八九十", 6)).toBe("一二三四五…");
    expect(live.truncate("短", 6)).toBe("短");
    expect([live.millionsText(0.48), live.millionsText(12.6), live.millionsText(0), live.millionsText(Number.NaN)]).toEqual(["0.48M", "12.60M", "0.00M", "0.00M"]);
    expect([live.moneyText("¥", 1.42), live.moneyText("¥", 0), live.moneyText("¥", 10)]).toEqual(["¥1.42", "¥0.00", "¥10.00"]);
    expect([live.countdownText(272), live.countdownText(59), live.countdownText(0), live.countdownText(-5), live.countdownText(3600)]).toEqual(["04:32", "00:59", "00:00", "00:00", "60:00"]);
  });
});

describe("standby rendering", () => {
  const T = Date.UTC(2026, 10, 28, 6, 0, 0);
  const paint = (broadcast: any, now = new Date(T), receivedAt = new Date(T)) => {
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("standby.html"));
    const facts = standby.renderStandby(win.document as unknown as Document, broadcast, now, receivedAt);
    const text = (id: string) => win.document.getElementById(id)!.textContent;
    return { win, doc: win.document as unknown as Document, facts, text };
  };

  test("a generation died: title, header line, the orange countdown, the four cards of the prototype", async () => {
    const cycle = await deadCycle({ t: T });
    const broadcast = await awayBroadcast(cycle);
    expect(broadcast.standby.kind).toBe("dead");
    const { doc, text } = paint(broadcast);
    expect(doc.getElementById("standby-root")!.dataset.state).toBe("dead");
    expect(doc.querySelectorAll("h1")).toHaveLength(1);
    expect(text("sb-title")).toBe("第 3 代已阵亡");
    expect(text("sb-name")).toBe("陈默");
    expect(text("sb-real")).toBe(`${live.clockOfIso(broadcast.death!.at!)} 阵亡`);
    expect(text("sb-game")).toBe("游戏第 6 天 21:03");
    expect(doc.getElementById("sb-count")!.hasAttribute("hidden")).toBe(false);
    expect([text("sb-count-t"), text("sb-count-l")]).toEqual(["04:32", "后自动开启第 4 代"]);
    // 1. alive
    expect([text("st-alive"), text("st-alive-sub")]).toEqual(["3 小时 12 分", "游戏内 5 天 19 小时"]);
    // 2. kills: the two lines add up to the number
    expect(text("st-kills")).toBe("17只");
    expect([...doc.querySelectorAll("#st-kills-sub span")].map((node: any) => node.textContent)).toEqual(["击杀落单僵尸 14 只", "被围住时击杀 3 只"]);
    // 3. loot
    expect([text("st-houses"), text("st-stored")]).toEqual(["搜空 6栋", "入库 138件"]);
    expect(text("st-stored-sub")).toBe("食物 52、其他 46、工具 31、药品 9");
    // 4. 24 h spend, two clear lines
    expect(text("st-cny")).toBe("¥2.38");
    expect([...doc.querySelectorAll("#st-cost-sub span")].filter((node: any) => node.parentElement?.id === "st-cost-sub").map((node: any) => node.textContent)).toEqual(["输入 0.48M　输出 0.09M", "缓存读 12.64M　缓存写 0.00M"]);
    expect(doc.querySelector("#st-cost-sub b")!.textContent).toBe("缓存读 12.64M");
    expect(doc.body.textContent).not.toMatch(/undefined|NaN|null|\bL[012]\b/);
  });

  test("the left column: four evolution blocks, the death in orange and the next question in green", async () => {
    const cycle = await deadCycle({ t: T });
    const { doc, text } = paint(await awayBroadcast(cycle));
    expect(text("evo-title")).toBe("跨代进化 · 第 3 代→第 4 代");
    const block = (id: string) => [doc.querySelector(`#${id} .bt`)!.textContent, doc.querySelector(`#${id} .tx`)!.textContent];
    expect(block("evo-champion")).toEqual(["历代纪录（跑通打法）", "第 2 代存活 6 小时 4 分，入库 138 件 — 靠潜行拿书包与撬棍，避开主街清 5 栋民宅"]);
    expect(block("evo-cause")).toEqual(["本代死因与瓶颈", "厨房耐力 31% 时 1v2 被咬未及时包扎；反复卡住：缺趁手武器"]);
    expect(block("evo-adjust")).toEqual(["条件调整", "耐力低于 40% 且徒手 → 先退回安全屋恢复或换武器，不硬拼"]);
    expect(block("evo-next")).toEqual(["第 4 代新课题（未试打法）", EXPERIMENT_POOL[1]!.text]);
    expect(doc.getElementById("evo-cause")!.classList.contains("warn")).toBe(true);
    expect(doc.getElementById("evo-next")!.classList.contains("new")).toBe(true);
    const css = read("standby.css");
    expect(css).toMatch(/\.blk\.warn\s*{[^}]*border-left-color:\s*var\(--warn\)/);
    expect(css).toMatch(/\.blk\.new\s*{[^}]*background:\s*rgba\(79,\s*209,\s*165/);
  });

  test("the right column: the lines before the death, newest first by real time, the newest lit", async () => {
    const cycle = await deadCycle({ t: T });
    const broadcast = await awayBroadcast(cycle);
    const { doc, text } = paint(broadcast);
    expect(text("recent-title")).toBe("阵亡前行动摘要（最新在前）");
    const rows = [...doc.querySelectorAll("#recent-list li")];
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const times = broadcast.standby.recent.map((line: { at: string }) => Date.parse(line.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(rows[0]!.className).toBe("last");
    expect(rows.slice(1).every((row: any) => row.className === "")).toBe(true);
    expect(rows[0]!.textContent).toMatch(/^\d\d:\d\d第 3 代阵亡：厨房耐力 31% 时 1v2 被咬未及时包扎$/);
    expect(rows.every((row: any) => /^\d\d:\d\d/.test(row.textContent))).toBe(true);
  });

  test("the countdown runs down by itself every second and is re-set by every new message from the server", async () => {
    const cycle = await deadCycle({ t: T });
    const broadcast = await awayBroadcast(cycle);
    const { doc, text } = paint(broadcast);
    expect(text("sb-count-t")).toBe("04:32");
    const at = (ms: number) => standby.tickCountdown(doc, broadcast, new Date(T + ms), new Date(T));
    expect([at(1_000), text("sb-count-t")]).toEqual([271, "04:31"]);
    expect([at(60_000), text("sb-count-t")]).toEqual([212, "03:32"]);
    expect([at(271_500), text("sb-count-t")]).toEqual([1, "00:01"]);
    expect([at(272_000), text("sb-count-t"), text("sb-count-l")]).toEqual([0, "00:00", "正在开启第 4 代"]);
    expect(at(900_000)).toBe(0); // never below zero
    // the server's next message says 200 s are left, received 5 s later: the page follows the server
    const later = { ...broadcast, generation: { ...broadcast.generation!, countdownRemainingSec: 200 } };
    standby.renderStandby(doc, later as never, new Date(T + 5_000), new Date(T + 5_000));
    expect([text("sb-count-t"), text("sb-count-l")]).toEqual(["03:20", "后自动开启第 4 代"]);
    expect(standby.tickCountdown(doc, later as never, new Date(T + 25_000), new Date(T + 5_000))).toBe(180);
  });

  test("the countdown follows the real cycle: the server's own remaining seconds go down with its clock", async () => {
    const clock = { t: T };
    const cycle = await deadCycle(clock);
    expect(cycle.status()).toMatchObject({ dead: true, countdownRemainingSec: 272 });
    clock.t += 30_000;
    expect(cycle.status().countdownRemainingSec).toBe(242);
    expect((await awayBroadcast(cycle)).generation).toMatchObject({ generation: 3, dead: true, countdownRemainingSec: 242 });
  });

  test("an ordinary logout: no orange capsule, the same four cards and a summary titled for the logout", async () => {
    const cycle = livingCycle(4);
    const logout = { reason: "control: owner", label: "你在控制台让角色安全退服", at: "2026-11-28T14:08:00.000Z" };
    const broadcast = await awayBroadcast(cycle, { logout });
    expect(broadcast.standby.kind).toBe("logout");
    expect(broadcast.death).toBeNull();
    const { doc, text } = paint(broadcast);
    expect(doc.getElementById("standby-root")!.dataset.state).toBe("away");
    expect(text("sb-title")).toBe("已安全退服，暂停挂机");
    expect(doc.getElementById("sb-count")!.hasAttribute("hidden")).toBe(true);
    expect(text("sb-real")).toBe(`${live.clockOfIso(logout.at)} 退服`);
    expect(text("st-kills")).toBe("17只");
    expect(text("st-cny")).toBe("¥2.38");
    expect(text("recent-title")).toBe("退服前行动摘要（最新在前）");
    expect(doc.querySelector("#recent-list li")!.textContent).toMatch(/^\d\d:\d\d你在控制台让角色安全退服$/);
    expect(text("evo-title")).toBe("跨代进化 · 第 4 代");
    expect(doc.querySelector("#evo-next .bt")!.textContent).toBe("第 4 代课题（进行中）");
    expect(doc.querySelector("#evo-next .tx")!.textContent).toBe(EXPERIMENT_POOL[0]!.text);
    expect(doc.querySelector("#evo-cause .bt")!.textContent).toBe("上代死因与瓶颈");
    expect(standby.tickCountdown(doc, broadcast as never, new Date(T), new Date(T))).toBeNull();
  });

  test("resting (the game simply is not there) without any record: a calm first-life empty state, never `undefined`", async () => {
    const broadcast = await awayBroadcast(null, { startedAt: null, endedAt: null, aliveMs: 0, kills: { total: 0, solo: 0, crowded: 0 }, stored: { total: 0, highlight: 0, highlights: [], byClass: [] }, clearedHouses: 0, gameMinutesElapsed: 0, gameDaysElapsed: 0 }, false);
    expect(broadcast.standby.kind).toBe("resting");
    const { doc, text } = paint(broadcast);
    expect(text("sb-title")).toBe("休息中，等待上线");
    expect(doc.getElementById("sb-count")!.hasAttribute("hidden")).toBe(true);
    expect(text("sb-real")).toMatch(/^现实 \d\d:\d\d$/);
    expect([text("st-alive"), text("st-alive-sub")]).toEqual(["还没有开始", "角色还没有进入游戏"]);
    expect(text("st-cny")).toBe("暂无统计");
    expect(text("st-stored-sub")).toBe("本代还没有入库");
    expect(text("evo-title")).toBe("跨代进化");
    for (const [id, words] of [["evo-champion", "首代尚未产生纪录"], ["evo-cause", "首代尚无死因与瓶颈记录"], ["evo-adjust", "首代尚未形成条件调整"], ["evo-next", "本代暂未设定课题"]] as const) {
      expect([id, doc.querySelector(`#${id} .tx`)!.textContent]).toEqual([id, words]);
      expect(doc.getElementById(id)!.classList.contains("empty")).toBe(true);
    }
    expect(text("recent-list")).not.toContain("undefined");
    expect(doc.body.textContent).not.toMatch(/undefined|NaN|null|champions|pitfall|bottleneck/i);
  });

  test("a first life that has not ended yet and a first death with nothing learned: gaps are plain words", async () => {
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const cycle = new GenerationCycle({ ledger, respawn: respawnPort(), now: () => T, respawnDelayMs: 300_000 });
    await cycle.onDeath({ generation: 1, saveName: null, aliveMs: 0, gameDays: 1, zombieKills: 0, clearedHouses: 0, storedItems: 0, cause: "倒下时 4 格内没有僵尸，生命 3%", telemetry: [], actions: [] }, null);
    const { doc, text } = paint(await awayBroadcast(cycle));
    expect(text("sb-title")).toBe("第 1 代已阵亡");
    expect([text("sb-count-t"), text("sb-count-l")]).toEqual(["05:00", "后自动开启第 2 代"]);
    expect(doc.querySelector("#evo-champion .tx")!.textContent).toBe("暂无跑通的打法记录"); // the dead life died at once and no run is worth a record
    expect(doc.querySelector("#evo-cause .tx")!.textContent).toBe("倒下时 4 格内没有僵尸，生命 3%".replace("4 格", "4 米"));
    expect(doc.querySelector("#evo-adjust .tx")!.textContent).toBe("暂无需要调整的条件");
  });

  test("facts: the kill card adds up, the game span reads in days and hours, more than four loot classes end with 另有", () => {
    expect([standby.gameSpanText(5 * 1440 + 19 * 60), standby.gameSpanText(3 * 1440), standby.gameSpanText(7 * 60 + 30), standby.gameSpanText(20)]).toEqual(["游戏内 5 天 19 小时", "游戏内 3 天", "游戏内 7 小时", "游戏内不到 1 小时"]);
    const stored = (byClass: Array<{ label: string; count: number }>) => standby.storedClassesText({ total: byClass.reduce((sum, entry) => sum + entry.count, 0), byClass });
    expect(stored([{ label: "书籍", count: 13 }, { label: "杂物", count: 9 }, { label: "饮品", count: 2 }, { label: "食物", count: 2 }])).toBe("书籍 13、其他 9、饮品 2、食物 2");
    expect(stored([{ label: "书籍", count: 13 }, { label: "杂物", count: 9 }, { label: "饮品", count: 2 }, { label: "食物", count: 2 }, { label: "衣物", count: 1 }])).toBe("书籍 13、其他 9、饮品 2、另有 3");
    expect(stored([])).toBe("");
  });
});

describe("what the stream pages are given: the v2 fields", () => {
  test("a dead generation shows up as standby kind `dead`, with the four columns, the death and the countdown", async () => {
    const cycle = await deadCycle({ t: Date.now() });
    const broadcast = await awayBroadcast(cycle);
    expect(broadcast.standby).toMatchObject({ kind: "dead", title: "第 3 代已阵亡" });
    expect(broadcast.generation).toMatchObject({ generation: 3, dead: true, countdownRemainingSec: 272 });
    expect(broadcast.generation!.countdownEndsAt).toBeGreaterThan(Date.now());
    expect(broadcast.evolution).toMatchObject({ generation: 3, nextGeneration: 4, dead: true, champion: expect.stringContaining("第 2 代存活 6 小时 4 分"), cause: expect.stringContaining("1v2"), adjustment: expect.stringContaining("→"), nextExperiment: EXPERIMENT_POOL[1]!.text });
    expect(broadcast.death).toMatchObject({ at: "2026-11-28T14:08:00.000Z", cause: "厨房耐力 31% 时 1v2 被咬未及时包扎" });
    expect(broadcast.cost24h).toMatchObject({ local: 2.38 });
  });

  test("a living generation carries its question as `currentExperiment`; no ledger means every column is simply null", async () => {
    const cycle = livingCycle(2);
    expect((await awayBroadcast(cycle)).evolution).toMatchObject({ generation: 2, nextGeneration: 3, dead: false, champion: null, cause: null, adjustment: null, currentExperiment: EXPERIMENT_POOL[0]!.text, nextExperiment: null });
    expect((await awayBroadcast(null)).evolution).toEqual({ generation: null, nextGeneration: null, dead: false, champion: null, cause: null, adjustment: null, currentExperiment: null, nextExperiment: null, reflex: null });
  });

  test("engine words never reach a viewer, in any column", () => {
    expect(scrubTerms("L1: 先退回 L2 判断的位置")).toBe("先退回 判断的位置");
    expect(scrubTerms("没有引擎词")).toBe("没有引擎词");
  });

  test("the threat phrase: safe far away, alert close or indoors, calm when nothing is near", () => {
    expect(zombieBrief({ nearestMeters: 24, indoors: 0 })).toEqual({ level: "safe", brief: "最近僵尸 24 米（安全）" });
    expect(zombieBrief({ nearestMeters: ZOMBIE_ALERT_METERS, indoors: 0 })).toEqual({ level: "alert", brief: `最近僵尸 ${ZOMBIE_ALERT_METERS} 米（警戒）` });
    expect(zombieBrief({ nearestMeters: 40, indoors: 1 }).level).toBe("alert");
    expect(zombieBrief({ nearestMeters: null, indoors: 0 })).toEqual({ level: "safe", brief: "近距无僵尸（安全）" });
  });

  test("load carries kilograms for the `7.4 / 上限 12` reading", () => {
    const weight = buildVitals({ health: 1, hunger: 0.2, thirst: 0.2, endurance: 1, inventoryWeight: 7.43, maxWeight: 12 } as never).find((vital) => vital.key === "weight")!;
    expect([weight.value, weight.max]).toEqual([7.4, 12]);
    expect(buildVitals(null).find((vital) => vital.key === "weight")).toMatchObject({ value: null, max: null });
  });

  test("shift: game time of a new life counts from its own first state, not from the previous life's last one", () => {
    const clock = { t: 1_000_000 };
    const tracker = new ShiftTracker(null, () => clock.t);
    const state = (day: number, time: string) => ({ name: "艾琳", gameDay: day, gameTime: `1993-07-09 ${time}` }) as never;
    tracker.onOnline(true, { loggedOut: false });
    tracker.observeState(state(1, "09:00"));
    tracker.observeState(state(6, "21:03"));
    expect(tracker.summary()).toMatchObject({ gameDaysElapsed: 5, gameMinutesElapsed: 5 * 1440 + 12 * 60 + 3 });
    tracker.recordLogout("generation 1 is dead");
    tracker.onOnline(false, { loggedOut: true });
    clock.t += 60_000;
    tracker.onOnline(true, { loggedOut: false });
    expect(tracker.summary()).toMatchObject({ gameDaysElapsed: 0, gameMinutesElapsed: 0 }); // nothing from the old life
    tracker.observeState(state(1, "09:00"));
    tracker.observeState(state(1, "10:30"));
    expect(tracker.summary()).toMatchObject({ gameDaysElapsed: 0, gameMinutesElapsed: 90 });
  });
});

describe("POST /control/obs/scene", () => {
  test("without OBS configured it explains itself; a bad body is a 400", async () => {
    const rig = liveRig();
    expect((await rig.call("POST", "/control/obs/scene", {})).status).toBe(400);
    const none = await rig.call("POST", "/control/obs/scene", { scene: "standby" });
    expect(none.status).toBe(409);
    expect(none.json.error).toBe("obs_disabled");
  });

  test("with a controller: unknown scene 400, not connected 409, and the status shows the answer", async () => {
    const obs = new ObsController({ config: { url: "ws://127.0.0.1:1", password: null, sceneAi: "PZ-AI-Live", sceneHuman: "PZ-Human-Live", sceneStandby: "PZ-Standby" } });
    const rig = liveRig({ obs });
    expect((await rig.call("POST", "/control/obs/scene", { scene: "nonsense" })).status).toBe(400);
    const offline = await rig.call("POST", "/control/obs/scene", { scene: "standby" });
    expect(offline.status).toBe(409);
    expect(offline.json.error).toBe("obs_not_connected");
    expect((await rig.call("GET", "/control/status")).json.obs).toEqual({ enabled: true, connected: false, currentScene: null, targetScene: "PZ-Standby" });
  });
});

// ---- what the first real screenshots caught: an autopsy JSON on the report screen, a clipped fourth block, a new life
// that kept the last life's decision and an overlay capsule on top of the game's own speed strip ------------------------

describe("fixes from the real screenshots", () => {
  test("the autopsy answer is a parser's input, never a decision line: raw JSON is recognised and stopped", async () => {
    expect(isBareJsonText('{"cause":"厨房 1v2 被咬"}')).toBe(true);
    expect(isBareJsonText('  [{"cause":"x"}]  ')).toBe(true);
    expect(isBareJsonText("被两只僵尸围在厨房")).toBe(false);
    expect(isBareJsonText('{"cause":"少了收尾括号"')).toBe(false); // broken JSON is just text, not a bare object
    expect(isBareJsonText("")).toBe(false);

    const rig = liveRig();
    let reply = "";
    const listeners = new Set<(note: { type: "assistant"; text: string; stopReason?: string }) => void>();
    const session: BrainSession = {
      systemPrompt: "x",
      prompt: async () => {
        for (const listener of listeners) listener({ type: "assistant", text: reply, stopReason: "endTurn" });
      },
      compact: async () => ({}),
      contextUsage: () => ({ tokens: 10, contextWindow: 1_000_000 }),
      subscribe: (listener) => {
        listeners.add(listener as never);
        return () => listeners.delete(listener as never);
      },
      dispose: () => undefined,
    };
    const brain = new L2Brain({ session, engine: rig.engine, events: rig.events, policy: rig.policy, feed: rig.engine.feed });
    brain.start();
    const decisions = () => rig.engine.feed.recent().filter((item) => item.tag === "decision");

    reply = '{"cause":"厨房 1v2 被咬未包扎；","detail":"","condition":null,"instead":null,"bottleneck":null,"experimentResult":"本代未能验证：太快死了","playbook":""}';
    await brain.autopsy("facts");
    expect(decisions()).toHaveLength(0); // the answer went into the report parser only

    // the dead life's brain is retired after its autopsy (the next generation starts a new one): a fresh brain closes a run normally
    await brain.stop();
    const next = new L2Brain({ session, engine: rig.engine, events: rig.events, policy: rig.policy, feed: rig.engine.feed });
    next.start();
    reply = "翻完厨房的柜子，回客厅把水补上";
    rig.events.push({ kind: "CHAT", text: "阿狸: 还在吗", stateSeq: 1, at: Date.now() });
    next.kick();
    await until(() => decisions().length === 1, 3_000, "closing sentence in the feed");
    expect(decisions()[0]!.text).toBe(reply); // an ordinary closing sentence still is one
    await next.stop();
  });

  test("a new life does not inherit the last one's decision: beginSession cuts the session at the newest feed line", async () => {
    const rig = liveRig();
    rig.engine.feed.push("assistant", "上一代最后的决定：先撤回客厅", { tag: "decision" });
    const before = (await rig.call("GET", "/control/status")).json.broadcast;
    expect(before.decision?.text).toContain("撤回客厅");

    rig.engine.feed.push("assistant", "第 5 代开局：先找水和趁手武器", { tag: "system" });
    rig.engine.beginSession();
    const after = (await rig.call("GET", "/control/status")).json.broadcast;
    expect(after.decision).toBeNull(); // nothing of the dead life is shown as this life's reason
    expect(rig.engine.status().sessionStartFeedId).toBe(rig.engine.feed.lastId);

    // with no decision yet the card shows this life's question, on one truncated line
    const css = read("overlay.css");
    expect(css).toMatch(/\.decision\.subject\s*{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/);
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("overlay.html"));
    const broadcast = { ...after, mode: "ai", evolution: { ...after.evolution, currentExperiment: "先去加油站找汽油，给发电机供电做准备" } };
    overlay.renderOverlay(win.document as unknown as Document, broadcast);
    const box = win.document.getElementById("ov-decision")!;
    expect(box.classList.contains("subject")).toBe(true);
    expect(box.textContent).toBe("决策理由当前课题：先去加油站找汽油，给发电机供电做准备");
    expect(overlay.reasonText(broadcast)).toEqual({ text: "当前课题：先去加油站找汽油，给发电机供电做准备", subject: true });
  });

  test("the four evolution blocks always fit: each takes the height of its own text (at most three lines), none is cut across its second line (plan B)", async () => {
    const css = read("standby.css");
    expect(css).toMatch(/\.col\s*{[^}]*display:\s*flex[^}]*flex-direction:\s*column/);
    const blk = /\.blk\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(blk).toContain("flex: 0 1 auto");
    expect(blk).toContain("justify-content: flex-start");
    expect(blk).toContain("min-height: 0");
    expect(blk).toContain("padding: 0.44rem 0.75rem");
    expect(blk).toContain("font-size: 1.02rem");
    expect(blk).toContain("line-height: 1.35");
    expect(blk).not.toContain("flex: 1 1 0");
    const title = /\.blk \.bt\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(title).toContain("font-size: 0.85rem");
    expect(title).toContain("line-height: 1.22");
    expect(title).toContain("margin-bottom: 0.16rem");
    const clamp = /\.blk \.tx\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(clamp).toContain("-webkit-line-clamp: 3");
    expect(clamp).toContain("max-height: 4.08em");
    expect(clamp).not.toContain("line-clamp: 2");
    // the frame around them (plan B at 1920x1080)
    expect(/\.wrap\s*{([^}]*)}/.exec(css)?.[1]).toMatch(/gap: 0\.55rem;[\s\S]*padding: 0\.95rem 2rem 1\.25rem/);
    expect(/\.stat\s*{([^}]*)}/.exec(css)?.[1]).toContain("padding: 0.55rem 0.95rem 0.6rem");
    const s = /\.s\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(s).toContain("min-height: 2.5em");
    expect(s).toContain("font-size: 1.02rem");
    expect(s).toContain("line-height: 1.32");
    const col = /\.col\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(col).toContain("gap: 0.48rem");
    expect(col).toContain("padding: 0.72rem 1.08rem");
    expect(/\.col h2\s*{([^}]*)}/.exec(css)?.[1]).toContain("font-size: 1.48rem");

    const long = "靠潜行拿书包与撬棍，避开主街清 5 栋民宅，第二天在仓库翻到斧头之后才开始正面清理街上的落单僵尸，并把尸体拖进屋里避免引来更多";
    const clock = { t: 1_000_000 };
    const cycle = await deadCycle(clock);
    const broadcast = await awayBroadcast(cycle);
    const win = new Window();
    win.document.body.innerHTML = bodyOf(read("standby.html"));
    const evolution = { ...broadcast.evolution, champion: long, cause: long, adjustment: long, nextExperiment: long };
    standby.renderStandby(win.document as unknown as Document, { ...broadcast, evolution }, new Date());
    for (const id of ["evo-champion", "evo-cause", "evo-adjust", "evo-next"]) {
      const box = win.document.getElementById(id);
      expect(box).not.toBeNull();
      expect(box!.querySelector(".tx")!.textContent).toBe(long); // the whole copy is in the page; only CSS cuts it at three lines
      expect(box!.classList.contains("empty")).toBe(false);
    }
  });

  test("the overlay capsule sits clear of the game's own speed strip (200 px in, x 1430..1720)", () => {
    const css = read("overlay.css");
    expect(css).toMatch(/\.topbar\s*{[^}]*right:\s*10\.4167%/);
    expect(0.104167 * 1920).toBeCloseTo(200, 0);
  });
});

