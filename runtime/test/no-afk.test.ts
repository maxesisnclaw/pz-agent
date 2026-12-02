import { describe, expect, test } from "bun:test";
import { DMN_LABELS, compilePlan } from "../src/plan-dag";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { ScriptSandbox } from "../src/reflex-script/sandbox";
import { emptySectors, type ReflexSnapshot } from "../src/reflex-script/types";

const indoors = (over: Partial<ReflexSnapshot> = {}): ReflexSnapshot => ({
  t: 1_000, hp: 100, bleeding: 0, bleedingRate: 0, endurance: 1, fatigue: 0, overweight: false, panic: 0, hasBandage: false, weaponBroken: false, hasSpareWeapon: false, indoors: true, room: "", z: 0, onStairs: false, x: 0, y: 0, busy: false,
  planKind: "waiting_plan", planStance: "", planTarget: "", bodyOrder: "", fusedReason: "", dmnHint: "", heading: "", zombies: [], zombiesReachable: 0, standingReachable: 0, zombiesAhead: 0,
  nearestAnyDist: 99, nearestStandingDist: 99, shoveReady: true, sectors: emptySectors(), nearestFence: null, ...over,
});

describe("no AFK look: v0 dmn only sits when truly out of breath", () => {
  const sandbox = ScriptSandbox.load(DEFAULT_SCRIPT_V0);
  const dmn = (over: Partial<ReflexSnapshot>) => sandbox.call("dmn", indoors(over)).action as { type: string } | null;

  test("indoors hp=50 endurance=0.5 never sits, even with a sit_rest hint", () => {
    expect(dmn({ hp: 50, endurance: 0.5 })?.type).not.toBe("dmn_rest");
    expect(dmn({ hp: 50, endurance: 0.5, dmnHint: "sit_rest" })?.type).not.toBe("dmn_rest");
    expect(dmn({ hp: 30, endurance: 0.39 })?.type).toBe("dmn_tidy");
  });

  test("only endurance < 0.25 (or a sit_rest hint under 0.35) sits", () => {
    expect(dmn({ endurance: 0.24 })).toEqual({ type: "dmn_rest" });
    expect(dmn({ endurance: 0.25 })?.type).not.toBe("dmn_rest");
    expect(dmn({ endurance: 0.3, dmnHint: "sit_rest" })).toEqual({ type: "dmn_rest" });
    expect(dmn({ endurance: 0.35, dmnHint: "sit_rest" })?.type).not.toBe("dmn_rest");
  });

  test("sit labels no longer read as slacking", () => {
    const wait = compilePlan({ title: "x", nodes: [{ id: "n1", action: { type: "wait", sit: true, seconds: 10 } }] });
    if (!wait.ok) throw new Error(wait.issues.join("/"));
    const labels = JSON.stringify(wait.plan) + DMN_LABELS.sit_rest;
    expect(DMN_LABELS.sit_rest).toBe("喘口气回耐力");
    expect(labels).toContain("喘口气回耐力");
    expect(labels).not.toContain("缓一缓");
    expect(labels).not.toContain("歇会儿");
  });
});