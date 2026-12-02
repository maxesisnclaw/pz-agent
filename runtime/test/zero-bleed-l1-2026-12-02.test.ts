/**
 * The five zero-bleed instincts of 2026-12-02 (bridge 0.7.4 + runtime 0.8.5), each on its own: the factory script never starts
 * a fight while tired / gasping / overloaded, backs off early from a crowd instead of waiting for a bite, and drops a
 * station-keeping interaction when something comes up behind it; the executor refuses to work a box with a zombie in the room
 * and to climb a smashed window whose glass is still in the frame; the situation picture names worn-through shoes and a deep
 * wound that has not closed.
 */
import { describe, expect, test } from "bun:test";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { compilePlan } from "../src/plan-dag";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { runGate } from "../src/reflex-script/gate";
import { checkScriptStatic, ScriptSandbox } from "../src/reflex-script/sandbox";
import { emptySectors, type ReflexSnapshot } from "../src/reflex-script/types";
import { readSituation } from "../src/situation";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

const calm = (over: Partial<ReflexSnapshot> = {}): ReflexSnapshot => ({
  t: 1_000, hp: 100, bleeding: 0, bleedingRate: 0, endurance: 1, fatigue: 0, overweight: false, panic: 0, hasBandage: false, weaponBroken: false, hasSpareWeapon: false,
  indoors: false, room: "", z: 0, onStairs: false, x: 0, y: 0, busy: false,
  planKind: "waiting_plan", planStance: "", planTarget: "", bodyOrder: "", fusedReason: "", dmnHint: "", heading: "", zombies: [], zombiesReachable: 0,
  standingReachable: 0, zombiesAhead: 0, nearestAnyDist: 99, nearestStandingDist: 99, shoveReady: true, sectors: emptySectors(), nearestFence: null, ...over,
});
const zombie = (id: number, dx: number, dy: number, over: Partial<ReflexSnapshot["zombies"][number]> = {}) =>
  ({ id, dx, dy, dist: Math.hypot(dx, dy), speed: 1.3, down: false, crawling: false, walled: false, dormant: false, targetPlayer: true, ...over });

const sandbox = ScriptSandbox.load(DEFAULT_SCRIPT_V0);
const reflex = (snap: ReflexSnapshot) => sandbox.call("reflex", snap).action;

describe("the factory script v0 keeps the static limits and the 12/12 gate", () => {
  test("checkScriptStatic is clean", () => {
    const check = checkScriptStatic(DEFAULT_SCRIPT_V0);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
  });

  test("runGate: 8 public + 4 held-out, no fault, no slow tick", () => {
    const report = runGate(DEFAULT_SCRIPT_V0);
    expect(report.static.problems).toEqual([]);
    expect(report.faults).toBe(0);
    expect(report.slowTicks).toBe(0);
    expect(`${report.publicPassed}/${report.publicTotal} ${report.holdoutPassed}/${report.holdoutTotal}`).toBe("8/8 4/4");
    expect(report.ok).toBe(true);
  }, 60_000);
});

describe("never start a fight while tired, gasping or overloaded", () => {
  const armedOneOnOne = (over: Partial<ReflexSnapshot>) => calm({
    zombies: [zombie(1, 3, 0)], zombiesReachable: 1, standingReachable: 1, nearestAnyDist: 3, nearestStandingDist: 3, ...over,
  });

  test("a healthy, rested, unencumbered character still clears a single hunter", () => {
    expect(reflex(armedOneOnOne({}))).toEqual({ type: "combat", stance: "clear_pocket" });
  });

  test("tired (fatigue 0.7): peel off instead of clearing the pocket", () => {
    expect(reflex(armedOneOnOne({ fatigue: 0.7 }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("gasping (endurance 0.3): peel off", () => {
    expect(reflex(armedOneOnOne({ endurance: 0.3 }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("overloaded (overweight): peel off", () => {
    expect(reflex(armedOneOnOne({ overweight: true }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("a 1.0 hp character is not 'healthy' either", () => {
    expect(reflex(armedOneOnOne({ hp: 45 }))).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });
});

describe("back off a crowd at 5.5 tiles instead of waiting for a bite", () => {
  test("three standing zombies within 5.5 while navigating: peel_retreat", () => {
    const snap = calm({
      planKind: "navigate", planStance: "head", planTarget: "E", heading: "E",
      zombies: [zombie(1, 4.8, 0), zombie(2, 5.2, 1.2), zombie(3, 5.0, -1.4)],
      zombiesReachable: 3, standingReachable: 3, nearestAnyDist: 4.8, nearestStandingDist: 4.8, zombiesAhead: 2,
    });
    expect(reflex(snap)).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("two standing zombies within 4.0 tiles indoors: peel_retreat", () => {
    const snap = calm({
      indoors: true, planKind: "idle",
      zombies: [zombie(1, 3.6, 0.4), zombie(2, -3.2, 2.2)],
      zombiesReachable: 2, standingReachable: 2, nearestAnyDist: 3.6, nearestStandingDist: 3.6,
    });
    expect(reflex(snap)).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("two standing zombies at 4.0 tiles outdoors are not a crowd yet", () => {
    const snap = calm({
      planKind: "navigate", planStance: "head", planTarget: "E", heading: "E",
      zombies: [zombie(1, 5.0, 0.4), zombie(2, -5.4, 1.2)],
      zombiesReachable: 2, standingReachable: 2, nearestAnyDist: 5.0, nearestStandingDist: 5.0,
    });
    expect(reflex(snap)).toBeNull();
  });
});

describe("an interaction with something at the back is dropped", () => {
  test("planKind interact, a hunter 4.4 tiles off: peel_retreat", () => {
    const snap = calm({
      planKind: "interact", planStance: "loot_nearby", indoors: true,
      zombies: [zombie(1, 4.4, 0)], zombiesReachable: 1, standingReachable: 1, nearestAnyDist: 4.4, nearestStandingDist: 4.4,
    });
    expect(reflex(snap)).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("a busy non-dressing action with an unaware zombie 3.4 tiles off: peel_retreat", () => {
    const snap = calm({
      busy: true, planKind: "waiting_plan",
      zombies: [zombie(1, -3.4, 0, { targetPlayer: false, dormant: true })],
      zombiesReachable: 1, standingReachable: 1, nearestAnyDist: 3.4, nearestStandingDist: 3.4,
    });
    // threatsOf passes (dist < 3.5), the desk rule sees it as a stand-still body and pulls away
    expect(reflex(snap)).toMatchObject({ type: "combat", stance: "peel_retreat" });
  });

  test("a dressing in progress is not cut by a zombie at 3.0 tiles", () => {
    const snap = calm({
      busy: true, bleeding: 1, hasBandage: true, planKind: "waiting_plan",
      zombies: [zombie(1, 3.0, 0)],
      zombiesReachable: 1, standingReachable: 1, nearestAnyDist: 3.0, nearestStandingDist: 3.0,
    });
    expect(reflex(snap)).toBeNull();
  });
});

describe("the executor refuses station-keeping work with a zombie in the room", () => {
  const rig = () => {
    const wakes: PlanWake[] = [];
    const bridge = new FakeBridge();
    const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
    bridge.containerList = [container("container:box", "crate", HOME.x + 1, HOME.y, 50, [item(5, "Hammer", "Hammer", "Tool", 1)])];
    return { bridge, exec, wakes };
  };

  test("loot_nearby indoors with a standing zombie 5 tiles off in the same house: refused, nothing touched", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([{ id: 1, distance: 5, x: HOME.x + 5, y: HOME.y, floor: 0, knockedDown: false, targetsPlayer: false, sameBuilding: true, sameRoom: false, visible: true, meleeReachable: false }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "container:box" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "spotted" });
    expect(wakes[0]!.note).toContain("屋里");
    expect(bridge.calls.filter((call) => call.name === "transferItem")).toHaveLength(0);
  });

  test("the same zombie behind a wall (outside, no line) does not stop the looting", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([{ id: 2, distance: 2.5, x: HOME.x + 2.5, y: HOME.y, floor: 0, knockedDown: false, targetsPlayer: false, sameBuilding: false, sameRoom: false, visible: false, meleeReachable: false }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "container:box" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(bridge.calls.some((call) => call.name === "transferItem")).toBe(true);
  });

  test("climb_window on a smashed window whose glass is still in the frame: refused in plain words", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("window:1", "window", HOME.x + 1, HOME.y, { smashed: true, glassRemoved: false })];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:1" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]!.note).toContain("碎玻璃");
    expect(bridge.calls.some((call) => call.name === "climbWindow")).toBe(false);
  });
});

describe("the situation picture shows worn-through shoes and a deep wound that has not closed", () => {
  test("shoesCondition 0 says the feet are bare", async () => {
    const bridge = new FakeBridge({ shoesCondition: 0 } as never);
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("鞋已磨穿");
    expect(text).toContain("赤脚");
  });

  test("shoesCondition null says the character is barefoot", async () => {
    const bridge = new FakeBridge({ shoesCondition: null } as never);
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text.split("\n").some((line) => line.startsWith("脚：") && line.includes("赤脚"))).toBe(true);
  });

  test("an older bridge (no field) is not reported as barefoot", async () => {
    const bridge = new FakeBridge();
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).not.toContain("赤脚");
  });

  test("a deep wound with time left is named 深伤未愈", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "ForeArm_L", deepWounded: true, bandaged: true, bandageLife: 100, health: 100, deepWoundTime: 12 }];
    const text = (await readSituation(bridge, { radius: 8 })).text;
    expect(text).toContain("深伤未愈");
  });
});
