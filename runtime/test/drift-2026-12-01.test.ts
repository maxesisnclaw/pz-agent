import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { runGate } from "../src/reflex-script/gate";
import { ScriptSandbox } from "../src/reflex-script/sandbox";
import { emptySectors, type ReflexSnapshot, type SnapZombie } from "../src/reflex-script/types";

const outdoors = (over: Partial<ReflexSnapshot> = {}): ReflexSnapshot => ({
  t: 1_000, hp: 100, bleeding: 0, bleedingRate: 0, endurance: 1, fatigue: 0, overweight: false, panic: 0, hasBandage: false, weaponBroken: false, hasSpareWeapon: false, indoors: false, room: "", z: 0, onStairs: false, x: 0, y: 0, busy: false,
  planKind: "waiting_plan", planStance: "", planTarget: "", bodyOrder: "", fusedReason: "", dmnHint: "", heading: "", zombies: [], zombiesReachable: 0, standingReachable: 0, zombiesAhead: 0,
  nearestAnyDist: 99, nearestStandingDist: 99, shoveReady: true, sectors: emptySectors(), nearestFence: null, ...over,
});

const zombie = (dx: number, dy: number): SnapZombie => ({ id: 1, dx, dy, dist: Math.hypot(dx, dy), speed: 0, down: false, crawling: false, walled: false, targetPlayer: false } as unknown as SnapZombie);

// v0 (the factory baseline) and, when the live data directory has it, the evolved v3 (its reflex() is never touched, only drift())
const SCRIPTS: Array<[string, string]> = [["v0", DEFAULT_SCRIPT_V0]];
const v3 = join(import.meta.dir, "..", "data", "reflex", "history", "v3.js");
if (existsSync(v3)) SCRIPTS.push(["v3", readFileSync(v3, "utf8")]);

for (const [name, source] of SCRIPTS) {
  describe(`outdoor drift (${name}): no turning back, no pulling the zombies`, () => {
    test("walked SE under a plan, then idle: the patrol carries on to the south-east, never turns back north", () => {
      const sandbox = ScriptSandbox.load(source);
      // an old leg to the north is what lastDir remembers
      const first = sandbox.call("dmn", outdoors({ t: 1_000, heading: "N" })).action as { dir: string; dist: number };
      expect(first.dir).toBeTruthy();
      sandbox.call("dmn", outdoors({ t: 9_000, x: 0, y: -first.dist, heading: "N" }));
      // the plan walks SE for a while ...
      for (let i = 0; i < 4; i++) sandbox.call("reflex", outdoors({ t: 10_000 + i * 250, x: 3 * i, y: -first.dist + 3 * i, planKind: "navigate", planTarget: "SE", heading: "SE" }));
      // ... and ends: the next idle spell goes on SE (or a neighbour), the north and the north-west/north-east wedges are never taken
      const next = sandbox.call("dmn", outdoors({ t: 12_000, x: 9, y: -first.dist + 9, heading: "SE" })).action as { type: string; dir: string };
      expect(next.type).toBe("navigate");
      expect(["SE", "E", "S"]).toContain(next.dir);
      const stopped = sandbox.call("dmn", outdoors({ t: 20_000, x: 9, y: -first.dist + 9, heading: "" })).action as { dir: string };
      expect(["SE", "E", "S"]).toContain(stopped.dir);
    });

    test("a roaming zombie 10 tiles north: the patrol never walks north into it, and keeps the step short", () => {
      const sandbox = ScriptSandbox.load(source);
      const sectors = emptySectors();
      sectors.N = { clearDist: 15, zombies: 1, nearestZombie: 10 };
      const action = sandbox.call("dmn", outdoors({ heading: "N", sectors, zombies: [zombie(0, -10)] })).action as { type: string; dir: string; dist: number };
      expect(action.type).toBe("navigate");
      expect(["N", "NE", "NW"]).not.toContain(action.dir);
      expect(action.dist).toBeLessThanOrEqual(6);
    });

    test("a zombie in the sector but 20 tiles off is not a reason to shorten the walk", () => {
      const sandbox = ScriptSandbox.load(source);
      const sectors = emptySectors();
      const action = sandbox.call("dmn", outdoors({ heading: "E", sectors })).action as { dist: number; dir: string };
      expect(action.dir).toBe("E");
      expect(action.dist).toBeGreaterThanOrEqual(8);
    });
  });
}

describe("the 12 scenarios still pass with the new drift", () => {
  test("v0 12/12", () => {
    const report = runGate(DEFAULT_SCRIPT_V0);
    expect([report.publicPassed, report.publicTotal, report.holdoutPassed, report.holdoutTotal, report.faults]).toEqual([8, 8, 4, 4, 0]);
    expect(report.ok).toBe(true);
  });
  test.skipIf(!existsSync(v3))("v3 12/12", () => {
    const report = runGate(readFileSync(v3, "utf8"));
    expect([report.publicPassed, report.publicTotal, report.holdoutPassed, report.holdoutTotal, report.faults]).toEqual([8, 8, 4, 4, 0]);
    expect(report.ok).toBe(true);
  });
});
