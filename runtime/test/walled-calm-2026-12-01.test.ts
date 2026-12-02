import { describe, expect, test } from "bun:test";
import type { CtlState, PlayerState } from "../src/bridge-types";
import { silentLog, type Clock } from "../src/infra";
import { CALM_COOLDOWN_MS, ReflexPilot } from "../src/reflex-script/pilot";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { buildSnapshot } from "../src/reflex-script/snapshot";
import { ReflexStore } from "../src/reflex-script/store";
import { isShutOut } from "../src/world";
import { snapshotOf } from "../src/live-monitor";
import { FakeBridge } from "./fake-bridge";
import { scriptedReflex } from "./reflex-helpers";

const ctx = { kind: "navigate" as const, stance: "go_home", target: "home", dmnHint: "" };
const planCtx = { kind: "waiting_plan" as const, stance: "", target: "", dmnHint: "" };

async function stateWith(zombies: Array<Record<string, unknown>>, over: Partial<PlayerState> = {}): Promise<PlayerState> {
  const bridge = new FakeBridge({ multiplayer: false });
  const base = await bridge.state();
  return { ...base, isOutside: false, z: 0, nearestZombies: zombies.map((z) => ({ x: base.x + (z.distance as number), y: base.y, floor: 0, targetsPlayer: true, ...z })) as PlayerState["nearestZombies"], ...over };
}

const pocket = (over: Partial<CtlState["pocket"]> = {}): CtlState["pocket"] => ({ tracked: 0, standing: 0, prone: 0, walled: 0, live: 0, active: 0, nearestStanding: null, zombies: [], ...over });
const withPocket = async (p: CtlState["pocket"]): Promise<CtlState> => ({ ...(await new FakeBridge({ multiplayer: false }).ctlState()), pocket: p });
const snapOf = (state: PlayerState, ctl: CtlState | null) => buildSnapshot({ now: 1, state, ctl, sectors: null, plan: planCtx, hasBandage: false, hasSpareWeapon: true });
const v0 = () => new ReflexRuntime({ store: ReflexStore.open(null) });

describe("same-building zombie behind an inner wall / shut inner door", () => {
  const sealed = { id: 7, distance: 3.09, visible: false, meleeReachable: false, sameBuilding: true, targetsPlayer: true };

  test("buildSnapshot marks it walled, and v0 does not pre-empt for it", async () => {
    const snap = snapOf(await stateWith([sealed]), null);
    expect(snap.zombies[0]?.walled).toBe(true);
    expect(snap.zombiesReachable).toBe(0);
    expect(v0().tickReflex(snap).action?.type === "combat").toBe(false);
  });

  test("a v5-style urgentThreat (reachable > 0, nearest < 4) no longer fires", async () => {
    const urgent = scriptedReflex(`function reflex(snap, mem) { if (snap.zombiesReachable > 0 && snap.nearestAnyDist < 4) return { type: "combat", stance: "clear_pocket" }; return null; }\nfunction dmn(snap, mem) { return null; }\n`);
    expect(urgent.tickReflex(snapOf(await stateWith([sealed]), null)).action).toBeNull();
    // a visible, reachable one at the same distance still fires
    const open = snapOf(await stateWith([{ ...sealed, visible: true, meleeReachable: true }]), null);
    expect(urgent.tickReflex(open).action).toMatchObject({ type: "combat", stance: "clear_pocket" });
  });

  test("isShutOut / live-monitor ignore it indoors, but not a reachable one", async () => {
    const state = await stateWith([sealed]);
    expect(isShutOut(state, state.nearestZombies[0]!)).toBe(true);
    expect(snapshotOf(state).chasingIds.size).toBe(0);
    const open = await stateWith([{ ...sealed, visible: true, meleeReachable: true }]);
    expect(snapshotOf(open).chasingIds.size).toBe(1);
  });
});

describe("a stale or cross-field pocket never marks a live zombie as walled", () => {
  const open = { id: 3, distance: 3, visible: true, meleeReachable: true, sameBuilding: true, targetsPlayer: true };

  test("pocket { tracked: 0, walled: 1, zombies: [] } left over from the last life does not blind the reflex", async () => {
    const state = await stateWith([open]);
    const snap = snapOf(state, await withPocket(pocket({ walled: 1, zombies: [] })));
    expect(snap.zombies[0]?.walled).toBe(false);
    expect(snap.zombiesReachable).toBe(1);
    expect(snap.nearestAnyDist).toBe(3);
  });

  test("pocket ids from another field (zombieId vs getID) never line up, so a mismatched list changes nothing", async () => {
    const state = await stateWith([open]);
    const foreign = await withPocket(pocket({ walled: 1, tracked: 1, standing: 1, zombies: [{ id: 300000003, x: 0, y: 0, dist: 3, prone: false }] }));
    const snap = snapOf(state, foreign);
    expect(snap.zombies[0]?.walled).toBe(false);
    expect(snap.zombiesReachable).toBe(1);
  });

  test("a 4 Hz script still reacts to it: no walled verdict, the pocket is untouched by the snapshot", async () => {
    const state = await stateWith([open]);
    const stale = await withPocket(pocket({ walled: 1, zombies: [] }));
    const guard = scriptedReflex(`function reflex(snap, mem) {\n  if (snap.zombiesReachable > 0) return { type: "combat", stance: "clear_pocket" };\n  return null;\n}\nfunction dmn(snap, mem) { return null; }\n`);
    expect(guard.tickReflex(snapOf(state, stale)).action).toMatchObject({ type: "combat", stance: "clear_pocket" });
    expect(stale.pocket?.walled).toBe(1); // the snapshot only reads it
  });
});

describe("the calm cool-down against a script that insists on clear_pocket", () => {
  async function rig() {
    let now = 10_000;
    const clock: Clock = { now: () => now, sleep: async () => undefined };
    const bridge = new FakeBridge({ multiplayer: false });
    let tracked = 0;
    const real = bridge.ctlState.bind(bridge);
    bridge.ctlState = async () => ({ ...(await real()), pocket: pocket({ tracked }) });
    const stubborn = scriptedReflex(`function reflex(snap, mem) { return { type: "combat", stance: "clear_pocket" }; }\nfunction dmn(snap, mem) { return null; }\n`);
    const pilot = new ReflexPilot({ bridge, clock, log: silentLog, runtime: stubborn, pollMs: 5, prims: { run: async () => true, haltQueue: async () => undefined, standStill: async () => undefined } });
    const state = await bridge.state();
    return { pilot, state, advance: (ms: number) => (now += ms), setTracked: (n: number) => (tracked = n) };
  }

  test("after a calm clear_pocket the guard stays silent for the cool-down, then asks again", async () => {
    const { pilot, state, advance } = await rig();
    expect((await pilot.guard(ctx, state))?.action).toMatchObject({ type: "combat", stance: "clear_pocket" });
    pilot.noteClearPocketCalm();
    for (let i = 0; i < 10; i++) {
      advance(250);
      expect(await pilot.guard(ctx, state)).toBeNull(); // go_home / door / loot_nearby are left to run
    }
    advance(CALM_COOLDOWN_MS);
    expect((await pilot.guard(ctx, state))?.action).toMatchObject({ type: "combat", stance: "clear_pocket" });
  });

  test("a zombie in the bridge's pocket (tracked > 0) lifts the cool-down at once", async () => {
    const { pilot, state, advance, setTracked } = await rig();
    pilot.noteClearPocketCalm();
    advance(250);
    expect(await pilot.guard(ctx, state)).toBeNull();
    setTracked(1);
    expect((await pilot.guard(ctx, state))?.action).toMatchObject({ type: "combat", stance: "clear_pocket" });
    setTracked(0);
    expect((await pilot.guard(ctx, state))?.action).toMatchObject({ type: "combat", stance: "clear_pocket" }); // the hold is gone, not just paused
  });
});
