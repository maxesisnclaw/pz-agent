/**
 * The four hardships soak-v2 (70 min, bridge 0.7.0) showed live, as far as the runtime side owns them:
 *  - hardship 3: a fight order never ends while a zombie behind a wall or one that just stands there is "in the pocket"
 *    (45 s of weapon-up at a wall twice); the bridge now leaves walled-off zombies out of the pocket and reports `walled` / `active`,
 *    and the body ends the order on them;
 *  - hardship 1: the trapped-indoors fuse reaches the plan as its own words;
 *  - the thinking gap's retreat and the menu prefetch are not kept going by a zombie pounding at the wall outside.
 * (The bridge-side rules — shove in bite range, the way out of a house, the harvest of the fallen, the calendar day — are in
 * bridge/test.ps1; the real-game runs are in logs/verify-fixes.)
 */
import { describe, expect, test } from "bun:test";
import type { PlayerState, ZombieSighting } from "../src/bridge-types";
import { BodyLink, fuseKindOf } from "../src/body";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { emptySnapshot, snapshotOf } from "../src/live-monitor";
import { compilePlan } from "../src/plan-dag";
import { prefetchVerdict } from "../src/situation";
import { huntersWithin, isShutOut } from "../src/world";
import { FakeBridge, HOME } from "./fake-bridge";
import { until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};
const TIMING = { renewMs: 40, ttlMs: 400, pollMs: 5, pendingMs: 500, calmMs: 60, emptyMs: 40, idleMs: 120 };

function rig() {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const kills: string[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, body: TIMING, onAskL2: (wake) => wakes.push(wake), onKill: (kind) => kills.push(kind) });
  return { bridge, exec, wakes, kills };
}
const settled = (exec: DagExecutor): boolean => !!exec.planView && exec.planView.nodes.every((node) => node.state === "done" || node.state === "skipped");
/** A zombie outside the wall of the house the character is in: no line to it, not in its building (what `/state` says of it). */
const outsideTheWall = (id: number, distance: number, extra: Partial<ZombieSighting> = {}): Partial<ZombieSighting> => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: false, visible: false, sameBuilding: false, ...extra });
const fight = plan({ title: "清掉", nodes: [{ id: "n1", label: "清掉", action: { type: "combat", stance: "clear_pocket" } }] });

describe("hardship 3: a fight order does not stand at a wall", () => {
  test("only zombies shut out by a wall: the order is finished at once, as a success, without a blocked event for the thinking layer", async () => {
    const { bridge, exec, wakes, kills } = rig();
    bridge.player.isOutside = false;
    bridge.setZombies([outsideTheWall(1, 3), outsideTheWall(2, 3.6)] as ZombieSighting[]);
    exec.load(fight);
    const started = Date.now();
    await until(() => settled(exec), 3_000, "the fight step to end");
    // soak-v2: 45.1 s of weapon-up at the wall (swingF=0, stepF=0, retreatF=0) and a `no kill` timeout
    expect(Date.now() - started).toBeLessThan(2_000);
    // the only wake is the ordinary "the plan is done, what next" one: no `blocked` / `no_target` event for the thinking layer to untangle
    expect(wakes.map((wake) => wake.event)).toEqual(["ok"]);
    expect(kills).toHaveLength(0);
    expect(bridge.cerebellum.releases).toContain("fight_done");
  });

  test("the pocket the bridge reports leaves the walled-off ones out and counts them", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.isOutside = false;
    bridge.setZombies([outsideTheWall(1, 3), outsideTheWall(2, 5), { id: 3, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, meleeReachable: false, visible: true, sameBuilding: true }] as ZombieSighting[]);
    const state = await bridge.ctlState();
    expect(state.pocket).toMatchObject({ tracked: 1, standing: 1, walled: 2, live: 1, active: 1 });
  });

  test("zombies that only stand there (not close, not coming) end the order after the idle time instead of the 45 s deadline", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.player.isOutside = false;
    // in sight, five and seven tiles off, not hunting: nothing for a fight to do, nothing that will come
    bridge.setZombies([{ id: 1, distance: 5, x: HOME.x + 5, y: HOME.y, targetsPlayer: false, meleeReachable: false, visible: true, sameBuilding: true }, { id: 2, distance: 7, x: HOME.x + 7, y: HOME.y, targetsPlayer: false, meleeReachable: false, visible: true, sameBuilding: true }] as ZombieSighting[]);
    const link = new BodyLink(bridge, { timing: TIMING });
    const started = Date.now();
    const end = await link.run({ kind: "combat", stance: "clear_pocket" }, new AbortController().signal, { calmMs: TIMING.calmMs, emptyMs: TIMING.emptyMs, idleMs: TIMING.idleMs, deadlineMs: 5_000 });
    expect(end.kind).toBe("calm");
    expect(end.kind === "calm" && end).toMatchObject({ sawZombies: true, idle: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    await link.release("test_done");
  });

  test("a real fight is not cut short by the idle rule: a hunter is fought and finished, the order ends as an ordinary calm", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.setZombies([{ id: 1, distance: 3, x: HOME.x + 3, y: HOME.y, targetsPlayer: true, meleeReachable: false, visible: true, sameBuilding: true }] as ZombieSighting[]);
    const link = new BodyLink(bridge, { timing: TIMING });
    const end = await link.run({ kind: "combat", stance: "clear_pocket" }, new AbortController().signal, { calmMs: TIMING.calmMs, emptyMs: TIMING.emptyMs, idleMs: TIMING.idleMs, deadlineMs: 3_000 });
    expect(end.kind).toBe("calm");
    expect(end.kind === "calm" && end).toMatchObject({ sawZombies: true, idle: false });
    expect(bridge.zombieKills).toBe(1);
    await link.release("test_done");
  });
});

describe("hardship 1: trapped indoors reaches the plan in its own words", () => {
  test("the bridge's trapped_indoors fuse is its own kind, and the step ends as a blocked event that says what happened", async () => {
    expect(fuseKindOf("trapped_indoors")).toBe("trapped");
    expect(fuseKindOf("retreat_blocked")).toBe("blocked");
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([{ id: 1, distance: 1.1, x: HOME.x + 1.1, y: HOME.y, targetsPlayer: true, meleeReachable: true }]);
    exec.load(plan({ title: "撤", default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "撤出去", action: { type: "combat", stance: "peel_retreat" } }] }));
    await until(() => bridge.cerebellum.adopted.some((order) => order.stance === "peel_retreat"), 2_000, "the retreat order");
    bridge.cerebellum.triggerFuse("trapped_indoors");
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("堵");
  });
});

describe("a zombie pounding at the wall outside is not a hunter of the character inside", () => {
  const inside = { isOutside: false, z: 0 };
  const pounding = outsideTheWall(7, 2.5) as ZombieSighting;
  const comingIn = { id: 8, distance: 2.5, x: HOME.x, y: HOME.y, floor: 0, targetsPlayer: true, meleeReachable: false, visible: true, sameBuilding: true, knockedDown: false } as ZombieSighting;
  const withFloor = (zombie: ZombieSighting): ZombieSighting => ({ ...zombie, floor: 0, knockedDown: false }) as ZombieSighting;

  test("isShutOut: indoors, outside the building, no line — hunting or not; outdoors or in the same building it never applies", () => {
    expect(isShutOut(inside, withFloor(pounding))).toBe(true);
    expect(isShutOut(inside, withFloor({ ...pounding, targetsPlayer: false } as ZombieSighting))).toBe(true);
    expect(isShutOut({ isOutside: true }, withFloor(pounding))).toBe(false);
    expect(isShutOut(inside, comingIn)).toBe(false);
    expect(isShutOut(inside, withFloor({ ...pounding, visible: true } as ZombieSighting))).toBe(false);
    expect(isShutOut(inside, withFloor({ ...pounding, sameBuilding: undefined, meleeReachable: undefined } as ZombieSighting))).toBe(false); // an old bridge without the flags: never assumed
    expect(isShutOut(inside, withFloor({ ...pounding, sameBuilding: true } as ZombieSighting))).toBe(true); // same building, no line and no melee reach: an inner wall / shut inner door
  });

  test("huntersWithin (what the thinking gap's retreat loop asks) skips the one at the wall and keeps the one inside", () => {
    const state = { ...inside, nearestZombies: [withFloor(pounding), comingIn] };
    expect(huntersWithin(state, 9).map((zombie) => zombie.id)).toEqual([8]);
    expect(huntersWithin({ ...inside, nearestZombies: [withFloor(pounding)] }, 9)).toEqual([]);
  });

  test("the live picture neither sees nor counts it as chasing (no spotted / zombie_unaware wake for the wall)", () => {
    const state = { ...inside, nearestZombies: [withFloor(pounding)], injuries: [], endurance: 1 } as unknown as PlayerState;
    const snap = snapshotOf(state);
    expect([...snap.chasingIds, ...snap.seenIds]).toEqual([]);
    expect(snap).toMatchObject({ pairIds: emptySnapshot().pairIds, touchIds: emptySnapshot().touchIds });
    const outdoors = snapshotOf({ ...state, isOutside: true } as PlayerState);
    expect([...outdoors.chasingIds]).toEqual([7]);
  });

  test("the menu prefetch is not skipped as 'combat' for it, but still is for one that can come in", () => {
    const state = { ...inside, isOutside: false } as unknown as PlayerState;
    expect(prefetchVerdict(state, [withFloor(pounding)], true)).toBeNull();
    expect(prefetchVerdict(state, [comingIn], true)).toBe("combat");
  });
});
