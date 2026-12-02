/**
 * 2026-12-02, bridge 0.7.5 / runtime 0.8.6: the town around the safehouse, the main objective of this life, the helicopter
 * alarm, and the two new pieces of the live overlay — the bottom-left action lines (approved proto-A-v2) and the objective
 * line merged into the top-right card (approved proto-C-v2).
 *
 * Everything here runs on fixtures: the map file of the live game is never read, `parseObjectsLua` takes text and the
 * landmark checks use a small town of their own.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import * as overlay from "../public/overlay.js";
import { ActionToastLog, doorToast, equipToast, gainToasts, killToast, medicalToast, storeToast, TOAST_KEEP_MS, TOAST_MAX } from "../src/action-toasts";
import { buildBroadcast } from "../src/broadcast";
import type { PlayerState } from "../src/bridge-types";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { EventQueue } from "../src/events";
import { ExploredBuildings } from "../src/explored";
import { EvolutionLedger } from "../src/generations";
import { compassFrom, extractLandmarks, nearbyLandmarks, parseObjectsLua, directionText } from "../src/landmarks";
import { L1Engine } from "../src/l1-engine";
import { helicopterEdge, snapshotOf, emptySnapshot } from "../src/live-monitor";
import { macroArrived, macroGoalView, recommendMacroGoal, type MacroGoal, type MacroGoalPort } from "../src/macro-goal";
import { compilePlan, parseMacroGoalSubmission } from "../src/plan-dag";
import { PolicyStore } from "../src/policy";
import { RUNTIME_ROOT } from "../src/config";
import { ShiftTracker } from "../src/shift";
import { readSituation } from "../src/situation";
import { FakeBridge, HOME, door } from "./fake-bridge";
import { sleep, until } from "./harness";

const publicFile = (name: string) => readFileSync(join(RUNTIME_ROOT, "public", name), "utf8");
const bodyOf = (html: string) => /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");

/** A small town around (2152, 6089), written the way the game writes `objects.lua` (name, type, x, y, z, width, height). */
const TOWN = `objects = {
  { name = "", type = "Vegitation", x = 2100, y = 6000, z = 0, width = 40, height = 40 },
  { name = "fire", type = "ParkingStall", x = 2066, y = 6243, z = 0, width = 18, height = 5, properties = { Direction = "W" } },
  { name = "fire", type = "ParkingStall", x = 2060, y = 6254, z = 0, width = 24, height = 5 },
  { name = "FireDept", type = "ZombiesType", x = 2050, y = 6258, z = 0, width = 39, height = 42 },
  { name = "FireDept", type = "ZombiesType", x = 2056, y = 6258, z = 1, width = 25, height = 42 },
  { name = "police", type = "ParkingStall", x = 2033, y = 5960, z = 0, width = 5, height = 24 },
  { name = "Police", type = "ZombiesType", x = 2026, y = 5953, z = 0, width = 18, height = 39 },
  { name = "Doctor", type = "ZombiesType", x = 2075, y = 5901, z = 0, width = 16, height = 15 },
  { name = "School", type = "ZombiesType", x = 1993, y = 6171, z = 0, width = 91, height = 86 },
  { name = "VariousFoodMarket", type = "ZombiesType", x = 2066, y = 5955, z = 0, width = 15, height = 9 },
  { name = "junkyard", type = "ParkingStall", x = 2232, y = 6149, z = 0, width = 15, height = 10 },
  { name = "junkyard", type = "ParkingStall", x = 2279, y = 6130, z = 0, width = 10, height = 30 },
  { name = "postal", type = "ParkingStall", x = 2033, y = 5916, z = 0, width = 10, height = 14 },
}`;

const landmarks = () => extractLandmarks(parseObjectsLua(TOWN));

const hero = (extra: Partial<PlayerState> = {}): PlayerState => ({
  ok: true,
  name: "测试",
  username: "tester",
  onlineId: 0,
  x: 2152.5,
  y: 6089.5,
  z: 0,
  isOutside: true,
  roomName: null,
  buildingId: null,
  sitting: false,
  running: false,
  backBag: { name: "窗帘布挎包", fullType: "Base.Bag_Curtain", capacity: 20, weightReduction: 0.8 },
  health: 1,
  bodyHealth: 100,
  hunger: 0.1,
  thirst: 0.1,
  fatigue: 0.1,
  endurance: 1,
  stress: 0,
  pain: 0,
  inventoryWeight: 3,
  maxWeight: 20,
  shoesCondition: 60,
  equippedWeapon: { id: 1, name: "断线钳", fullType: "Base.Crowbar", maxDamage: 1.5, maxRange: 1.3, condition: 10, conditionMax: 10, twoHanded: false, ranged: false },
  injuries: [],
  gameTime: "1993-07-09 12:00",
  timeOfDay: 12,
  day: 9,
  daysSurvived: 3,
  zombieCount: 0,
  nearestZombies: [],
  nearbyPlayers: [],
  currentActions: [],
  activeMove: { status: "idle" },
  ...extra,
});

describe("landmarks: the town, read from the map's own zone list", () => {
  test("parseObjectsLua reads every block and is empty (never a throw) for a missing or odd file", () => {
    const zones = parseObjectsLua(TOWN);
    expect(zones.length).toBe(13);
    expect(zones[1]).toMatchObject({ name: "fire", type: "ParkingStall", x: 2066, y: 6243, width: 18, height: 5 });
    expect(parseObjectsLua("")).toEqual([]);
    expect(parseObjectsLua("objects = {}")).toEqual([]);
    expect(parseObjectsLua("not lua at all")).toEqual([]);
  });

  test("the named zones of one place merge into one point; a leaf type such as Vegitation is not a landmark", () => {
    const found = landmarks();
    const kinds = found.map((landmark) => landmark.kind).sort();
    expect(kinds).toEqual(["books", "clinic", "fire", "junkyard", "police", "school", "supermarket"]);
    const fire = found.find((landmark) => landmark.kind === "fire")!;
    expect(fire.name).toBe("消防局");
    expect(fire.value).toContain("消防斧");
    expect(fire.zones).toBe(4);
    // the centre of the merged place sits among its own zones, not at the first one
    expect(fire.x).toBeGreaterThan(2060);
    expect(fire.x).toBeLessThan(2090);
    expect(fire.y).toBeGreaterThan(6243);
    expect(fire.y).toBeLessThan(6300);
    expect(found.some((landmark) => landmark.name === "")).toBe(false);
  });

  test("nearbyLandmarks: nearest first, with the compass word and the distance in tiles", () => {
    const near = nearbyLandmarks(landmarks(), 2152.5, 6089.5, { limit: 6, maxDist: 400 });
    expect(near.length).toBe(6);
    const distances = near.map((entry) => entry.distance);
    expect([...distances].sort((a, b) => a - b)).toEqual(distances);
    for (const entry of near) {
      expect(["北", "东北", "东", "东南", "南", "西南", "西", "西北"]).toContain(entry.direction);
      expect(directionText(entry)).toBe(`${entry.direction} ${Math.round(entry.distance)} 格`);
    }
    // the doctor's office is up the road (north), the school and the fire station down it (south-west)
    expect(near[0]!.landmark.kind).toBe("junkyard");
    expect(near.find((entry) => entry.landmark.kind === "clinic")!.direction).toBe("北");
    expect(near.find((entry) => entry.landmark.kind === "school")!.direction).toBe("西南");
    expect(near.find((entry) => entry.landmark.kind === "supermarket")!.direction).toBe("西北");
    expect(near.find((entry) => entry.landmark.kind === "fire")!.direction).toBe("西南");
    // nothing farther than maxDist is offered
    expect(nearbyLandmarks(landmarks(), 2152.5, 6089.5, { maxDist: 150 }).every((entry) => entry.distance <= 150)).toBe(true);
  });

  test("the compass: eight 45° sectors centred on the words, in the game's own axes (y grows south)", () => {
    expect(compassFrom({ x: 0, y: 0 }, { x: 0, y: -10 })).toBe("北");
    expect(compassFrom({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("东");
    expect(compassFrom({ x: 0, y: 0 }, { x: 0, y: 10 })).toBe("南");
    expect(compassFrom({ x: 0, y: 0 }, { x: -10, y: 0 })).toBe("西");
    expect(compassFrom({ x: 0, y: 0 }, { x: 10, y: -10 })).toBe("东北");
    expect(compassFrom({ x: 0, y: 0 }, { x: -10, y: 10 })).toBe("西南");
  });
});

describe("macro goal: the ladder of one life", () => {
  const now = () => "2026-12-02T12:00:00.000Z";

  test("no basics, no expedition: the first objective is the kit itself", () => {
    const goal = recommendMacroGoal({ state: hero({ shoesCondition: null, backBag: null, equippedWeapon: null }), landmarks: landmarks(), completed: [], now })!;
    expect(goal.id).toBe("basic_gear");
    expect(goal.title).toBe("备齐武器、鞋子和背包");
    expect(goal.title.length).toBeLessThanOrEqual(18);
    expect(goal.reason).toContain("完好鞋");
    expect(goal.setBy).toBe("auto");
    expect(goal.status).toBe("active");
  });

  test("with the kit in hand the nearest place comes next, clinic first while a deep wound is open", () => {
    const deep = hero({ injuries: [{ part: "LeftLeg", deepWoundTime: 30, stitched: false, bleeding: false }] });
    const clinic = recommendMacroGoal({ state: deep, landmarks: landmarks(), completed: [], now })!;
    expect(clinic.id).toBe("clinic");
    expect(clinic.title).toBe("去诊所找缝合针和药品");
    expect(clinic.targetX).toBeGreaterThan(2060);
    expect(clinic.targetY).toBeLessThan(5920);
    // stitched: no errand to the doctor, the fire station is the first rung
    const stitched = recommendMacroGoal({ state: hero({ injuries: [{ part: "LeftLeg", deepWoundTime: 30, stitched: true }] }), landmarks: landmarks(), completed: [], now })!;
    expect(stitched.id).toBe("fire");
    expect(stitched.title).toBe("去消防局拿消防斧");
    expect(stitched.landmark).toBe("消防局");
    // a clinic farther than 300 tiles is not worth the detour for a wound
    const farClinic = recommendMacroGoal({ state: deep, landmarks: [{ id: "clinic-9", kind: "clinic", name: "诊所", value: "缝合针", x: 3152, y: 6089, zones: 1 }], completed: [], now })!;
    expect(farClinic).toBeNull();
  });

  test("a finished objective is not proposed again; the next rung of the ladder is", () => {
    const goal = recommendMacroGoal({ state: hero(), landmarks: landmarks(), completed: ["fire", "clinic"], now })!;
    expect(goal.id).toBe("school");
    expect(goal.title).toBe("去学校找大背包");
    const later = recommendMacroGoal({ state: hero(), landmarks: landmarks(), completed: ["fire", "clinic", "school", "police", "supermarket"], now })!;
    expect(later.id).toBe("junkyard");
    const done = recommendMacroGoal({ state: hero(), landmarks: landmarks(), completed: ["fire", "clinic", "school", "police", "supermarket", "junkyard"], now });
    expect(done).toBeNull();
  });

  test("a helicopter overhead outranks everything, and its line says stay shut in", () => {
    const state = hero({ helicopter: { active: true, dist: 40, targetPlayer: true } });
    const goal = recommendMacroGoal({ state, landmarks: landmarks(), completed: [], now })!;
    expect(goal.id).toBe("helicopter");
    expect(goal.title).toBe("躲避直升机");
    expect(goal.reason).toContain("关门守屋");
    const view = macroGoalView(goal, state)!;
    expect(view).toEqual({ title: "躲避直升机", distanceText: "关门守屋", urgent: true });
    // no helicopter: the card shows live distance instead
    const fire = predict(hero(), ["clinic"])!;
    const fireView = macroGoalView(fire, hero())!;
    expect(fireView.urgent).toBeUndefined();
    expect(fireView.distanceText).toMatch(/^西南 \d+ 格$/);
  });

  test("arrival is within 25 tiles of the target (or of the place of that name)", () => {
    const goal: MacroGoal = { id: "fire", title: "去消防局拿消防斧", landmark: "消防局", targetX: 2070, targetY: 6265, status: "active", setBy: "auto", updatedAt: now() };
    expect(macroArrived(goal, hero({ x: 2090, y: 6270 }))).toBe(true);
    expect(macroArrived(goal, hero({ x: 2152.5, y: 6089.5 }))).toBe(false);
    const named: MacroGoal = { ...goal, targetX: null, targetY: null };
    expect(macroArrived(named, hero({ x: 2070, y: 6265 }), landmarks())).toBe(true);
    expect(macroArrived(named, hero({ x: 2152.5, y: 6089.5 }), landmarks())).toBe(false);
  });

  test("submit_plan.macro_goal: plain Chinese titles pass (long ones are cut), engine talk and latin are refused", () => {
    expect(parseMacroGoalSubmission({ title: "去诊所找缝合针", target_x: 2069, target_y: 5909 }).draft).toMatchObject({ title: "去诊所找缝合针", targetX: 2069, targetY: 5909 });
    const long = parseMacroGoalSubmission({ title: "去消防局拿到消防斧然后回家把东西放进仓库里" });
    expect(long.draft!.title.length).toBe(18);
    expect(long.note).toContain("18");
    expect(parseMacroGoalSubmission({ title: "去 L2 看看" }).draft).toBeUndefined();
    expect(parseMacroGoalSubmission({ title: "go to the fire station" }).draft).toBeUndefined();
    expect(parseMacroGoalSubmission({ done: true }).draft).toEqual({ title: "", done: true });
    expect(parseMacroGoalSubmission(undefined).draft).toBeUndefined();
    // the plan itself still compiles with the field present
    const compiled = compilePlan({ title: "出门", nodes: [{ action: { type: "wait", seconds: 2 } }], macro_goal: { title: "去消防局拿消防斧" } });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) expect(compiled.plan.macroGoal).toMatchObject({ title: "去消防局拿消防斧" });
  });

  function predict(state: PlayerState, completed: string[]): MacroGoal | null {
    return recommendMacroGoal({ state, landmarks: landmarks(), completed, now });
  }
});

describe("generations.json: the objective survives a restart and resets with the life", () => {
  test("an older file (no macro fields) reads as none; what is written comes back; a new life starts clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-macro-"));
    const file = join(dir, "generations.json");
    try {
      writeFileSync(file, JSON.stringify({ version: 1, generation: 3, champions: [], pitfalls: [], bottlenecks: [], currentExperiment: null, nextExperiment: null, tried: [], updatedAt: "x" }), "utf8");
      const ledger = new EvolutionLedger(file);
      expect(ledger.macroGoal()).toBeNull();
      expect(ledger.completedGoals()).toEqual([]);
      const goal: MacroGoal = { id: "fire", title: "去消防局拿消防斧", landmark: "消防局", targetX: 2070, targetY: 6265, status: "active", setBy: "auto", updatedAt: "2026-12-02T12:00:00.000Z" };
      ledger.setMacroGoal(goal);
      const reloaded = new EvolutionLedger(file);
      expect(reloaded.macroGoal()).toMatchObject({ id: "fire", title: "去消防局拿消防斧", targetX: 2070 });
      reloaded.completeMacroGoal("fire");
      expect(reloaded.completedGoals()).toEqual(["fire"]);
      expect(reloaded.macroGoal()!.status).toBe("done");
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect(raw.macroGoal).toMatchObject({ id: "fire", status: "done" });
      expect(raw.completedGoals).toEqual(["fire"]);
      reloaded.advanceGeneration(4);
      expect(reloaded.macroGoal()).toBeNull();
      expect(reloaded.completedGoals()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("action toasts: one short line per small thing", () => {
  test("a gain merges by name, three kinds at most, the rest summed", () => {
    expect(gainToasts([{ name: "断线钳" }])).toEqual(["+1 断线钳"]);
    expect(gainToasts([{ name: "碎布条" }, { name: "碎布条" }, { name: "断线钳" }])).toEqual(["+2 碎布条", "+1 断线钳"]);
    const many = gainToasts(["碎布条", "碎布条", "断线钳", "罐头", "水"].map((name) => ({ name })));
    expect(many).toHaveLength(4);
    expect(many.at(-1)).toBe("+1 件物资");
    expect(gainToasts([{ name: "碎布条" }, { name: "碎布条" }, { name: "断线钳" }, { name: "罐头" }, { name: "水" }, { name: "鞋" }, { name: "斧头" }]).at(-1)).toBe("+3 件物资");
  });

  test("the other kinds in the viewer's words: store, wear, door, treatment, kills", () => {
    expect(storeToast(3)).toBe("存入 3 件物资");
    expect(storeToast(0)).toBeNull();
    expect(equipToast("穿", "皮鞋")).toBe("穿上皮鞋");
    expect(equipToast("背", "窗帘布挎包")).toBe("背上窗帘布挎包");
    expect(equipToast("换", "断线钳")).toBe("换上断线钳");
    expect(doorToast("close")).toBe("关上门");
    expect(doorToast("open")).toBe("打开门");
    expect(doorToast("curtain_open")).toBe("拉开窗帘");
    expect(medicalToast("拔除了左腿的碎玻璃，换好了干净绷带")).toBe("拔出碎玻璃");
    expect(medicalToast("换掉了左手的脏绷带")).toBe("换上干净绷带");
    expect(medicalToast("拆掉了脖子已经长好的旧绷带")).toBe("拆掉旧绷带");
    expect(medicalToast("包好了 1 处伤口")).toBe("包扎伤口");
    expect(killToast(2)).toBe("击杀僵尸 +2");
    expect(killToast(0)).toBeNull();
  });

  test("the log keeps 12 s at most 12 lines, newest first five on screen, with rising ids", () => {
    const log = new ActionToastLog(() => 0);
    for (let i = 0; i < 14; i++) log.push(`+${i} 件物资`, "gain", 1_000 + i * 100);
    expect(log.all().length).toBe(TOAST_MAX);
    const view = log.view(1_000 + 13 * 100);
    expect(view.length).toBe(5);
    expect(view.map((toast) => toast.id)).toEqual([14, 13, 12, 11, 10]);
    // the oldest are gone after the keep window
    expect(log.view(1_000 + 13 * 100 + TOAST_KEEP_MS + 1).every((toast) => toast.at > 1_000 + 13 * 100 + 1)).toBe(true);
    expect(log.push("   ", "act")).toBeNull();
  });

  test("the executor shows its small actions: a closed door is a line, and an internal key never is one", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    const toasts: Array<{ text: string; kind: string }> = [];
    const wakes: PlanWake[] = [];
    const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake), onToast: (text, kind) => toasts.push({ text, kind }) });
    const compiled = compilePlan({ title: "关门", nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" }, label: "关门" }] });
    if (!compiled.ok) throw new Error(compiled.issues.join(" / "));
    exec.load(compiled.plan);
    await until(() => toasts.length > 0, 3_000, "the door line");
    expect(toasts[0]).toEqual({ text: "关上门", kind: "act" });
    await exec.stop("done");
  });

  test("scrubKeys cleans a line before it reaches the screen (no engine object keys)", () => {
    const log = new ActionToastLog(() => 5_000);
    log.push("现场没有 obj:2159,6086,0:2:0 这个箱子", "act", 5_000);
    const rows = overlay.toastRows({ actionToasts: log.view(5_000) }, 5_000);
    expect(rows[0]!.text).toBe("找不到那个箱子");
  });
});

describe("the overlay: A's bottom-left lines and C's objective line in the card", () => {
  const css = () => publicFile("overlay.css");
  const html = () => publicFile("overlay.html");

  test("the objective is one thin line inside the top-right card, accent label, warn when urgent", () => {
    const markup = html();
    const topbar = /<header class="topbar" id="topbar">([\s\S]*?)<\/header>/.exec(markup)![1]!;
    expect(topbar).toContain('<div class="macro-inline" id="ov-macro" hidden>');
    expect(topbar).toContain('<span class="macro-k">主线</span>');
    expect(topbar).toContain('id="ov-macro-title"');
    expect(topbar).toContain('id="ov-macro-dist"');
    expect(topbar.indexOf('id="ov-macro"')).toBeGreaterThan(topbar.indexOf('class="meta num"'));
    const cssText = css();
    const line = /\.topbar \.macro-inline\s*{([^}]*)}/.exec(cssText)![1]!;
    expect(line).toContain("border-top: 1px solid rgba(255, 255, 255, 0.12)");
    expect(/\.topbar \.macro-inline \.macro-k\s*{([^}]*)}/.exec(cssText)![1]!).toContain("color: var(--accent)");
    expect(/\.topbar \.macro-inline\.urgent \.macro-k\s*{([^}]*)}/.exec(cssText)![1]!).toContain("color: var(--warn)");
  });

  test("the action lines: no plate, bold white type with a hard outline, gold gains, amber warnings, bigger newest", () => {
    const cssText = css();
    const box = /\.toasts\s*{([^}]*)}/.exec(cssText)![1]!;
    expect(box).toContain("position: absolute");
    expect(box).toContain("left: 5.2%");
    expect(box).toContain("bottom: 6.2%");
    expect(box).toContain("flex-direction: column");
    expect(box).toContain("align-items: flex-start");
    expect(box).toContain("gap: 0.34rem");
    expect(box).toContain("pointer-events: none");
    const line = /\.toasts \.toast\s*{([^}]*)}/.exec(cssText)![1]!;
    expect(line).toContain("font-size: 1.34rem");
    expect(line).toContain("font-weight: 800");
    expect(line).toContain("color: #ffffff");
    expect(line).toContain("paint-order: stroke fill");
    expect(line).toContain("-webkit-text-stroke: 3px rgba(0, 0, 0, 0.86)");
    expect(line).toContain("text-shadow: 0 2px 5px rgba(0, 0, 0, 0.95), 0 0 10px rgba(0, 0, 0, 0.72)");
    // no plate, no border, no background
    expect(line).not.toMatch(/background|border|border-radius|box-shadow/);
    expect(/\.toasts \.toast\.fresh\s*{([^}]*)}/.exec(cssText)![1]!).toContain("font-size: 1.46rem");
    expect(/\.toasts \.toast\.gain\s*{([^}]*)}/.exec(cssText)![1]!).toContain("#ffe27a");
    expect(/\.toasts \.toast\.warn\s*{([^}]*)}/.exec(cssText)![1]!).toContain("#ffb347");
    expect(cssText).toContain('body[data-mode="hidden"] .toasts');
    expect(cssText).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    const markup = html();
    expect(markup).toContain('<div class="toasts" id="ov-toasts" aria-live="polite"></div>');
    expect(/<main id="overlay-root">([\s\S]*?)<\/main>/.exec(markup)![1]!).toContain('id="ov-toasts"');
  });

  const broadcast = (extra: Record<string, unknown> = {}) => ({
    mode: "ai",
    header: { paused: false, name: "测试", statusLabel: "AI 操作中", gameDay: 3, clock: "09:05", region: "厨房" },
    vitals: [],
    zombie: { brief: "近距无僵尸（安全）", level: "safe" },
    goal: { label: "搜刮周边民宅", brief: "周边搜刮", radiusMeters: 260, clearedToday: 0 },
    plan: null,
    action: { label: "空闲", idle: true, steps: [] },
    decision: null,
    evolution: null,
    cost24h: null,
    generation: null,
    danmakuReply: null,
    changelog: null,
    macroGoal: null,
    actionToasts: [],
    ...extra,
  }) as never;

  const withBody = () => {
    const win = new Window();
    win.document.body.innerHTML = bodyOf(html());
    return win.document as unknown as Document;
  };

  test("the objective line fills from the broadcast (title + distance), urgent in a helicopter, gone without one", () => {
    const doc = withBody();
    const box = doc.getElementById("ov-macro")!;
    overlay.renderOverlay(doc, broadcast(), 1_000);
    expect(box.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast({ macroGoal: { title: "去消防局拿消防斧", distanceText: "西南 174 格" } }), 1_000);
    expect(box.hasAttribute("hidden")).toBe(false);
    expect(doc.getElementById("ov-macro-title")!.textContent).toBe("去消防局拿消防斧");
    expect(doc.getElementById("ov-macro-dist")!.textContent).toBe("西南 174 格");
    expect(box.classList.contains("urgent")).toBe(false);
    overlay.renderOverlay(doc, broadcast({ macroGoal: { title: "躲避直升机", distanceText: "关门守屋", urgent: true } }), 2_000);
    expect(box.classList.contains("urgent")).toBe(true);
    expect(doc.getElementById("ov-macro-dist")!.textContent).toBe("关门守屋");
    overlay.renderOverlay(doc, broadcast({ macroGoal: { title: "躲避直升机", distanceText: "关门守屋", urgent: true } }), 3_000);
    expect(box.classList.contains("urgent")).toBe(true);
    overlay.renderOverlay(doc, broadcast({ macroGoal: { title: "去超市囤粮", distanceText: "西北 153 格" } }), 4_000);
    expect(box.classList.contains("urgent")).toBe(false);
  });

  test("the lines: newest first, five at most, 1.0/0.88/0.74/0.58/0.42 then a smooth fade to nothing", () => {
    const toasts = [
      { id: 5, text: "+2 碎布条", kind: "gain", at: 1_000 },
      { id: 4, text: "关上门", kind: "act", at: 900 },
      { id: 3, text: "包扎伤口", kind: "act", at: 800 },
      { id: 2, text: "击杀僵尸 +1", kind: "warn", at: 700 },
      { id: 1, text: "换上断线钳", kind: "act", at: 600 },
      { id: 0, text: "翻过窗户", kind: "act", at: 500 },
    ];
    const rows = overlay.toastRows({ actionToasts: toasts }, 1_000);
    expect(rows.map((row: { text: string }) => row.text)).toEqual(["+2 碎布条", "关上门", "包扎伤口", "击杀僵尸 +1", "换上断线钳"]);
    expect(rows.map((row: { opacity: number }) => row.opacity)).toEqual([1, 0.88, 0.74, 0.58, 0.42]);
    expect(rows[0]!.fresh).toBe(true);
    expect(rows[1]!.fresh).toBe(false);
    expect(rows[0]!.kind).toBe("gain");
    expect(rows[3]!.kind).toBe("warn");
    // 3.5 s: still full by place; 4.5 s: half way out; 5.5 s: gone
    expect(overlay.toastRows({ actionToasts: toasts }, 1_000 + 3_500)[0]!.opacity).toBe(1);
    expect(overlay.toastRows({ actionToasts: toasts }, 1_000 + 4_500)[0]!.opacity).toBeCloseTo(0.5, 1);
    expect(overlay.toastRows({ actionToasts: toasts }, 1_000 + 5_500)).toEqual([]);
  });

  test("the column: painted newest-first with fresh on top, rebuilt only when the set changes, hidden in standby", () => {
    const doc = withBody();
    const box = doc.getElementById("ov-toasts")!;
    overlay.renderOverlay(doc, broadcast({ actionToasts: [{ id: 2, text: "+1 断线钳", kind: "gain", at: 1_000 }, { id: 1, text: "关上门", kind: "act", at: 900 }] }), 1_000);
    expect(box.hasAttribute("hidden")).toBe(false);
    const lines = [...box.children] as unknown as Array<{ className: string; textContent: string; style: { opacity: string } }>;
    expect(lines.map((line) => line.textContent)).toEqual(["+1 断线钳", "关上门"]);
    expect(lines[0]!.className).toBe("toast gain fresh");
    expect(lines[1]!.className).toBe("toast act");
    expect(lines[0]!.style.opacity).toBe("1");
    expect(lines[1]!.style.opacity).toBe("0.88");
    // no new broadcast, only time passes: the page's own 250 ms tick fades them
    overlay.renderToasts(doc, broadcast({ actionToasts: [{ id: 2, text: "+1 断线钳", kind: "gain", at: 1_000 }] }) as never, 5_250);
    expect((box.children[0] as unknown as { style: { opacity: string } }).style.opacity).toBe("0.63");
    // standby: the lines leave
    overlay.renderOverlay(doc, broadcast({ mode: "standby", actionToasts: [{ id: 2, text: "+1 断线钳", kind: "gain", at: 1_000 }] }), 1_200);
    expect(box.hasAttribute("hidden")).toBe(true);
    expect(box.children.length).toBe(0);
  });

  test("no line on the new pieces reads like engine talk", () => {
    const cssText = css();
    const markup = html();
    for (const text of [cssText, markup]) {
      expect(text).not.toMatch(/\bL[012]\b/);
      expect(text).not.toMatch(/小脑|计划图|执行器/);
      expect(text).not.toMatch(/[\u00b7\u2022\u30fb]/);
    }
    // the script writes the capsule's two dots on purpose; what it may never gain is engine talk
    const script = publicFile("overlay.js");
    const added = script.slice(script.indexOf("export function renderMacro"), script.indexOf("/** Paints one broadcast picture"));
    expect(added.length).toBeGreaterThan(500);
    expect(added).not.toMatch(/\bL[012]\b|小脑|计划图|执行器|[\u00b7\u2022\u30fb]/);
    for (const line of [gainToasts([{ name: "断线钳" }])[0]!, doorToast("close"), medicalToast("包好了 1 处伤口"), killToast(1)!, storeToast(2)!]) {
      expect(line).not.toMatch(/[A-Za-z]/);
      expect(line).not.toMatch(/[\u00b7\u2022\u30fb]/);
    }
  });
});

describe("helicopter: the alarm and the wake-up", () => {
  test("live-monitor: the edge fires once, and only when it appears", () => {
    const idle = { ...emptySnapshot(), helicopterActive: false };
    const flying = { ...emptySnapshot(), helicopterActive: true };
    expect(helicopterEdge(idle, flying)).toBe(true);
    expect(helicopterEdge(flying, flying)).toBe(false);
    expect(helicopterEdge(flying, idle)).toBe(false);
    const state = { ...hero(), helicopter: { active: true, dist: 12 } };
    expect(snapshotOf(state as PlayerState).helicopterActive).toBe(true);
    expect(snapshotOf(hero()).helicopterActive).toBe(false);
  });

  test("[现场]: the alarm is the first line, the objective and the town follow the situation", async () => {
    const bridge = new FakeBridge({ multiplayer: false, x: 2152.5, y: 6089.5, isOutside: true, helicopter: { active: true, dist: 34, targetPlayer: true } });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "家", ...HOME, radius: 6 } });
    const goal: MacroGoal = { id: "fire", title: "去消防局拿消防斧", landmark: "消防局", targetX: 2070, targetY: 6265, status: "active", setBy: "auto", updatedAt: "2026-12-02T12:00:00.000Z" };
    const situation = await readSituation(bridge, { safehouse: policy.get().safehouse, landmarks: landmarks(), macroGoal: goal });
    const lines = situation.text.split("\n");
    expect(lines[0]).toContain("⚠ 紧急：直升机正在上空盘旋");
    expect(lines[0]).toContain("关门");
    expect(situation.text).toContain("当前主线：去消防局拿消防斧");
    expect(situation.text).toContain("周边城镇地标");
    expect(situation.text).toMatch(/消防局｜西南 \d+ 格｜消防斧/);
    expect(situation.text).toContain("分几段 head 沿街稳步推进");
    // without the chopper nothing shouts
    const calm = await readSituation(new FakeBridge({ multiplayer: false }), { safehouse: null, landmarks: landmarks(), macroGoal: goal });
    expect(calm.text).not.toContain("⚠ 紧急");
  });

  test("the engine wakes the thinking layer and lights the warning line when the chopper appears", async () => {
    const bridge = new FakeBridge({ multiplayer: false, isOutside: true });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "家", ...HOME, radius: 6 } });
    const events = new EventQueue();
    const engine = new L1Engine({ bridge, policy, events, landmarks: landmarks(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    await engine.tick();
    expect(events.peek().some((event) => event.kind === "HELICOPTER")).toBe(false);
    bridge.player.helicopter = { active: true, dist: 18, targetPlayer: true };
    await engine.tick();
    const wake = events.peek().find((event) => event.kind === "HELICOPTER")!;
    expect(wake).toBeDefined();
    expect(wake.text).toContain("直升机");
    expect(wake.text).toContain("进屋");
    expect(engine.status().actionToasts.some((toast) => toast.text.includes("直升机"))).toBe(true);
    // still up a tick later: no second doorbell
    await engine.tick();
    expect(events.peek().filter((event) => event.kind === "HELICOPTER")).toHaveLength(1);
    await engine.stop();
  });
});

describe("the engine: objectives advance, kills and the stream view", () => {
  const tempLedger = () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-macro-engine-"));
    const ledger = new EvolutionLedger(join(dir, "generations.json"));
    ledger.advanceGeneration(6);
    const port: MacroGoalPort = {
      get: () => ledger.macroGoal(),
      set: (goal) => ledger.setMacroGoal(goal),
      completed: () => ledger.completedGoals(),
      complete: (id) => ledger.completeMacroGoal(id),
    };
    return { dir, ledger, port };
  };

  function rig(overrides: Partial<PlayerState> = {}) {
    const { dir, ledger, port } = tempLedger();
    const bridge = new FakeBridge({ multiplayer: false, ...overrides });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "家", ...HOME, radius: 6 } });
    const events = new EventQueue();
    const engine = new L1Engine({ bridge, policy, events, landmarks: landmarks(), macro: port, options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    return { dir, ledger, port, bridge, policy, events, engine };
  }

  test("the first tick sets an objective, reaching the place closes it and the next rung takes over", async () => {
    const { dir, port, bridge, engine } = rig({ x: 2152.5, y: 6089.5, isOutside: true });
    try {
      await engine.tick();
      expect(port.get()!.id).toBe("basic_gear");
      // the kit is there now; the town is next
      bridge.player.backBag = hero().backBag;
      bridge.player.equippedWeapon = hero().equippedWeapon;
      bridge.player.shoesCondition = 60;
      await engine.tick();
      expect(port.get()!.id).toBe("fire");
      expect(engine.status().macroGoal).toMatchObject({ title: "去消防局拿消防斧" });
      // walk onto the fire station
      bridge.player.x = 2070;
      bridge.player.y = 6265;
      await engine.tick();
      expect(port.completed()).toContain("fire");
      expect(port.get()!.id).toBe("school");
      expect(engine.status().actionToasts.some((toast) => toast.text.includes("到达"))).toBe(true);
    } finally {
      await engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a helicopter takes the objective over and gives it back when it leaves", async () => {
    const { dir, port, bridge, engine } = rig({ x: 2152.5, y: 6089.5, backBag: hero().backBag, equippedWeapon: hero().equippedWeapon, shoesCondition: 60, isOutside: true });
    try {
      await engine.tick();
      expect(port.get()!.id).toBe("fire");
      bridge.player.helicopter = { active: true, dist: 20 };
      await engine.tick();
      expect(port.get()!.id).toBe("helicopter");
      expect(engine.status().macroGoal).toMatchObject({ title: "躲避直升机", distanceText: "关门守屋", urgent: true });
      bridge.player.helicopter = { active: false };
      await engine.tick();
      expect(port.get()!.id).toBe("fire");
    } finally {
      await engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("kills and plan lines reach the stream's action toasts; the broadcast carries them", async () => {
    const bridge = new FakeBridge({ multiplayer: false, backBag: hero().backBag, equippedWeapon: hero().equippedWeapon, shoesCondition: 60, zombieKills: 0 });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "家", ...HOME, radius: 6 } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), landmarks: landmarks(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    try {
      await engine.tick();
      bridge.zombieKills = 3;
      bridge.player.zombieKills = 3;
      await engine.tick();
      const kills = engine.status().actionToasts.filter((toast) => toast.text === "击杀僵尸 +3");
      expect(kills).toHaveLength(1);
      expect(kills[0]!.kind).toBe("warn");
      const view = buildBroadcast({
        status: engine.status(),
        state: engine.latestState(),
        policy: policy.get(),
        feed: [],
        explored: new ExploredBuildings(null),
        shift: new ShiftTracker(null).summary(),
        macroGoal: engine.status().macroGoal,
        actionToasts: engine.status().actionToasts,
      });
      expect(view.actionToasts.some((toast) => toast.text === "击杀僵尸 +3")).toBe(true);
    } finally {
      await engine.stop();
    }
  });
});

describe("the executor's lines end up in the engine's log", () => {
  test("a plan step that closes a door shows 关上门 in engine.status().actionToasts", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "家", ...HOME, radius: 6 } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    await engine.tick();
    const reply = await engine.submitPlan({ title: "关门", nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" }, label: "关门" }] });
    expect(reply.ok).toBe(true);
    await until(() => engine.status().actionToasts.some((toast) => toast.text === "关上门"), 3_000, "the door line");
    await engine.stop();
    await sleep(1);
  });
});
