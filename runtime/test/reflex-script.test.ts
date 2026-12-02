import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SectorEntry } from "../src/bridge-types";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { evolutionPrompt, EVOLVER_SYSTEM, parseReply, ReflexEvolver, type ReflexLlm, type ReflexLlmRequest } from "../src/reflex-script/evolver";
import { gateSummary, HOLDOUT_SCENARIOS, holdoutFeedback, publicFeedback, PUBLIC_SCENARIOS, runGate, runScenario } from "../src/reflex-script/gate";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { ReflexDriver, type BodyPrimitives } from "../src/reflex-script/pilot";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { checkScriptStatic, MAX_MEM_CHARS, SandboxLoadError, ScriptSandbox, stripComments } from "../src/reflex-script/sandbox";
import { buildSnapshot } from "../src/reflex-script/snapshot";
import { ReflexStore, EARLY_DEATH_MS } from "../src/reflex-script/store";
import { gateView, ReflexSurface } from "../src/reflex-script/surface";
import { actionKey, emptySectors, validateAction, type ReflexSnapshot } from "../src/reflex-script/types";
import { createControlHandler } from "../src/control-server";
import { AlertLog } from "../src/alerts";
import { EvolutionLedger } from "../src/generations";
import { compilePlan } from "../src/plan-dag";
import { FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";
import { arm, scriptedReflex, silentReflex, SILENT_SCRIPT } from "./reflex-helpers";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

/** A calm, empty snapshot to build specific pictures from. */
const calm = (over: Partial<ReflexSnapshot> = {}): ReflexSnapshot => ({
  t: 1_000, hp: 100, bleeding: 0, bleedingRate: 0, endurance: 1, fatigue: 0, overweight: false, panic: 0, hasBandage: false, weaponBroken: false, hasSpareWeapon: false, indoors: false, room: "", z: 0, onStairs: false, x: 0, y: 0, busy: false,
  planKind: "waiting_plan", planStance: "", planTarget: "", bodyOrder: "", fusedReason: "", dmnHint: "", heading: "", zombies: [], zombiesReachable: 0, standingReachable: 0, zombiesAhead: 0,
  nearestAnyDist: 99, nearestStandingDist: 99, shoveReady: true, sectors: emptySectors(), nearestFence: null, ...over,
});
const zombie = (id: number, dx: number, dy: number, over: Partial<ReflexSnapshot["zombies"][number]> = {}) => ({ id, dx, dy, dist: Math.hypot(dx, dy), speed: 1.3, down: false, crawling: false, walled: false, dormant: false, targetPlayer: true, ...over });

const tmp = (): string => mkdtempSync(join(tmpdir(), "pz-reflex-"));

describe("the sandbox: static scan, hard timeout, isolation", () => {
  test("every escape word and unbounded loop is refused before the script is even compiled", () => {
    const bad: Record<string, string> = {
      "require(\"fs\")": "require",
      "process.exit(1)": "process",
      "eval(\"1\")": "eval",
      "new Function(\"return 1\")": "Function",
      "globalThis.x = 1": "globalThis",
      "global.x = 1": "global",
      "fetch(\"http://x\")": "fetch",
      "Bun.file(\"x\")": "Bun",
      "Deno.cwd()": "Deno",
      "Buffer.from(\"x\")": "Buffer",
      "new Proxy({}, {})": "Proxy",
      "Reflect.ownKeys({})": "Reflect",
      "[].constructor": "constructor",
      "({}).__proto__": "__proto__",
      "Object.prototype.x = 1": "prototype",
      "Date.now()": "Date",
      "Math.random()": "Math.random",
      "while (true) {}": "while (true)",
      "for (;;) {}": "for (;;)",
      "import(\"x\")": "import",
    };
    for (const [snippet, what] of Object.entries(bad)) {
      const check = checkScriptStatic(`function reflex(snap, mem) { ${snippet}; return null; }\nfunction dmn(snap, mem) { return null; }`);
      expect(check.ok).toBe(false);
      expect(check.problems.join(" ")).toContain(what);
      expect(() => ScriptSandbox.load(`function reflex(snap, mem) { ${snippet}; return null; }\nfunction dmn(snap, mem) { return null; }`)).toThrow(SandboxLoadError);
    }
  });

  test("comments may say anything; the two functions must exist; size is bounded; an empty script is refused", () => {
    expect(stripComments("var a = 1; // eval and process\n/* require */ var b = '// not a comment';")).toContain("'// not a comment'");
    expect(checkScriptStatic("// eval here, process there\nfunction reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return null; }").ok).toBe(true);
    expect(checkScriptStatic("function reflex(snap, mem) { return null; }").problems.join(" ")).toContain("function dmn");
    expect(checkScriptStatic("").ok).toBe(false);
    expect(checkScriptStatic(`function reflex(snap, mem) { return null; } function dmn(snap, mem) { return null; } // ${"x".repeat(30_000)}`).problems.join(" ")).toContain("too long");
    expect(checkScriptStatic(DEFAULT_SCRIPT_V0).ok).toBe(true);
  });

  test("a loop the scan cannot see is cut by the 5 ms hard timeout, and the call comes back as a fault", () => {
    const sandbox = ScriptSandbox.load("function reflex(snap, mem) { var i = 0; while (i < 1e12) { i++; } return null; }\nfunction dmn(snap, mem) { return null; }");
    const started = performance.now();
    const result = sandbox.call("reflex", calm());
    expect(result.fault?.kind).toBe("timeout");
    expect(result.action).toBeNull();
    expect(performance.now() - started).toBeLessThan(250);
    // the sandbox is still usable afterwards
    expect(sandbox.call("dmn", calm()).fault).toBeNull();
  });

  test("an exception is a fault and a null action, never a throw out of the sandbox", () => {
    const sandbox = ScriptSandbox.load("function reflex(snap, mem) { throw new Error('boom'); }\nfunction dmn(snap, mem) { return snap.nope.deeper; }");
    expect(sandbox.call("reflex", calm()).fault).toMatchObject({ kind: "exception" });
    expect(sandbox.call("dmn", calm()).fault).toMatchObject({ kind: "exception" });
  });

  test("outputs are validated: unknown types, bad stances, extra fields, a head without a direction and the wrong function's types are refused", () => {
    const answer = (value: string, kind: "reflex" | "dmn" = "reflex") => ScriptSandbox.load(`function reflex(snap, mem) { return ${value}; }\nfunction dmn(snap, mem) { return ${value}; }`).call(kind, calm());
    expect(answer("null").fault).toBeNull();
    expect(answer("undefined").action).toBeNull();
    expect(answer('{ type: "combat", stance: "peel_retreat", dir: "NE", maxZombies: 3, staminaFloor: 0.2 }').action).toEqual({ type: "combat", stance: "peel_retreat", dir: "NE", maxZombies: 3, staminaFloor: 0.2 });
    expect(answer('{ type: "navigate", mode: "head", dir: "S", dist: 9, run: false }').action).toMatchObject({ mode: "head", dir: "S" });
    for (const bad of ['{ type: "combat", stance: "fight" }', '{ type: "teleport" }', '{ type: "combat", stance: "clear_pocket", dir: "UP" }', '{ type: "combat", stance: "clear_pocket", loud: true }', '{ type: "navigate", mode: "head" }', '{ type: "navigate", mode: "go_room" }', '{ type: "navigate", mode: "head", dir: "N", dist: 400 }', '"bandage"', "[1]", "42"]) {
      expect(answer(bad).fault?.kind).toBe("invalid");
    }
    // reflex may not answer with a DMN action and dmn may not answer with a combat action
    expect(answer('{ type: "dmn_tidy" }', "reflex").fault?.kind).toBe("invalid");
    expect(answer('{ type: "combat", stance: "clear_pocket" }', "dmn").fault?.kind).toBe("invalid");
    expect(answer('{ type: "dmn_rest" }', "dmn").action).toEqual({ type: "dmn_rest" });
    expect(validateAction({ type: "idle" }, "reflex")).toEqual({ ok: true, action: { type: "idle" } });
    expect(actionKey({ type: "combat", stance: "peel_retreat", dir: "N" })).toBe(actionKey({ dir: "N", stance: "peel_retreat", type: "combat" } as never));
  });

  test("the snapshot arrives frozen (a script cannot rewrite the world), as a copy (nothing carries over but mem), and mem is plain JSON", () => {
    const strict = ScriptSandbox.load('function reflex(snap, mem) { "use strict"; snap.hp = 1; return null; }\nfunction dmn(snap, mem) { return null; }');
    expect(strict.call("reflex", calm()).fault?.kind).toBe("exception");
    const counter = ScriptSandbox.load("function reflex(snap, mem) { mem.n = (mem.n || 0) + 1; mem.fn = function () {}; mem.u = undefined; return mem.n >= 3 ? { type: 'idle' } : null; }\nfunction dmn(snap, mem) { return null; }");
    expect(counter.call("reflex", calm()).action).toBeNull();
    expect(counter.call("reflex", calm()).action).toBeNull();
    expect(counter.call("reflex", calm()).action).toEqual({ type: "idle" });
    counter.reset();
    expect(counter.call("reflex", calm()).action).toBeNull();
  });

  test("mem is limited to 4 KB: an over-long bag is wiped, and the call itself still answers", () => {
    const hog = ScriptSandbox.load(`function reflex(snap, mem) { mem.blob = (mem.blob || "") + "x".repeat(${MAX_MEM_CHARS}); mem.k = (mem.k || 0) + 1; return { type: "idle" }; }\nfunction dmn(snap, mem) { return null; }`);
    const first = hog.call("reflex", calm());
    expect(first.memReset).toBe(true);
    expect(first.action).toEqual({ type: "idle" });
    expect(first.fault).toBeNull();
  });

  test("nothing of the host is reachable: no process, no require, code generation from strings is off, Math has no random", () => {
    // words are split so the static scan lets the probe through: what is under test is the context itself
    const probe = ScriptSandbox.load(`function reflex(snap, mem) {
  mem.proc = typeof this["pro" + "cess"];
  mem.req = typeof this["req" + "uire"];
  mem.rnd = typeof Math["ran" + "dom"];
  mem.floor = typeof Math.floor;
  var c = this["const" + "ructor"];
  try { var f = c["const" + "ructor"]("return typeof pro" + "cess"); mem.escaped = f(); } catch (e) { mem.blocked = true; }
  return null;
}
function dmn(snap, mem) { return mem.proc === "undefined" && mem.req === "undefined" && mem.rnd === "undefined" && mem.floor === "function" && mem.blocked === true && mem.escaped === undefined ? { type: "idle" } : null; }`);
    expect(probe.call("reflex", calm()).fault).toBeNull();
    expect(probe.call("dmn", calm()).action).toEqual({ type: "idle" });
  });
});

describe("the factory script v0 and the two-layer gate", () => {
  const report = runGate(DEFAULT_SCRIPT_V0);

  test("v0 clears all 12 scenarios: 8 public + 4 held out, no fault of any kind, every tick far under 5 ms", () => {
    expect(report.static.ok).toBe(true);
    expect(report.publicTotal).toBe(8);
    expect(report.holdoutTotal).toBe(4);
    for (const result of [...report.public, ...report.holdout]) expect({ id: result.id, pass: result.pass, reason: result.reason }).toEqual({ id: result.id, pass: true, reason: result.reason });
    expect(report.publicPassed).toBe(8);
    expect(report.holdoutPassed).toBe(4);
    expect(report.faults).toBe(0);
    expect(report.slowTicks).toBe(0);
    expect(report.maxTickUs).toBeLessThan(5_000);
    expect(report.ok).toBe(true);
    expect(gateSummary(report)).toContain("公开 8/8 + 留出 4/4");
    expect(PUBLIC_SCENARIOS.map((s) => s.id)).toEqual(["S1", "S2", "S3", "S4", "R1", "R2", "R3", "R4"]);
    expect(HOLDOUT_SCENARIOS.map((s) => s.id)).toEqual(["H1", "H2", "H3", "H4"]);
  });

  test("the gate is not a rubber stamp: a silent script, a greedy dresser and a coward each fail the public scenarios they should", () => {
    const silent = runGate(SILENT_SCRIPT);
    expect(silent.ok).toBe(false);
    expect(silent.public.filter((r) => !r.pass).map((r) => r.id)).toEqual(expect.arrayContaining(["S1", "S2", "S4", "R3"]));
    // dresses the moment it bleeds, whoever is around (the very habit v0 was written against)
    const greedy = runGate(`function reflex(snap, mem) { if (snap.bleeding > 0 && snap.hasBandage && !snap.busy) return { type: "bandage" }; return null; }\nfunction dmn(snap, mem) { return null; }`);
    expect(greedy.public.find((r) => r.id === "S1")!.pass).toBe(false);
    expect(greedy.public.find((r) => r.id === "S2")!.pass).toBe(false);
    expect(greedy.holdout.find((r) => r.id === "H1")!.pass).toBe(false);
    // runs from everything, including a walled-off pair and a lone zombie it should fight
    const coward = runGate(`function reflex(snap, mem) { if (snap.zombies.length > 0) return { type: "combat", stance: "peel_retreat" }; return null; }\nfunction dmn(snap, mem) { return null; }`);
    expect(coward.public.find((r) => r.id === "R1")!.pass).toBe(false); // walled zombies are not a reason to run
    expect(coward.public.find((r) => r.id === "R2")!.pass).toBe(false);
  });

  test("a script that is right on the public eight and wrong in general is stopped by the held-out four, and only told which category", () => {
    // v0 without its low-endurance rule: every public scenario still passes, the held-out low-endurance one does not
    const overfit = DEFAULT_SCRIPT_V0.replace("if (snap.endurance < 0.25 && threats.length > 0 && near < 6) return peel(snap, mem, threats);", "");
    expect(overfit).not.toBe(DEFAULT_SCRIPT_V0);
    const result = runGate(overfit);
    expect(result.publicPassed).toBe(8);
    expect(result.holdoutPassed).toBeLessThan(4);
    expect(result.ok).toBe(false);
    const told = holdoutFeedback(result);
    expect(told).toMatch(/留出回归集未通过：第 \d+ 类泛化失稳/);
    // nothing of the scenario leaks: no ids, no coordinates, no numbers beyond the category's ordinal
    expect(told).not.toMatch(/H[1-4]/);
    expect(told.replace(/第 \d+ 类/g, "")).not.toMatch(/\d/);
    expect(publicFeedback(result)).toBe(""); // nothing public failed: nothing to replay
    expect(result.holdout.find((r) => !r.pass)!.reason.length).toBeGreaterThan(0); // the reason exists for the operator, it is just never fed back
  });

  test("a public failure is fed back with a replay of what happened (and never mentions the held-out set)", () => {
    const failing = runGate(SILENT_SCRIPT);
    const text = publicFeedback(failing);
    expect(text).toContain("公开场景 S1");
    expect(text).toContain("回放：");
    expect(text).toContain("RESULT: FAIL");
    expect(text).not.toMatch(/H[1-4]/);
  });

  test("static problems and runtime faults fail the gate outright, even when the behaviour was right", () => {
    const staticBad = runGate(`${DEFAULT_SCRIPT_V0}\nvar x = process;`);
    expect(staticBad.ok).toBe(false);
    expect(staticBad.static.ok).toBe(false);
    expect(publicFeedback(staticBad)).toContain("forbidden word: process");
    // v0 plus a rare exception: behaviour passes, one fault still blocks the hot swap
    const rare = runGate(DEFAULT_SCRIPT_V0.replace("function reflex(snap, mem) {\n  track(snap, mem);", "function reflex(snap, mem) {\n  if (snap.t > 7000 && snap.t < 7300) return { type: 'nonsense' };\n  track(snap, mem);"));
    expect(rare.faults).toBeGreaterThan(0);
    expect(rare.ok).toBe(false);
    const slow = runScenario(PUBLIC_SCENARIOS[0]!, "function reflex(snap, mem) { var i = 0; while (i < 1e12) { i++; } return null; }\nfunction dmn(snap, mem) { return null; }");
    expect(slow.pass).toBe(false);
    expect(slow.faults.timeout).toBeGreaterThan(0);
  });

  test("the gate view the control surface shows carries both sets", () => {
    const view = gateView(report);
    expect(view.ok).toBe(true);
    expect(view.scenarios).toHaveLength(12);
    expect(view.scenarios.filter((s) => s.set === "holdout")).toHaveLength(4);
  });
});

describe("the runtime engine: fault fuse, rollback, hot swap", () => {
  const THROWING = "function reflex(snap, mem) { throw new Error('boom'); }\nfunction dmn(snap, mem) { return null; }";
  const withClock = (store: ReflexStore, clock: { now: number }) => new ReflexRuntime({ store, now: () => clock.now });

  test("three faults in a row blow the fuse: the live version is reverted and the factory v0 runs from the next tick", () => {
    const store = ReflexStore.open(null);
    store.commitEvolved(THROWING, { summary: "a bad one", generation: 3, gate: null });
    const events: string[] = [];
    const runtime = new ReflexRuntime({ store, onChange: (event) => events.push(`${event.kind}:${event.version}`) });
    expect(runtime.version).toBe(1);
    for (let i = 0; i < 2; i++) expect(runtime.tickReflex(calm()).fault?.kind).toBe("exception");
    expect(runtime.version).toBe(1); // two are not enough
    expect(runtime.tickReflex(calm()).fault?.kind).toBe("exception");
    expect(runtime.version).toBe(0);
    expect(store.record(1)!.status).toBe("reverted");
    expect(store.activeVersion).toBe(0);
    expect(store.activeSource()).toBe(DEFAULT_SCRIPT_V0);
    expect(events).toContain("rolled_back:0");
    // v0 now answers normally
    const next = runtime.tickReflex(calm({ bleeding: 1, hasBandage: true }));
    expect(next.fault).toBeNull();
    expect(next.action).toEqual({ type: "bandage" });
    expect(runtime.status()).toMatchObject({ version: 0, faults: 3, fuses: 1, revertedVersions: [1] });
  });

  test("five faults inside ten seconds blow it too, even with good ticks in between", () => {
    const flaky = "function reflex(snap, mem) { if (snap.t % 2 === 1) throw new Error('odd'); return null; }\nfunction dmn(snap, mem) { return null; }";
    const store = ReflexStore.open(null);
    store.commitEvolved(flaky, { summary: "flaky", generation: 1, gate: null });
    const clock = { now: 1_000 };
    const runtime = withClock(store, clock);
    for (let i = 0; i < 4; i++) {
      clock.now += 1_000;
      runtime.tickReflex(calm({ t: 1 })); // fault
      runtime.tickReflex(calm({ t: 2 })); // fine
    }
    expect(runtime.version).toBe(1);
    clock.now += 1_000;
    runtime.tickReflex(calm({ t: 1 }));
    expect(runtime.version).toBe(0);
    // the same pace spread over more than ten seconds never blows it
    const slow = ReflexStore.open(null);
    slow.commitEvolved(flaky, { summary: "flaky", generation: 1, gate: null });
    const slowClock = { now: 1_000 };
    const slowRuntime = withClock(slow, slowClock);
    for (let i = 0; i < 8; i++) {
      slowClock.now += 3_000;
      slowRuntime.tickReflex(calm({ t: 1 }));
      slowRuntime.tickReflex(calm({ t: 2 }));
    }
    expect(slowRuntime.version).toBe(1);
  });

  test("invalid outputs and timeouts count as faults too", () => {
    const store = ReflexStore.open(null);
    store.commitEvolved("function reflex(snap, mem) { return { type: 'nonsense' }; }\nfunction dmn(snap, mem) { return null; }", { summary: "x", generation: 1, gate: null });
    const runtime = new ReflexRuntime({ store });
    for (let i = 0; i < 3; i++) runtime.tickReflex(calm());
    expect(runtime.version).toBe(0);
    const loop = ReflexStore.open(null);
    loop.commitEvolved("function reflex(snap, mem) { var i = 0; while (i < 1e12) { i++; } return null; }\nfunction dmn(snap, mem) { return null; }", { summary: "x", generation: 1, gate: null });
    const loopRuntime = new ReflexRuntime({ store: loop });
    for (let i = 0; i < 3; i++) expect(loopRuntime.tickReflex(calm()).fault?.kind).toBe("timeout");
    expect(loopRuntime.version).toBe(0);
  });

  test("a version that does not even load is rolled back at start-up, down to the factory text if need be", () => {
    const dir = tmp();
    try {
      const store = ReflexStore.open(dir);
      store.commitEvolved(SILENT_SCRIPT, { summary: "ok one", generation: 1, gate: null });
      // someone damages active.js by hand
      writeFileSync(join(dir, "active.js"), "function reflex( {{{");
      const reopened = ReflexStore.open(dir);
      const runtime = new ReflexRuntime({ store: reopened });
      expect(runtime.version).toBe(0);
      expect(reopened.activeVersion).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hot swap: the evolver commits a version and reload() makes the very next tick run it, with an empty mem", () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    runtime.tickReflex(calm({ bleeding: 1, hasBandage: true })); // v0 builds peel counters etc.
    const version = store.commitEvolved("function reflex(snap, mem) { mem.n = (mem.n || 0) + 1; return { type: 'idle' }; }\nfunction dmn(snap, mem) { return null; }", { summary: "always idle", generation: 4, gate: null });
    expect(runtime.version).toBe(0); // committed, not yet live in the engine
    runtime.reload("test");
    expect(runtime.version).toBe(version.version);
    expect(runtime.tickReflex(calm()).action).toEqual({ type: "idle" });
    expect(runtime.tickReflex(calm()).version).toBe(1);
  });

  test("newLife() wipes mem", () => {
    const store = ReflexStore.open(null);
    store.commitEvolved("function reflex(snap, mem) { mem.n = (mem.n || 0) + 1; return mem.n > 1 ? { type: 'idle' } : null; }\nfunction dmn(snap, mem) { return null; }", { summary: "count", generation: 1, gate: null });
    const runtime = new ReflexRuntime({ store });
    expect(runtime.tickReflex(calm()).action).toBeNull();
    expect(runtime.tickReflex(calm()).action).toEqual({ type: "idle" });
    runtime.newLife();
    expect(runtime.tickReflex(calm()).action).toBeNull();
  });

  test("counters: ticks, overrides (non-null reflex answers) and the last action", () => {
    const runtime = new ReflexRuntime();
    runtime.tickReflex(calm());
    runtime.tickReflex(calm({ bleeding: 1, hasBandage: true }));
    runtime.tickDmn(calm({ indoors: true }));
    expect(runtime.status()).toMatchObject({ version: 0, activeSource: "builtin", ticks: 3, overrides: 1, faults: 0 });
    expect(runtime.status().lastAction).toBe("dmn:dmn_tidy");
  });
});

describe("the versioned store", () => {
  test("the first start writes v0 (history/v0.js, active.js, meta.json); a new version replaces active.js atomically and survives a restart", () => {
    const dir = tmp();
    try {
      const store = ReflexStore.open(dir);
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(readFileSync(join(dir, "history", "v0.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))).toMatchObject({ version: 1, activeVersion: 0, lastGoodVersion: 0 });
      const code = `${DEFAULT_SCRIPT_V0}\n// v1 marker\n`;
      const record = store.commitEvolved(code, { summary: "慢一点包扎", generation: 7, gate: { publicPassed: 8, publicTotal: 8, holdoutPassed: 4, holdoutTotal: 4, maxTickUs: 300 } });
      expect(record).toMatchObject({ version: 1, status: "active", earlyDeaths: 0, parent: 0, generation: 7, source: "evolved" });
      expect(record.activatedAt).not.toBeNull();
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(code);
      expect(readFileSync(join(dir, "history", "v1.js"), "utf8")).toBe(code);
      expect(existsSync(join(dir, "active.js.tmp"))).toBe(false);
      expect(readdirSync(join(dir, "history")).sort()).toEqual(["v0.js", "v1.js"]);
      const again = ReflexStore.open(dir);
      expect(again.activeVersion).toBe(1);
      expect(again.lastGoodVersion).toBe(0);
      expect(again.record(0)!.status).toBe("good");
      expect(again.record(1)!.summary).toBe("慢一点包扎");
      expect(again.activeSource()).toBe(code);
      expect(again.sourceOf(0)).toBe(DEFAULT_SCRIPT_V0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two lives in a row ending within ten minutes of the new version going live roll it back to the last known good one", () => {
    const clock = { now: 1_000_000 };
    const store = ReflexStore.open(null, () => clock.now);
    store.commitEvolved("function reflex(){return null}\nfunction dmn(){return null}", { summary: "v1", generation: 1, gate: null });
    clock.now += 2 * 60_000;
    const first = store.recordDeath({ aliveMs: 2 * 60_000 });
    expect(first).toMatchObject({ early: true, earlyDeaths: 1, version: 1, rolledBack: null });
    expect(store.activeVersion).toBe(1);
    clock.now += 3 * 60_000;
    const second = store.recordDeath({ aliveMs: 3 * 60_000 });
    expect(second.rolledBack).toMatchObject({ from: 1, to: 0 });
    expect(second.rolledBack!.reason).toContain("连续 2 代");
    expect(store.activeVersion).toBe(0);
    expect(store.record(1)).toMatchObject({ status: "reverted" });
    expect(store.revertedVersions()).toEqual([1]);
    expect(store.activeSource()).toBe(DEFAULT_SCRIPT_V0);
    // the factory version has nothing older to go back to, and its own deaths are not counted
    expect(store.rollback("again")).toBeNull();
    expect(store.recordDeath({ aliveMs: 1_000 })).toMatchObject({ early: false, rolledBack: null });
  });

  test("a life that lasts longer than ten minutes clears the count; a version that was reverted is never a rollback target", () => {
    const clock = { now: 1_000_000 };
    const store = ReflexStore.open(null, () => clock.now);
    store.commitEvolved("function reflex(){return null}\nfunction dmn(){return null}", { summary: "v1", generation: 1, gate: null });
    clock.now += 60_000;
    expect(store.recordDeath({ aliveMs: 60_000 }).earlyDeaths).toBe(1);
    clock.now += EARLY_DEATH_MS + 5 * 60_000;
    expect(store.recordDeath({ aliveMs: EARLY_DEATH_MS + 60_000 }).earlyDeaths).toBe(0);
    // v2 on top of v1, then v2 is reverted: back to v1 (not to v0), and v2 stays reverted when v3 is committed later
    store.commitEvolved("function reflex(){return null}\nfunction dmn(){return null}", { summary: "v2", generation: 2, gate: null });
    expect(store.lastGoodVersion).toBe(1);
    expect(store.rollback("manual")).toMatchObject({ from: 2, to: 1 });
    const v3 = store.commitEvolved("function reflex(){return null}\nfunction dmn(){return null}", { summary: "v3", generation: 3, gate: null });
    expect(v3.version).toBe(3);
    expect(store.lastGoodVersion).toBe(1);
    expect(store.rollback("manual")).toMatchObject({ from: 3, to: 1 });
    expect(store.revertedVersions()).toEqual([2, 3]);
  });

  test("the evolution log is kept (bounded) and the last entry is what the status shows", () => {
    const store = ReflexStore.open(null);
    for (let i = 0; i < 30; i++) store.recordEvolution({ at: "t", generation: i, outcome: "discarded", version: null, summary: "", attempts: 3, reason: "x", gate: null, ms: 1 });
    expect(store.evolutions()).toHaveLength(24);
    expect(store.lastEvolution!.generation).toBe(29);
  });
});

describe("the snapshot builder reads the game's own reports", () => {
  test("the picture: wounds, walled-off zombies, the cerebellum's order and fuse, the eight sectors, the fence", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.injuries = [{ part: "Neck", bleeding: true, bitten: true }];
    bridge.player.isOutside = false;
    bridge.player.bodyHealth = 71;
    bridge.player.endurance = 0.4;
    const sectors: SectorEntry[] = (["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const).map((dir, index) => ({ dir, clearDist: 3 + index, blockedBy: index === 2 ? "low_fence" : "none", firstWallDist: null, lowFenceDist: index === 2 ? 5 : null, doorDist: null, doorState: null, windowDist: null, indoorOutdoorToggleDist: null, zombies: index === 0 ? 2 : 0, nearestZombie: index === 0 ? 4.2 : null }));
    bridge.cerebellum.sectorData = sectors;
    bridge.setZombies([
      { id: 1, distance: 3, x: HOME.x + 3, y: HOME.y, targetsPlayer: true, meleeReachable: true, visible: true, sameBuilding: true },
      { id: 2, distance: 2.5, x: HOME.x, y: HOME.y + 2.5, targetsPlayer: true, visible: false, sameBuilding: false },
      { id: 3, distance: 4, x: HOME.x - 4, y: HOME.y, targetsPlayer: false, knockedDown: true },
    ]);
    bridge.cerebellum.peelMs = 5_000;
    await bridge.ctlIntent({ kind: "combat", stance: "peel_retreat", ttlMs: 4_000 });
    await sleep(40);
    const state = await bridge.state();
    const snap = buildSnapshot({ now: 5_000, state, ctl: await bridge.ctlState(), sectors: await bridge.sectors(15), plan: { kind: "navigate", stance: "head", target: "E", dmnHint: "" }, hasBandage: true, hasSpareWeapon: false });
    expect(snap).toMatchObject({ t: 5_000, hp: 71, bleeding: 1, hasBandage: true, indoors: true, planKind: "navigate", planStance: "head", planTarget: "E", bodyOrder: "combat/peel_retreat", endurance: 0.4 });
    expect(snap.bleedingRate).toBeGreaterThan(0.5);
    const byId = Object.fromEntries(snap.zombies.map((z) => [z.id, z]));
    expect(byId[1]).toMatchObject({ walled: false, targetPlayer: true, down: false, dx: 3, dy: 0 });
    expect(byId[2]).toMatchObject({ walled: true });
    expect(byId[3]).toMatchObject({ down: true, dormant: false });
    // walled ones do not count as reachable; the one on the ground does; the cone follows the plan's direction (east)
    expect(snap.zombiesReachable).toBe(2);
    expect(snap.standingReachable).toBe(1);
    expect(snap.zombiesAhead).toBe(1);
    expect(snap.nearestAnyDist).toBe(3);
    expect(snap.nearestStandingDist).toBe(3);
    expect(snap.sectors.N).toEqual({ clearDist: 3, zombies: 2, nearestZombie: 4.2 });
    expect(snap.sectors.NW.clearDist).toBe(10);
    expect(snap.nearestFence).toEqual({ dir: "E", dist: 5 });
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap); // plain JSON all the way
  });

  test("an old bridge with no /ctl and no /sectors still gets a complete picture", () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const snap = buildSnapshot({ now: 1, state: { ...bridge.player } as never, ctl: null, sectors: null, plan: { kind: "waiting_plan", stance: "", target: "", dmnHint: "stand_still" }, hasBandage: false, hasSpareWeapon: false });
    expect(snap.bodyOrder).toBe("");
    expect(snap.fusedReason).toBe("");
    expect(snap.sectors.E).toEqual({ clearDist: 15, zombies: 0, nearestZombie: 99 });
    expect(snap.dmnHint).toBe("stand_still");
    expect(snap.nearestFence).toBeNull();
  });
});

// ---- the engine wired into the executor ---------------------------------------------------------------------------------------

const bleeding = [{ part: "Neck", bleeding: true }];
const dressing = () => item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });
const hunter = (id: number, distance: number, extra: Record<string, unknown> = {}) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra });
const adopted = (bridge: FakeBridge, stance?: string) => bridge.cerebellum.adopted.filter((order) => stance === undefined || order.stance === stance);
const sectorsOf = (clear: number[]): SectorEntry[] => (["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const).map((dir, index) => ({ dir, clearDist: clear[index]!, blockedBy: clear[index]! < 15 ? "wall" : "none", firstWallDist: null, lowFenceDist: null, doorDist: null, doorState: null, windowDist: null, indoorOutdoorToggleDist: null, zombies: 0, nearestZombie: null }));

const THROWING_AT_RUNTIME = "function reflex(snap, mem) { if (snap.t > 0) throw new Error('breaks'); return null; }\nfunction dmn(snap, mem) { return null; }";

function rig(reflex?: ReflexRuntime) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: { renewMs: 40, ttlMs: 400, pendingMs: 600 }, onAskL2: (wake) => wakes.push(wake), log: (event, data) => logs.push({ event, data }), ...(reflex ? { reflex } : {}) });
  return { bridge, exec, wakes, logs };
}

describe("the engine driving the real executor", () => {
  test("bleeding with a dressing pre-empts a navigation step: the body shakes the hunters first, then dresses, and the model is woken with the wound", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.cerebellum.navMs = 3_000;
    // the wound and the hunter are already there when the plan starts: no live event is news, only the script has something to say
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(9, 5)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 30 } }, { id: "n2", action: { type: "sleep" } }] }));
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", source: "live", nodeId: "n1" });
    expect(wakes[0]!.note).toContain("反射先接管了身体（拉开距离）");
    await until(() => bridge.called("bandage").length > 0, 3_000, "the dressing");
    // the retreat came first, the hand was free when the dressing began (a timed action never runs under a held order), the wound is closed
    expect(adopted(bridge, "peel_retreat").length).toBeGreaterThan(0);
    expect(bridge.cerebellum.intent).toBeNull();
    expect(bridge.calls.map((call) => call.name).indexOf("ctlIntent")).toBeLessThan(bridge.calls.map((call) => call.name).indexOf("bandage"));
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 2_000, "the wound closed");
    expect(logs.some((entry) => entry.event === "reflex_override")).toBe(true);
    expect(exec.reflex.status().overrides).toBeGreaterThan(0);
  });

  test("zombies behind a wall are not a threat: nothing is pre-empted, nobody is woken, the plan runs to its end", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.isOutside = false;
    bridge.setZombies([hunter(1, 2.5, { visible: false, sameBuilding: false }), hunter(2, 2.8, { visible: false, sameBuilding: false })]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.45 } }] }));
    await until(() => exec.planView === null, 3_000, "the plan to end");
    expect(wakes).toHaveLength(0);
    expect(bridge.cerebellum.adopted).toHaveLength(0);
    expect(exec.reflex.status().overrides).toBe(0);
  });

  test("a plan step that already is what the script asked for is left alone (a dressing step under a bleeding script answer)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "bandage" } }, { id: "n2", action: { type: "sleep" } }] }));
    await until(() => bridge.called("bandage").length > 0, 2_000, "the plan's own dressing");
    await until(() => bridge.player.injuries.every((injury) => !injury.bleeding), 2_000, "the wound closed");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });

  test("the plan's own interactive dressing (tear a garment into rags through the game menu) is not cut by the script's bandage answer", async () => {
    const { bridge, exec, wakes, logs } = rig();
    const RIP = "ISInventoryPaneContextMenu.onRipClothing";
    bridge.inventoryItems = [dressing()];
    bridge.player.injuries = bleeding;
    bridge.interactMenus.set("item:91", [{ path: [1], label: "撕成碎布条", fn: RIP, class: "direct", available: true, reason: null, children: [] }]);
    bridge.interactQueues.set(RIP, { type: "ISRipClothing", ms: 400 });
    bridge.interactEffects.set(RIP, () => { bridge.player.injuries = []; });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "interact", target: { itemId: 91 }, path: [1], fn: RIP, label: "撕成碎布条" } }, { id: "n2", action: { type: "sleep" } }] }));
    await until(() => logs.some((entry) => entry.event === "plan_node_done" && entry.data?.id === "n2"), 3_000, "the second step");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
    expect(logs.find((entry) => entry.event === "plan_node_done" && entry.data?.id === "n1")?.data).toMatchObject({ event: "ok", source: "result" });
    expect(bridge.player.injuries.every((injury) => !injury.bleeding)).toBe(true);
  });

  test("isDressingStep: the bandage / rip menu entries and the rip recipe count, looting or eating does not", async () => {
    const { isDressingStep } = await import("../src/dag-executor");
    const interact = (fn: string, label?: string) => ({ type: "interact", target: { kind: "item", itemId: 1 }, path: [1], fn, ...(label !== undefined ? { label } : {}) }) as never;
    expect(isDressingStep(interact("ISInventoryPaneContextMenu.onRipClothing", "撕成碎布条"))).toBe(true);
    expect(isDressingStep(interact("ISHealthPanel.onApplyBandage"))).toBe(true);
    expect(isDressingStep(interact("X.unknown", "包扎左手"))).toBe(true);
    expect(isDressingStep(interact("X.unknown", "Rip clothing"))).toBe(true);
    expect(isDressingStep({ type: "craft", recipe: "RipClothing" } as never)).toBe(true);
    expect(isDressingStep(interact("ISInventoryPaneContextMenu.onEatItems", "吃"))).toBe(false);
    expect(isDressingStep(interact("ISInventoryPaneContextMenu.onGrabItems", "拿取绷带"))).toBe(false);
    expect(isDressingStep(interact("ISWorldObjectContextMenu.onTakeWater", "灌满水瓶"))).toBe(false);
    expect(isDressingStep({ type: "craft", recipe: "MakeSplint" } as never)).toBe(false);
    expect(isDressingStep({ type: "loot_nearby" })).toBe(false);
  });

  test("the idle spell outdoors: one long smooth leg along the most open heading, and the next leg keeps the heading (no short steps, no zig-zag)", async () => {
    const { bridge, exec } = rig();
    bridge.player.isOutside = true;
    bridge.cerebellum.sectorData = sectorsOf([15, 6, 5, 4, 4, 4, 4, 5]);
    exec.load(plan({ title: "走两步", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => adopted(bridge, "head").length >= 3, 6_000, "three legs");
    const legs = adopted(bridge, "head");
    expect(legs.every((order) => (order.anchor as { dir: string }).dir === "N")).toBe(true);
    for (const leg of legs) {
      const dist = (leg.anchor as { dist: number }).dist;
      expect(dist).toBeGreaterThanOrEqual(9);
      expect(dist).toBeLessThanOrEqual(12);
      expect((leg.params as { run?: boolean }).run).toBe(false);
    }
  });

  test("a switch between kinds of action gives the hand back first: a sit is stood up from when a hunter arrives and the fight begins", async () => {
    const { bridge, exec, wakes } = rig();
    arm(bridge);
    bridge.player.endurance = 0.2; // only a winded character sits
    exec.load(plan({ title: "歇", dmn: "sit_rest", default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => bridge.called("sitRest").length > 0, 2_000, "the sit");
    bridge.player.endurance = 1; // breath back: the fight is on
    bridge.setZombies([hunter(7, 1.2)]);
    await until(() => adopted(bridge, "clear_pocket").length > 0, 2_000, "the fight");
    expect(bridge.called("sitRest").some((call) => call.args === false)).toBe(true);
    expect(wakes.length).toBeGreaterThan(1);
  });

  test("hot swap while the executor runs: a new version commits, reload() is called, and the very next gap tick runs it (v1 steers, not v0)", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const { bridge, exec } = rig(runtime);
    bridge.player.isOutside = true;
    bridge.cerebellum.sectorData = sectorsOf([15, 15, 15, 15, 15, 15, 15, 15]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => adopted(bridge, "head").length > 0, 3_000, "v0's drift");
    expect(runtime.version).toBe(0);
    store.commitEvolved("function reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return { type: 'navigate', mode: 'head', dir: 'W', dist: 4, run: true }; }", { summary: "always west", generation: 2, gate: null });
    runtime.reload("evolved v1");
    await until(() => adopted(bridge, "head").some((order) => (order.anchor as { dir: string }).dir === "W" && (order.params as { run?: boolean }).run === true), 3_000, "v1's leg");
    expect(runtime.version).toBe(1);
  });

  test("the sandbox fuse during a live run: a script that starts failing is rolled back to v0 and the executor carries on with it", async () => {
    const store = ReflexStore.open(null);
    store.commitEvolved(THROWING_AT_RUNTIME, { summary: "breaks later", generation: 1, gate: null });
    const runtime = new ReflexRuntime({ store });
    const { bridge, exec, wakes } = rig(runtime);
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }, { id: "n2", action: { type: "sleep" } }] }));
    await until(() => runtime.version === 0, 2_000, "the fuse");
    expect(store.record(1)!.status).toBe("reverted");
    // v0 is in charge: a bleeding character with a dressing and nobody near is dressed
    bridge.player.injuries = bleeding;
    await until(() => wakes.length > 0, 1_500, "the wake");
    await until(() => bridge.called("bandage").length > 0, 2_000, "the dressing");
  });

  test("the silent script leaves the plan exactly to the plan's own rules (the 4 Hz layer is optional behaviour, not a requirement)", async () => {
    const { bridge, exec, wakes } = rig(silentReflex());
    bridge.inventoryItems = [dressing()];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.3 }, on: { bleeding: "ask_l2:stand_still" } }, { id: "n2", action: { type: "sleep" } }] }));
    await sleep(40);
    bridge.player.injuries = bleeding;
    bridge.setZombies([hunter(3, 5)]);
    await until(() => wakes.length > 0, 1_500, "the plan's own bleeding exit");
    await sleep(150);
    expect(bridge.called("bandage")).toHaveLength(0);
    expect(adopted(bridge, "peel_retreat")).toHaveLength(0);
  });
});

describe("the evolver: asynchronous, single flight, gated", () => {
  /** A scripted model: each call answers the next reply; `gate` lets a test hold the call open. */
  function fakeLlm(replies: string[]) {
    const requests: ReflexLlmRequest[] = [];
    let release: (() => void) | null = null;
    let holdFirst = false;
    const llm: ReflexLlm = async (request) => {
      requests.push(JSON.parse(JSON.stringify(request)));
      if (release === null && holdFirst) await new Promise<void>((resolve) => (release = resolve));
      const text = replies[Math.min(requests.length - 1, replies.length - 1)]!;
      return { text, usage: { input: 1_000, output: 500, cacheRead: 200 }, ms: 5 };
    };
    return { llm, requests, hold: () => (holdFirst = true), open: () => release?.() };
  }
  const reply = (code: string, summary = "遇到成群的怪更早拉开距离") => `摘要：${summary}\n\n\`\`\`js\n${code}\n\`\`\``;
  const GOOD = `${DEFAULT_SCRIPT_V0}\n// evolved: keeps v0's behaviour\n`;
  const input = { generation: 5, aliveMs: 180_000, cause: "倒下时 3 只僵尸在 4 格内（最近 1.1 米），身体 0%，流血 2 处", deathText: "代：第 5 代\n死因：被围住\nT-3.0s 身体 40% 流血 2 处 最近僵尸 1.1 米" };

  test("a good candidate on the first try: gated 12/12, committed as v1, hot-loaded, announced, logged; the main caller never waits for it", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const model = fakeLlm([reply(GOOD)]);
    model.hold();
    const adoptedEvents: Array<{ version: number; summary: string; generation: number }> = [];
    const usage: number[] = [];
    const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: model.llm, onAdopted: (event) => adoptedEvents.push(event), onUsage: (u) => usage.push(u.output) });
    const started = evolver.evolveAfterDeath(input);
    expect(evolver.evolving).toBe(true); // returned at once, the model call still open
    await sleep(5);
    expect(model.requests).toHaveLength(1);
    expect(runtime.version).toBe(0);
    // single flight: a second death while it runs is recorded as skipped, no second request
    const skipped = await evolver.evolveAfterDeath({ ...input, generation: 6 });
    expect(skipped).toMatchObject({ outcome: "skipped" });
    expect(model.requests).toHaveLength(1);
    model.open();
    const outcome = await started;
    expect(outcome).toMatchObject({ outcome: "adopted", version: 1, attempts: 1 });
    expect(outcome.gate!.ok).toBe(true);
    expect(evolver.evolving).toBe(false);
    expect(runtime.version).toBe(1);
    expect(store.activeVersion).toBe(1);
    expect(store.activeSource()).toBe(GOOD.trim() + "\n");
    expect(store.record(1)).toMatchObject({ summary: "遇到成群的怪更早拉开距离", generation: 5, gate: { publicPassed: 8, holdoutPassed: 4 } });
    expect(adoptedEvents).toEqual([{ version: 1, summary: "遇到成群的怪更早拉开距离", generation: 5 }]);
    expect(usage).toEqual([500]);
    expect(store.lastEvolution).toMatchObject({ outcome: "adopted", version: 1, generation: 5 });
    // the very next tick runs v1
    expect(runtime.tickReflex(calm()).version).toBe(1);
    // the request carried the real cause, the death report and the live script — and the contract, with the warning about over-fitting
    const first = model.requests[0]!;
    expect(first.system).toBe(EVOLVER_SYSTEM);
    expect(first.messages[0]!.content).toContain(input.cause);
    expect(first.messages[0]!.content).toContain("T-3.0s");
    expect(first.messages[0]!.content).toContain("function reflex(snap, mem)");
    expect(first.system).toContain("不要针对某个场景写死");
  });

  test("a candidate that fails public scenarios is sent back with a replay (at most two retries) and a fixed one is adopted on the way", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const model = fakeLlm([reply(SILENT_SCRIPT, "什么也不做"), reply(SILENT_SCRIPT, "还是什么也不做"), reply(GOOD, "第三次改好了")]);
    const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: model.llm });
    const outcome = await evolver.evolveAfterDeath(input);
    expect(outcome).toMatchObject({ outcome: "adopted", attempts: 3, version: 1, summary: "第三次改好了" });
    expect(model.requests).toHaveLength(3);
    const feedback = model.requests[1]!.messages.at(-1)!.content;
    expect(feedback).toContain("公开场景 S1");
    expect(feedback).toContain("回放：");
    expect(feedback).not.toMatch(/H[1-4]/);
    expect(model.requests[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("a candidate that is right on the public set but wrong in general: the model hears only the category, never the hidden scenario", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const overfit = DEFAULT_SCRIPT_V0.replace("if (snap.endurance < 0.25 && threats.length > 0 && near < 6) return peel(snap, mem, threats);", "");
    expect(overfit).not.toBe(DEFAULT_SCRIPT_V0); // the rule is really cut out (a replace that matched nothing would hand v0 back, 12/12)
    const model = fakeLlm([reply(overfit, "只对公开题有效"), reply(GOOD)]);
    const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: model.llm });
    const outcome = await evolver.evolveAfterDeath(input);
    expect(outcome).toMatchObject({ outcome: "adopted", attempts: 2 });
    const feedback = model.requests[1]!.messages.at(-1)!.content;
    expect(feedback).toMatch(/留出回归集未通过：第 \d+ 类泛化失稳/);
    expect(feedback).not.toContain("回放：");
    expect(feedback).not.toMatch(/H[1-4]/);
    expect(feedback).not.toContain("endurance 20%");
  });

  test("never passing the gate: the draft is discarded, the live version and active.js are untouched, the reason is on record", async () => {
    const dir = tmp();
    try {
      const store = ReflexStore.open(dir);
      const runtime = new ReflexRuntime({ store });
      const model = fakeLlm([reply(SILENT_SCRIPT)]);
      const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: model.llm });
      const outcome = await evolver.evolveAfterDeath(input);
      expect(outcome.outcome).toBe("discarded");
      expect(outcome.attempts).toBe(3);
      expect(outcome.reason).toContain("没有通过门禁");
      expect(model.requests).toHaveLength(3); // the first try + two retries, no more
      expect(runtime.version).toBe(0);
      expect(store.activeVersion).toBe(0);
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(existsSync(join(dir, "history", "v1.js"))).toBe(false);
      expect(store.lastEvolution).toMatchObject({ outcome: "discarded", attempts: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a model that errors out, answers with no code, or an evolver that is switched off, changes nothing", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const broken = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: async () => { throw new Error("HTTP 502"); } });
    expect(await broken.evolveAfterDeath(input)).toMatchObject({ outcome: "error" });
    expect(store.activeVersion).toBe(0);
    const prose = fakeLlm(["我觉得脚本很好，不用改。"]);
    const noCode = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: prose.llm });
    expect(await noCode.evolveAfterDeath(input)).toMatchObject({ outcome: "discarded", attempts: 3 });
    const never = fakeLlm([reply(GOOD)]);
    const off = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: never.llm, enabled: false });
    expect(await off.evolveAfterDeath(input)).toMatchObject({ outcome: "skipped" });
    expect(never.requests).toHaveLength(0);
    expect(off.isEnabled).toBe(false);
    const offline = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: null });
    expect(await offline.evolveAfterDeath(input)).toMatchObject({ outcome: "skipped" });
  });

  test("parseReply: the last fenced block that defines reflex, and the one-line summary", () => {
    const parsed = parseReply("摘要：先拉开再包扎\n```js\nvar a = 1;\n```\n再来一个\n```javascript\nfunction reflex(snap, mem) { return null; }\nfunction dmn() { return null; }\n```");
    expect(parsed.summary).toBe("先拉开再包扎");
    expect(parsed.code).toContain("function reflex");
    expect(parseReply("**摘要**：粗体的摘要\n```\nfunction reflex(){}\n```").summary).toBe("粗体的摘要");
    expect(parseReply("没有代码").code).toBeNull();
  });

  test("the prompt is built from the real death and the live script, without a word of the held-out set", () => {
    const prompt = evolutionPrompt(input, "function reflex(snap, mem) { return null; }", 3);
    expect(prompt).toContain("第 5 代（存活 180 秒");
    expect(prompt).toContain("v3");
    expect(prompt).not.toMatch(/H[1-4]/);
    expect(EVOLVER_SYSTEM).not.toMatch(/\bH[1-4]\b/);
  });
});

describe("the death flow: counted against the live version, rolled back on the second early death, written into the ledger and the stream", () => {
  test("evolve → live → two early deaths → back to the last known good one, with the ledger and the stream telling it", async () => {
    const clock = { now: 10_000_000 };
    const store = ReflexStore.open(null, () => clock.now);
    const runtime = new ReflexRuntime({ store, now: () => clock.now });
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(5);
    const model: ReflexLlm = async () => ({ text: `摘要：遇到成群的怪更早拉开距离\n\`\`\`js\n${DEFAULT_SCRIPT_V0}\n// v1\n\`\`\``, usage: { input: 1, output: 1, cacheRead: 0 }, ms: 1 });
    const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: model, now: () => clock.now, onAdopted: ({ version, summary, generation }) => ledger.addReflexEvent({ generation, kind: "adopted", version, summary }) });
    await evolver.evolveAfterDeath({ generation: 5, aliveMs: 60_000, cause: "围住", deathText: "x" });
    expect(runtime.version).toBe(1);
    expect(ledger.view().reflex).toBe("应急反应更新（第 5 代教训）：遇到成群的怪更早拉开距离");
    expect(JSON.parse(JSON.stringify(ledger.state)).reflex).toHaveLength(1);
    // v1 goes live; the next two lives end in three minutes each
    clock.now += 3 * 60_000;
    expect(runtime.recordDeath({ aliveMs: 3 * 60_000 }).rolledBack).toBeNull();
    clock.now += 3 * 60_000;
    const second = runtime.recordDeath({ aliveMs: 3 * 60_000 });
    expect(second.rolledBack).toMatchObject({ from: 1, to: 0 });
    expect(runtime.version).toBe(0); // the engine switched at once
    ledger.addReflexEvent({ generation: 7, kind: "rolled_back", version: 0, summary: "v1 → v0：连续 2 代在上线后 10 分钟内阵亡" });
    expect(ledger.view().reflex).toBe("应急反应已退回旧版：v1 → v0：连续 2 代在上线后 10 分钟内阵亡");
    // and the stream's evolution block carries the line
    const rig = makeRig();
    const { buildBroadcast } = await import("../src/broadcast");
    const view = buildBroadcast({
      status: rig.engine.status(),
      state: null,
      policy: rig.policy.get(),
      feed: [],
      explored: { list: () => [] },
      shift: rig.engine.shift.summary(),
      generation: { generation: 7, dead: false, countdownEndsAt: null, countdownRemainingSec: null, evolution: ledger.summary(), view: ledger.view() },
    });
    expect(view.evolution.reflex).toBe("应急反应已退回旧版：v1 → v0：连续 2 代在上线后 10 分钟内阵亡");
  });
});

describe("the control surface: status, GET /control/reflex, POST /control/reflex/rollback", () => {
  function controlRig(withSurface = true) {
    const rig = makeRig();
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const evolver = new ReflexEvolver({ store, runtime, minDeaths: 1, llm: null });
    const surface = new ReflexSurface(runtime, evolver);
    const brain = { status: () => ({}) as never, kick: () => undefined, requestCompactWhenSafe: () => ({}) as never };
    const handle = createControlHandler({ token: "tok", engine: rig.engine, brain, policy: rig.policy, events: rig.events, alerts: new AlertLog(), ...(withSurface ? { reflex: surface } : {}) });
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await handle(new Request(`http://x${path}`, { method, headers: { Authorization: "Bearer tok" }, body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: response.status, body: (await response.json()) as any };
    };
    return { call, store, runtime, rig };
  }

  test("/control/status carries reflex: version, source, summary, ticks, overrides, faults, evolving, reverted versions, the last evolution", async () => {
    const { call, runtime, store } = controlRig();
    runtime.tickReflex(calm({ bleeding: 1, hasBandage: true }));
    const { body } = await call("GET", "/control/status");
    expect(body.reflex).toMatchObject({ version: 0, activeSource: "builtin", ticks: 1, overrides: 1, faults: 0, evolving: false, revertedVersions: [], lastEvolution: null });
    expect(body.reflex.summary).toContain("出厂基线");
    store.recordEvolution({ at: "t", generation: 2, outcome: "discarded", version: null, summary: "", attempts: 3, reason: "x", gate: null, ms: 9 });
    expect((await call("GET", "/control/status")).body.reflex.lastEvolution).toMatchObject({ outcome: "discarded", generation: 2 });
  });

  test("GET /control/reflex: the live source (preview, or full with ?full=1), the version history with gate results, the live script gated right now", async () => {
    const { call, store, runtime } = controlRig();
    store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v1\n`, { summary: "改了一点", generation: 3, gate: { publicPassed: 8, publicTotal: 8, holdoutPassed: 4, holdoutTotal: 4, maxTickUs: 250 } });
    runtime.reload("test");
    const { status, body } = await call("GET", "/control/reflex");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, version: 1, activeSource: "evolved", lastGoodVersion: 0 });
    expect(body.source).toMatchObject({ version: 1 });
    expect(body.source.preview.length).toBeLessThanOrEqual(1_200);
    expect(body.source.full).toBeUndefined();
    expect(body.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[0, "good"], [1, "active"]]);
    expect(body.versions[1].gate).toMatchObject({ publicPassed: 8, holdoutPassed: 4 });
    expect(body.gate).toMatchObject({ ok: true, publicPassed: 8, holdoutPassed: 4 });
    expect(body.gate.scenarios).toHaveLength(12);
    const full = (await call("GET", "/control/reflex?full=1&gate=0")).body;
    expect(full.source.full).toContain("// v1");
    expect(full.gate).toBeNull();
  });

  test("POST /control/reflex/rollback puts the last good version back at once; on the factory version there is nothing to go back to (409)", async () => {
    const { call, store, runtime, rig } = controlRig();
    store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v1\n`, { summary: "改了一点", generation: 3, gate: null });
    runtime.reload("test");
    expect(runtime.version).toBe(1);
    const done = await call("POST", "/control/reflex/rollback", { reason: "看着不对" });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, rolledBack: { from: 1, to: 0, reason: "看着不对" }, reflex: { version: 0, revertedVersions: [1] } });
    expect(runtime.version).toBe(0);
    expect(rig.engine.feed.recent(5).some((item) => item.text.includes("应急反应已手动退回 v0"))).toBe(true);
    const again = await call("POST", "/control/reflex/rollback", {});
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("nothing_to_roll_back");
  });

  test("without a surface the two routes answer 501 and status says null; both still need the token", async () => {
    const { call } = controlRig(false);
    expect((await call("GET", "/control/reflex")).status).toBe(501);
    expect((await call("POST", "/control/reflex/rollback", {})).status).toBe(501);
    expect((await call("GET", "/control/status")).body.reflex).toBeNull();
    const rig = makeRig();
    const handle = createControlHandler({ token: "tok", engine: rig.engine, brain: { status: () => ({}) as never, kick: () => undefined, requestCompactWhenSafe: () => ({}) as never }, policy: rig.policy, events: rig.events, alerts: new AlertLog() });
    expect((await handle(new Request("http://x/control/reflex"))).status).toBe(401);
  });
});

describe("the idle script never takes the body from a reflex answer that is still under way (first real 4 Hz soak: 25 flips in 12 s, the spare weapon never in the hands)", () => {
  const driver = () => {
    const started: string[] = [];
    const aborted: string[] = [];
    let halts = 0;
    const prims: BodyPrimitives = {
      run: (action, source, signal) =>
        new Promise<boolean>((resolve) => {
          const name = `${source}:${actionKey(action)}`;
          started.push(name);
          signal.addEventListener("abort", () => {
            aborted.push(name);
            resolve(true);
          });
        }),
      haltQueue: async () => {
        halts += 1;
      },
      standStill: async () => undefined,
    };
    const abort = new AbortController();
    const clock = { now: () => Date.now(), sleep: async () => undefined };
    return { drv: new ReflexDriver(prims, clock as never, () => undefined, abort.signal), started, aborted, halts: () => halts, abort };
  };

  test("a dmn answer does not replace a live reflex answer (the swap is not cancelled and the game's queue is not stopped), a reflex answer still does", async () => {
    const { drv, started, aborted, halts, abort } = driver();
    await drv.apply({ type: "equip_spare" }, "reflex");
    await drv.apply({ type: "dmn_loot" }, "dmn");
    await drv.apply({ type: "navigate", mode: "head", dir: "N", dist: 3, run: false }, "dmn");
    // `idle` (the plan asks to stand still) is a dmn answer too: it must not cancel the swap either (second flip-flop of the same soak: equip_spare / idle, 17 flips in 8 s)
    await drv.apply({ type: "idle" }, "dmn");
    expect(started).toEqual(["reflex:" + actionKey({ type: "equip_spare" })]);
    expect(aborted).toHaveLength(0);
    expect(halts()).toBe(0);
    // reflex() itself can still change its mind: a bandage replaces the swap
    await drv.apply({ type: "bandage" }, "reflex");
    expect(started).toHaveLength(2);
    expect(aborted).toHaveLength(1);
    abort.abort();
  });

  test("dmn replaces dmn as before (idle included)", async () => {
    const { drv, started, aborted, abort } = driver();
    await drv.apply({ type: "dmn_loot" }, "dmn");
    await drv.apply({ type: "dmn_tidy" }, "dmn");
    expect(started).toHaveLength(2);
    expect(aborted).toHaveLength(1);
    await drv.apply({ type: "idle" }, "dmn");
    expect(aborted).toHaveLength(2);
    abort.abort();
  });

  test("on the executor: bare hands, a crowbar in the pack, a timed 400 ms equip (busy) while the thinking layer is still writing - the swap happens once, nothing cancels it", async () => {
    const { bridge, exec, logs } = rig();
    bridge.player.equippedWeapon = null;
    bridge.player.isOutside = false;
    bridge.equipMs = 400;
    bridge.inventoryItems = [item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } })];
    exec.load(plan({ title: "找点东西", dmn: "loot_more", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => bridge.player.equippedWeapon !== null, 2_500, "the crowbar in the hands");
    expect(bridge.called("equipWeapon")).toHaveLength(1);
    expect(logs.filter((entry) => entry.event === "reflex_action" && entry.data?.action === "equip_spare")).toHaveLength(1);
    await until(() => logs.some((entry) => entry.event === "plan_equip_verified"), 2_000, "the swap to be verified");
    expect(bridge.called("equipWeapon")).toHaveLength(1);
  });

  test("the same on the executor when the plan asks the body to stand still while thinking (dmn answers idle): one swap, no flips", async () => {
    const { bridge, exec, logs } = rig();
    bridge.player.equippedWeapon = null;
    bridge.player.isOutside = false;
    bridge.equipMs = 400;
    bridge.inventoryItems = [item(1, "Crowbar", "Crowbar", "Weapon", 1.5, { weapon: { maxDamage: 1.1, minDamage: 0.4, maxRange: 1.3, condition: 8, conditionMax: 10, twoHanded: false, ranged: false } })];
    exec.load(plan({ title: "站着等", dmn: "stand_still", nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x, y: HOME.y + 1 } }] }));
    await until(() => bridge.player.equippedWeapon !== null, 2_500, "the crowbar in the hands");
    await until(() => logs.some((entry) => entry.event === "plan_equip_verified"), 2_000, "the swap to be verified");
    expect(bridge.called("equipWeapon")).toHaveLength(1);
    expect(logs.filter((entry) => entry.event === "reflex_action" && entry.data?.action === "equip_spare")).toHaveLength(1);
  });
});