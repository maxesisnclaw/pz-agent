import { describe, expect, test } from "bun:test";
import { BridgeClient } from "../src/bridge-client";
import type { BuildingEntry, ZombieSighting } from "../src/bridge-types";
import { BodyLink, fuseKindOf } from "../src/body";
import { DagExecutor, type PlanWake } from "../src/dag-executor";
import { MapLedger } from "../src/map-ledger";
import { compilePlan } from "../src/plan-dag";
import type { Safehouse } from "../src/policy";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { FakeCerebellum } from "./fake-cerebellum";
import { sleep, until } from "./harness";
import type { ReflexRuntime } from "../src/reflex-script/runtime";
import { scriptedReflex, silentReflex } from "./reflex-helpers";

const plan = (raw: unknown, context?: Parameters<typeof compilePlan>[1]) => {
  const result = compilePlan(raw, context);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

/** A short lease so a test can watch several renewals go by in a fraction of a second. */
const TIMING = { renewMs: 40, ttlMs: 400, pendingMs: 500, calmMs: 60, emptyMs: 40 };

function rig(extra: { safehouse?: Safehouse | null; ledger?: MapLedger; reflex?: ReflexRuntime } = {}) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const kills: string[] = [];
  const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exec = new DagExecutor({
    bridge,
    pollMs: 5,
    body: TIMING,
    onAskL2: (wake) => wakes.push(wake),
    onKill: (kind) => kills.push(kind),
    log: (event, data) => logs.push({ event, data }),
    ...(extra.safehouse !== undefined ? { safehouse: () => extra.safehouse ?? null } : {}),
    ...(extra.ledger ? { ledger: extra.ledger } : {}),
    ...(extra.reflex ? { reflex: extra.reflex } : {}),
  });
  return { bridge, exec, wakes, kills, logs };
}

const adopted = (bridge: FakeBridge, stance?: string) => bridge.cerebellum.adopted.filter((order) => stance === undefined || order.stance === stance);
const settled = (exec: DagExecutor): boolean => !exec.planView || exec.planView.nodes.every((node) => node.state === "done" || node.state === "skipped");
const hunter = (id: number, distance: number, extra: Partial<ZombieSighting> = {}) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true, meleeReachable: true, ...extra });

const building = (id: string, extra: Partial<BuildingEntry> = {}, entrances = { doors: 2, doorsUnlocked: 1, windows: 1, windowsClimbable: 1, list: [] as never[] }): BuildingEntry =>
  ({ buildingId: Number(id), defId: Number(id), buildingDefId: id, residential: true, loaded: true, playerInside: false, roomTypes: {}, minX: 130, maxX: 140, minY: 95, maxY: 105, centerX: 135, centerY: 100, distance: 0, distanceToCenter: 0, zombiesInside: 0, zombiesAround6: 0, entrances, ...extra }) as unknown as BuildingEntry;

// ---- 1. the bridge 0.7.0 client contract -----------------------------------------------------------------------------

describe("bridge 0.7.0 client: /ctl/*, /topology, /sectors, /fences, /debug/perf", () => {
  function recorder() {
    const sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const client = new BridgeClient({
      baseUrl: "http://bridge.test",
      fetchImpl: (async (url: string, init?: { method?: string; body?: string }) => {
        sent.push({ method: init?.method ?? "GET", url: url.replace("http://bridge.test", ""), body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null });
        return new Response(JSON.stringify({ ok: true, seq: 1, accepted: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    return { client, sent };
  }

  test("ctlIntent posts the immutable order as written; ctlRelease carries the reason; ctlState is a plain read", async () => {
    const { client, sent } = recorder();
    await client.ctlIntent({ kind: "navigate", stance: "enter_building", anchor: { buildingDefId: "4151" }, params: { allowWindow: true }, ttlMs: 12_000 });
    await client.ctlIntent({ kind: "combat", stance: "lure_to_fence", anchor: { x: 2150, y: 6088, side: "N", stand: "S1" } });
    await client.ctlRelease("fight_done");
    await client.ctlRelease();
    await client.ctlState();
    expect(sent).toEqual([
      { method: "POST", url: "/ctl/intent", body: { kind: "navigate", stance: "enter_building", anchor: { buildingDefId: "4151" }, params: { allowWindow: true }, ttlMs: 12_000 } },
      { method: "POST", url: "/ctl/intent", body: { kind: "combat", stance: "lure_to_fence", anchor: { x: 2150, y: 6088, side: "N", stand: "S1" } } },
      { method: "POST", url: "/ctl/release", body: { reason: "fight_done" } },
      { method: "POST", url: "/ctl/release", body: { reason: "release_requested" } },
      { method: "GET", url: "/ctl/state", body: null },
    ]);
  });

  test("the three space reports and the perf read use the bridge's own parameter names and ranges", async () => {
    const { client, sent } = recorder();
    await client.topology();
    await client.topology(99);
    await client.topology(1);
    await client.sectors();
    await client.sectors(100);
    await client.fences();
    await client.fences(1);
    await client.debugPerf();
    expect(sent.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET /topology?radius=20",
      "GET /topology?radius=45",
      "GET /topology?radius=4",
      "GET /sectors?range=20",
      "GET /sectors?range=40",
      "GET /fences?radius=16",
      "GET /fences?radius=2",
      "GET /debug/perf",
    ]);
  });
});

// ---- 2. the lease ------------------------------------------------------------------------------------------------------

describe("the lease: a renewed 12 s order keeps the body on a navigation or a fight", () => {
  test("the production timing is a 12 s lease renewed every 4 s and read every 250 ms", async () => {
    const { DEFAULT_BODY_TIMING } = await import("../src/body");
    expect(DEFAULT_BODY_TIMING).toMatchObject({ ttlMs: 12_000, renewMs: 4_000, pollMs: 250, pendingMs: 4_000 });
    // every order goes out with that lease, whatever the caller wrote
    const bridge = new FakeBridge({ multiplayer: false });
    const link = new BodyLink(bridge);
    const stop = new AbortController();
    const running = link.run({ kind: "navigate", stance: "head", anchor: { dir: "N", dist: 6 } }, stop.signal).catch(() => undefined);
    await until(() => bridge.called("ctlIntent").length > 0, 1_000, "the order");
    expect((bridge.called("ctlIntent")[0]!.args as { ttlMs: number }).ttlMs).toBe(12_000);
    stop.abort();
    await running;
  });

  test("a long navigation is renewed again and again with the very same body (no new order, no lease_expired)", async () => {
    const { bridge, exec } = rig();
    bridge.cerebellum.navMs = 900; // far longer than one lease (400 ms)
    exec.load(plan({ nodes: [{ action: { type: "move_to", x: HOME.x + 12, y: HOME.y } }] }));
    await until(() => settled(exec), 4_000, "the walk");
    const posts = bridge.cerebellum.posts.filter((post) => post.stance === "goto"); // the default-mode walk after the plan is another order
    expect(posts.length).toBeGreaterThanOrEqual(5); // 900 ms at a 40 ms renewal
    const first = JSON.stringify({ ...posts[0], ttlMs: undefined });
    expect(posts.every((post) => JSON.stringify({ ...post, ttlMs: undefined }) === first)).toBe(true);
    expect(posts.every((post) => post.ttlMs === TIMING.ttlMs)).toBe(true);
    expect(adopted(bridge, "goto")).toHaveLength(1); // renewals keep the running state machine
    expect(bridge.player.x).toBe(HOME.x + 12);
    expect(bridge.cerebellum.eventTypes()).not.toContain("lease_expired");
  });

  test("an order that is not renewed is dropped by the bridge when its lease runs out (what the renewal is for)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    await bridge.ctlIntent({ kind: "combat", stance: "clear_pocket", ttlMs: 100 });
    await until(async () => (await bridge.ctlState()).intent !== null, 500, "the adoption");
    await until(async () => (await bridge.ctlState()).intent === null, 1_000, "the lease to run out");
    expect((await bridge.ctlState()).lastRelease.reason).toBe("lease_expired");
  });

  test("a body that is not adopted (a paused game) ends as a plain-words block, not a hang", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.adoptDelayMs = 5_000;
    exec.load(plan({ nodes: [{ id: "n1", label: "走过去", action: { type: "head", direction: "N" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked", nodeId: "n1" });
    expect(wakes[0]!.note).toContain("小脑没接这一单");
    expect(wakes[0]!.note).not.toMatch(/not_adopted/);
  });

  test("a faulted component answers 409 and the step says so in words", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.faulted = true;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("小脑组件出错退出了");
  });

  test("fuseKindOf names the bridge's fuse reasons", () => {
    expect(fuseKindOf("stamina")).toBe("stamina");
    expect(fuseKindOf("bleeding")).toBe("bleeding");
    expect(fuseKindOf("too_many:4")).toBe("crowd");
    expect(fuseKindOf("retreat_blocked")).toBe("blocked");
  });
});

// ---- 3. semantic navigation ----------------------------------------------------------------------------------------------

describe("semantic navigation: every verb is a navigate order to the cerebellum, never the old blind walk", () => {
  test("enter_building: the building def id and allowWindow go in as written, the character ends inside, the ledger records the visit", async () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    const { bridge, exec, wakes } = rig({ ledger });
    bridge.player.isOutside = true;
    bridge.player.buildingDefId = null;
    bridge.buildingList = [building("4151")];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "4151", allowWindow: true } }] }));
    await until(() => settled(exec), 3_000, "the walk in");
    const order = adopted(bridge, "enter_building")[0]!;
    expect(order).toMatchObject({ kind: "navigate", anchor: { buildingDefId: "4151" }, params: { allowWindow: true } });
    expect(bridge.called("walkTo")).toHaveLength(0);
    expect(bridge.player.isOutside).toBe(false);
    expect(bridge.player.buildingDefId as string | null).toBe("4151");
    expect(wakes[0]!.event).toBe("ok");
    expect(ledger.get("4151")).toMatchObject({ visits: 1 });
  });

  test("enter_building into a house with no way in: blocked with the plain reason, and the ledger marks it 全锁", async () => {
    const ledger = new MapLedger({ file: null, generation: () => 1 });
    const { bridge, exec, wakes } = rig({ ledger });
    bridge.player.isOutside = true;
    bridge.player.buildingDefId = null;
    bridge.buildingList = [building("77", {}, { doors: 2, doorsUnlocked: 0, windows: 1, windowsClimbable: 0, list: [] })];
    exec.load(plan({ nodes: [{ id: "n1", label: "进屋", action: { type: "enter_building", buildingDefId: "77" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked", nodeId: "n1" });
    expect(wakes[0]!.note).toContain("没有真正能进的门");
    expect(wakes[0]!.note).toContain("全锁");
    expect(wakes[0]!.note).not.toMatch(/no_entrance/);
    expect(ledger.tag("77")).toBe("全锁");
    expect(bridge.player.isOutside).toBe(true); // nothing was climbed, nothing was broken
    expect(bridge.called("climbWindow")).toHaveLength(0);
  });

  test("a house whose only way in is a window is entered with allowWindow and refused without it", async () => {
    const windowOnly = building("78", {}, { doors: 1, doorsUnlocked: 0, windows: 1, windowsClimbable: 1, list: [] });
    const without = rig();
    without.bridge.player.isOutside = true;
    without.bridge.buildingList = [windowOnly];
    without.exec.load(plan({ nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "78" } }] }));
    await until(() => without.wakes.length > 0, 3_000, "the refusal");
    expect(without.wakes[0]).toMatchObject({ event: "blocked" });

    const withWindow = rig();
    withWindow.bridge.player.isOutside = true;
    withWindow.bridge.buildingList = [windowOnly];
    withWindow.exec.load(plan({ nodes: [{ id: "n1", action: { type: "enter_building", buildingDefId: "78", allowWindow: true } }] }));
    await until(() => withWindow.wakes.length > 0, 3_000, "the entry");
    expect(withWindow.wakes[0]).toMatchObject({ event: "ok" });
    expect(withWindow.bridge.player.isOutside).toBe(false);
  });

  test("go_room names the room (and the building when the character is outside); outdoors without a building it is refused up front", async () => {
    const inside = rig();
    inside.bridge.player.buildingDefId = "4151";
    inside.exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_room", room: "kitchen" } }] }));
    await until(() => settled(inside.exec), 3_000, "the walk to the room");
    expect(adopted(inside.bridge, "go_room")[0]).toMatchObject({ kind: "navigate", anchor: { roomName: "kitchen" } });

    const named = rig();
    named.bridge.player.isOutside = true;
    named.bridge.player.buildingDefId = null;
    named.exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_room", room: "bedroom", buildingDefId: "4151" } }] }));
    await until(() => settled(named.exec), 3_000, "the walk");
    expect(adopted(named.bridge, "go_room")[0]!.anchor).toEqual({ roomName: "bedroom", buildingDefId: "4151" });

    const outside = rig();
    outside.bridge.player.isOutside = true;
    outside.bridge.player.buildingDefId = null;
    outside.exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_room", room: "kitchen" } }] }));
    await until(() => outside.wakes.length > 0, 2_000, "the refusal");
    expect(outside.wakes[0]!.note).toContain("buildingDefId");
    expect(adopted(outside.bridge, "go_room")).toHaveLength(0);
  });

  test("go_home: into the safehouse building through the cerebellum, then to the spot the owner marked — no coordinate steps from the model", async () => {
    const home: Safehouse = { name: "家", x: 140, y: 100, z: 0, radius: 6, buildingId: 9, buildingDefId: "4151" };
    const { bridge, exec, wakes } = rig({ safehouse: home });
    bridge.player.isOutside = true;
    bridge.player.buildingDefId = null;
    bridge.player.x = 110;
    bridge.player.y = 100;
    bridge.buildingList = [building("4151", { centerX: 135, centerY: 100 })];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_home" } }] }));
    await until(() => wakes.length > 0, 3_000, "the arrival");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(adopted(bridge).map((order) => order.stance).slice(0, 2)).toEqual(["enter_building", "goto"]);
    expect(adopted(bridge, "goto")[0]!.anchor).toEqual({ x: 140, y: 100 });
    expect(bridge.player.isOutside).toBe(false);
    expect(bridge.called("walkTo")).toHaveLength(0);
  });

  test("go_home with the door locked from outside tries once through a window; with no safehouse it says so", async () => {
    const home: Safehouse = { name: "家", x: 135, y: 100, z: 0, radius: 6, buildingId: 9, buildingDefId: "4151" };
    const locked = rig({ safehouse: home });
    locked.bridge.player.isOutside = true;
    locked.bridge.player.buildingDefId = null;
    locked.bridge.buildingList = [building("4151", {}, { doors: 1, doorsUnlocked: 0, windows: 1, windowsClimbable: 1, list: [] })];
    locked.exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_home" } }] }));
    await until(() => locked.wakes.length > 0, 3_000, "home");
    expect(locked.wakes[0]).toMatchObject({ event: "ok" });
    expect(adopted(locked.bridge, "enter_building").map((order) => (order.params as { allowWindow?: boolean }).allowWindow ?? false)).toEqual([false, true]);

    const none = rig({ safehouse: null });
    none.exec.load(plan({ nodes: [{ id: "n1", action: { type: "go_home" } }] }));
    await until(() => none.wakes.length > 0, 2_000, "the refusal");
    expect(none.wakes[0]!.note).toContain("还没登记安全屋");
  });

  test("approach resolves a container, a door, a bed, a fixture or a point to the real square and asks for a standoff of one", async () => {
    const { bridge, exec } = rig();
    bridge.containerList = [container("obj:2150,6088,0:1:0", "crate", 2150, 6088, 50)];
    bridge.doorList = [door("door:front", "door", 103, 99)];
    bridge.addBed("bed:a", "goodBed", 104, 101);
    bridge.fixtureList = [{ kind: "stove", name: "炉灶", x: 105, y: 102, z: 0, distance: 0, state: "关着" }];
    bridge.player.x = 2150;
    bridge.player.y = 6086;
    const targets = [
      { kind: "container", key: "obj:2150,6088,0:1:0", at: { x: 2150, y: 6088 } },
      { kind: "door", key: "door:front", at: { x: 103, y: 99 } },
      { kind: "bed", key: "bed:a", at: { x: 104, y: 101 } },
      { kind: "fixture", key: "stove", at: { x: 105, y: 102 } },
      { kind: "point", x: 2152, y: 6090, at: { x: 2152, y: 6090 } },
    ] as const;
    for (const target of targets) {
      const attempt = rig();
      attempt.bridge.containerList = bridge.containerList;
      attempt.bridge.doorList = bridge.doorList;
      attempt.bridge.bedList = bridge.bedList;
      attempt.bridge.fixtureList = bridge.fixtureList;
      // the character stands where every one of them is within the scan radius
      attempt.bridge.player.x = target.kind === "container" ? 2150 : target.kind === "point" ? 2152 : HOME.x;
      attempt.bridge.player.y = target.kind === "container" ? 6086 : target.kind === "point" ? 6089 : HOME.y;
      attempt.exec.load(plan({ nodes: [{ id: "n1", action: { type: "approach", target: "x" in target ? { kind: target.kind, x: target.x, y: target.y } : { kind: target.kind, key: target.key } } }] }));
      await until(() => settled(attempt.exec), 3_000, `the approach to ${target.kind}`);
      const order = adopted(attempt.bridge, "approach")[0]!;
      expect(order.anchor).toEqual(target.at);
      expect(order.params).toMatchObject({ standoff: 1 });
    }
  });

  test("approach to a key that is not there is a plain-words block", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "approach", target: { kind: "door", key: "door:gone" } } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("现场找不到");
    expect(adopted(bridge, "approach")).toHaveLength(0);
  });

  test("a target on another floor of the building is no longer refused: the order carries the floor and the cerebellum takes the stairs (bridge 0.7.0 3D A*)", async () => {
    const upstairs = rig();
    upstairs.bridge.player.isOutside = false;
    upstairs.bridge.player.buildingDefId = "4151";
    upstairs.bridge.cerebellum.roomFloors.bedroom = 1;
    upstairs.exec.load(plan({ nodes: [
      { id: "n1", action: { type: "move_to", x: HOME.x + 2, y: HOME.y, z: 1 } },
      { id: "n2", action: { type: "approach", target: { kind: "point", x: HOME.x + 3, y: HOME.y + 1, z: 2 } } },
      { id: "n3", action: { type: "go_room", room: "bedroom" } },
    ] }));
    await until(() => settled(upstairs.exec), 3_000, "the three legs");
    expect(upstairs.wakes.filter((wake) => wake.note.includes("不在这一层"))).toHaveLength(0);
    expect(adopted(upstairs.bridge, "goto")[0]).toMatchObject({ kind: "navigate", anchor: { x: HOME.x + 2, y: HOME.y, z: 1 } });
    expect(adopted(upstairs.bridge, "approach")[0]).toMatchObject({ anchor: { x: HOME.x + 3, y: HOME.y + 1, z: 2 } });
    expect(adopted(upstairs.bridge, "go_room")[0]).toMatchObject({ anchor: { roomName: "bedroom" } });
  });

  test("a target on the floor the character already stands on carries no z (the navigator's default is this floor)", async () => {
    const { bridge, exec } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 2, y: HOME.y, z: 0 } }] }));
    await until(() => settled(exec), 3_000, "the walk");
    expect(adopted(bridge, "goto")[0]!.anchor).toEqual({ x: HOME.x + 2, y: HOME.y });
  });

  test("head goes along the compass direction for the distance (default 6), walking or running", async () => {
    const { bridge, exec } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "东北" } }, { id: "n2", action: { type: "head", direction: "S", distance: 9, run: true } }] }));
    await until(() => settled(exec), 3_000, "the heads");
    const [first, second] = adopted(bridge, "head");
    expect(first).toMatchObject({ kind: "navigate", anchor: { dir: "NE", dist: 6 }, params: { run: false } });
    expect(second).toMatchObject({ anchor: { dir: "S", dist: 9 }, params: { run: true } });
  });

  test("move_to is only the coordinate fallback and goes the same way: a goto order, never /action/walk_to", async () => {
    const { bridge, exec } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "move_to", x: HOME.x + 7.6, y: HOME.y - 2, run: true, arrivalRadius: 1.5 } }] }));
    await until(() => settled(exec), 3_000, "the walk");
    expect(adopted(bridge, "goto")[0]).toMatchObject({ kind: "navigate", anchor: { x: HOME.x + 7, y: HOME.y - 2 }, params: { run: true, arrivalRadius: 1.5 } });
    expect(bridge.called("walkTo")).toHaveLength(0);
  });

  test("a walk the navigator fails (stalled, no path) reaches the model as plain words and a blocked event", async () => {
    const cases: Array<[string, string]> = [
      ["unreachable", "过不去"],
      ["stalled", "卡在一个路点上"],
      ["goal_not_standable", "站不下人"],
    ];
    for (const [reason, words] of cases) {
      const { bridge, exec, wakes } = rig();
      bridge.cerebellum.navPlan = () => ({ status: "failed", reason, ms: 10 });
      exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
      await until(() => wakes.length > 0, 2_000, reason);
      expect(wakes[0]).toMatchObject({ event: "blocked" });
      expect(wakes[0]!.note).toContain(words);
      expect(wakes[0]!.note).not.toContain(reason);
    }
  });

  test("the hand taken away mid-walk (a human key press) is reported as such, not as a path failure", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.navMs = 2_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
    await until(() => adopted(bridge).length > 0, 1_000, "the walk");
    bridge.cerebellum.takeHand("human_takeover");
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]!.note).toContain("主人动了键盘鼠标");
  });
});

// ---- 4. the four combat stances -----------------------------------------------------------------------------------------

describe("combat: the four stances are orders to the cerebellum, with the anchors the ground reports", () => {
  test("clear_pocket takes maxZombies and staminaFloor as the bridge's own parameter names", async () => {
    const { bridge, exec } = rig();
    bridge.setZombies([hunter(1, 2)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket", maxZombies: 2, staminaFloor: 0.3 } }] }));
    await until(() => settled(exec), 4_000, "the fight");
    expect(adopted(bridge, "clear_pocket")[0]).toMatchObject({ kind: "combat", params: { maxEngaged: 2, staminaFloor: 0.3 } });
    expect(bridge.zombieKills).toBe(1);
  });

  test("lure_to_fence: the fence from /fences (the one asked for, else the nearest) with its side and the side to stand on", async () => {
    const { bridge, exec } = rig();
    bridge.cerebellum.fenceData = [
      FakeCerebellum.fence(2150, 6088, { side: "N", suggestedStand: "S2", distance: 9 }),
      FakeCerebellum.fence(2160, 6090, { side: "W", suggestedStand: "S1", distance: 4 }),
    ];
    bridge.setZombies([hunter(1, 3), hunter(2, 4)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "lure_to_fence", fence: { x: 2150, y: 6088 } } }] }, { knownKeys: { fences: [{ x: 2150, y: 6088 }, { x: 2160, y: 6090 }] } }));
    await until(() => settled(exec), 4_000, "the lure");
    expect(adopted(bridge, "lure_to_fence")[0]).toMatchObject({ kind: "combat", anchor: { x: 2150, y: 6088, side: "N", stand: "S2" } });

    const nearest = rig();
    nearest.bridge.cerebellum.fenceData = [FakeCerebellum.fence(2160, 6090, { side: "W", suggestedStand: "S1" })];
    nearest.bridge.setZombies([hunter(1, 3)]);
    nearest.exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "lure_to_fence" } }] }));
    await until(() => settled(nearest.exec), 4_000, "the lure");
    expect(adopted(nearest.bridge, "lure_to_fence")[0]!.anchor).toEqual({ x: 2160, y: 6090, side: "W", stand: "S1" });
  });

  test("lure_to_fence with no fence around is a plain-words block (and the compiler refuses it when the picture showed none)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(1, 3)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "lure_to_fence" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("没有能借的矮护栏");
    expect(adopted(bridge, "lure_to_fence")).toHaveLength(0);

    const refused = compilePlan({ nodes: [{ action: { type: "combat", stance: "lure_to_fence" } }] }, { knownKeys: { fences: [] } });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.issues.join(" ")).toContain("没有能借的矮护栏");
  });

  test("hold_doorway holds the interior square of the door asked for (or the nearest door with one)", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { insideSquare: { x: HOME.x + 2, y: HOME.y, z: 0 } }), door("door:back", "door", HOME.x - 3, HOME.y)];
    bridge.setZombies([hunter(1, 3)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "hold_doorway", doorKey: "door:front" } }] }));
    await until(() => settled(exec), 4_000, "the hold");
    expect(adopted(bridge, "hold_doorway")[0]).toMatchObject({ kind: "combat", anchor: { x: HOME.x + 2, y: HOME.y } });

    const missing = rig();
    missing.exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "hold_doorway", doorKey: "door:nope" } }] }));
    await until(() => missing.wakes.length > 0, 2_000, "the wake");
    expect(missing.wakes[0]!.note).toContain("没有 door:nope 这扇门");
  });

  test("peel_retreat takes a direction and a distance; it ends ok as soon as the body is clear, with the hand already given back", async () => {
    const { bridge, exec, wakes, logs } = rig();
    bridge.setZombies([hunter(1, 2), hunter(2, 3)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "peel_retreat", direction: "west", distance: 20 } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(adopted(bridge, "peel_retreat")[0]).toMatchObject({ kind: "combat", params: { dir: "W", distance: 20 } });
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(logs.find((entry) => entry.event === "plan_node_done")!.data!.note).toContain("脱离");
    expect(bridge.player.x).toBeLessThan(HOME.x); // west was asked for
  });

  test("a combat step with nothing to fight is a blocked 'no target', not an hour of holding the hand", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("没有能打的僵尸");
    expect(bridge.cerebellum.releases).toContain("fight_done");
  });

  test("fight_nearest and flee are only aliases: they land on clear_pocket and peel_retreat", async () => {
    const fight = compilePlan({ nodes: [{ action: { type: "fight_nearest", maxSwings: 9 } }] });
    expect(fight.ok && fight.plan.nodes[0]!.action).toEqual({ type: "combat", stance: "clear_pocket" });
    expect(fight.ok && fight.notes.join(" ")).toContain("combat clear_pocket");
    const flee = compilePlan({ nodes: [{ action: { type: "flee", distance: 8, run: true } }] });
    expect(flee.ok && flee.plan.nodes[0]!.action).toEqual({ type: "combat", stance: "peel_retreat", distance: 8 });
    // ...and there is no second code path behind them
    const { bridge, exec } = rig();
    bridge.setZombies([hunter(1, 2)]);
    exec.load(plan({ nodes: [{ action: { type: "fight_nearest" } }] }));
    await until(() => settled(exec), 4_000, "the fight");
    expect(adopted(bridge, "clear_pocket")).toHaveLength(1);
  });
});

// ---- 5. the fuses ---------------------------------------------------------------------------------------------------------

describe("the cerebellum's fuses wake the thinking layer as the plan's own events", () => {
  test("empty stamina in a fight: low_endurance, at once, with the cerebellum already pulling back (the 4 Hz script silenced: this is the plan's own mapping of the bridge fuse)", async () => {
    const { bridge, exec, wakes } = rig({ reflex: silentReflex() });
    bridge.player.endurance = 0.05;
    bridge.cerebellum.fuseClearMs = 600;
    bridge.setZombies([hunter(1, 2), hunter(2, 3)]);
    exec.load(plan({ default_while_thinking: "kite_away", nodes: [{ id: "n1", label: "迎战", action: { type: "combat", stance: "clear_pocket" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "low_endurance", nodeId: "n1", source: "result" });
    expect(wakes[0]!.note).toContain("耐力见底");
    expect(wakes[0]!.note).not.toMatch(/stamina|fuse/);
  });

  test("a new wound opens in a fight: bleeding, and the default answer for it is first aid after getting clear", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.fuseClearMs = 600;
    bridge.setZombies([hunter(1, 2)]);
    exec.load(plan({ default_while_thinking: "kite_away", nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" } }] }));
    await until(() => adopted(bridge, "clear_pocket").length > 0, 1_000, "the fight");
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true, bitten: false }];
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "bandage_now" });
  });

  test("a crowd past the pocket: zombie_2plus, answered with a sprint; the wake names how many were on the character", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([hunter(1, 1), hunter(2, 2), hunter(3, 3), hunter(4, 3.5)]);
    exec.load(plan({ default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "combat", stance: "clear_pocket" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "zombie_2plus", whileThinking: "kite_sprint" });
    expect(wakes[0]!.note).toContain("围上来的僵尸太多");
    await until(() => adopted(bridge, "peel_retreat").length > 0, 2_000, "the sprint order");
  });

  test("no breath left while the model thinks: the factory script retreats at once, it does not fight into the stamina fuse", async () => {
    const { bridge, exec, wakes } = rig();
    exec.load(plan({ default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }] }));
    await sleep(20);
    bridge.player.endurance = 0.05;
    bridge.cerebellum.fuseClearMs = 600;
    bridge.setZombies([hunter(1, 1.2)]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    await until(() => adopted(bridge, "peel_retreat").length > 0, 2_000, "the retreat");
    expect(adopted(bridge, "clear_pocket")).toHaveLength(0);
  });

  test("...and a script that fights anyway meets the cerebellum's stamina fuse in the gap: the next answer (a retreat) follows it", async () => {
    const fighter = scriptedReflex(`function reflex(snap, mem) {
  if (snap.fusedReason) return { type: "combat", stance: "peel_retreat" };
  if (snap.zombiesReachable > 0 && snap.planKind === "waiting_plan") return { type: "combat", stance: "clear_pocket" };
  return null;
}
function dmn(snap, mem) { return null; }`);
    const { bridge, exec, wakes } = rig({ reflex: fighter });
    exec.load(plan({ default_while_thinking: "shove_or_fight", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }] }));
    await sleep(20);
    bridge.player.endurance = 0.05;
    bridge.cerebellum.fuseClearMs = 600;
    bridge.setZombies([hunter(1, 1.2)]);
    await until(() => wakes.length > 0, 2_000, "the wake");
    await until(() => adopted(bridge, "peel_retreat").length > 0, 2_000, "the retreat after the fuse");
    expect(adopted(bridge, "clear_pocket").length).toBeGreaterThan(0);
  });

  test("the wait for the plan is not blind: a pack that shows up after the gap's action ended is answered with a retreat (soak-v2: both 23.5 min deaths stood idle while the horde arrived)", async () => {
    const { bridge, exec, wakes, logs } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 3 }, on: { bleeding: "ask_l2:stand_still" } }, { id: "n2", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(20);
    bridge.player.injuries = [{ part: "Hand_L", bleeding: true, bitten: false }];
    await until(() => wakes.length > 0, 1_500, "the wake");
    expect(wakes[0]).toMatchObject({ event: "bleeding", whileThinking: "stand_still" });
    await sleep(150);
    expect(adopted(bridge, "peel_retreat")).toHaveLength(0); // nobody hunts: the body stands, as the plan asked
    bridge.setZombies([{ id: 9, distance: 6, targetsPlayer: true, meleeReachable: true }]);
    await until(() => adopted(bridge, "peel_retreat").length > 0, 1_500, "the retreat from the pack");
    expect(logs.some((entry) => entry.event === "reflex_action")).toBe(true);
    // a new plan ends the watch: nothing is ordered for the old one any more
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05 } }] }));
    await sleep(100);
    const orders = bridge.cerebellum.posts.length;
    await sleep(300);
    expect(bridge.cerebellum.posts.length).toBe(orders);
  });

  test("re-posting the body that is still the bridge's live order is not 'replaced': the live order keeps the seq it was adopted with (a kite round after a fuse)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const body = { kind: "combat", stance: "peel_retreat", params: { distance: 25 } } as const;
    bridge.cerebellum.peelMs = 300;
    await bridge.ctlIntent({ ...body, ttlMs: 400 });
    await until(async () => (await bridge.ctlState()).intent !== null, 500, "the order live");
    const link = new BodyLink(bridge, { timing: { ...TIMING, pollMs: 5 } });
    const end = await link.run(body, new AbortController().signal, { deadlineMs: 1_000 });
    expect(end.kind).toBe("peeled");
    expect(adopted(bridge, "peel_retreat")).toHaveLength(1); // the second post was only a renewal
  });

  test("a live order of another shape is still 'replaced' (a newer plan or a tool took the hand)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const link = new BodyLink(bridge, { timing: { ...TIMING, pollMs: 5 } });
    bridge.cerebellum.navMs = 5_000;
    const running = link.run({ kind: "navigate", stance: "head", anchor: { dir: "N", dist: 6 } }, new AbortController().signal);
    await until(() => adopted(bridge, "head").length > 0, 500, "the walk");
    await bridge.ctlIntent({ kind: "combat", stance: "clear_pocket", ttlMs: 400 });
    const end = await running;
    expect(end).toMatchObject({ kind: "lost", reason: "replaced" });
  });
});

// ---- 6. giving the hand back ---------------------------------------------------------------------------------------------

describe("the hand goes back (/ctl/release) exactly when the next thing does not use the cerebellum", () => {
  test("two body steps in a row never release between them; a timed step after them does, before it runs", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    bridge.cerebellum.navMs = 150;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }, { id: "n2", action: { type: "head", direction: "E" } }, { id: "n3", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 4_000, "the door");
    const names = bridge.calls.map((call) => call.name);
    expect(adopted(bridge, "head")).toHaveLength(2);
    // nothing was released between the two heads (the second order replaced the first in place)
    const firstHead = names.indexOf("ctlIntent");
    const secondHeadAt = bridge.calls.findIndex((call, index) => index > firstHead && call.name === "ctlIntent" && (call.args as { anchor?: { dir?: string } }).anchor?.dir === "E");
    expect(bridge.calls.slice(firstHead, secondHeadAt).filter((call) => call.name === "ctlRelease")).toHaveLength(0);
    // the timed action did not run with the hand held: the cerebellum was never holding an order while the door was toggled
    expect(bridge.cerebellum.intent).toBeNull();
  });

  test("a plan that replaces another keeps the hand when its first step is a body step, and gives it back when it is a timed one", async () => {
    const { bridge, exec } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];
    bridge.cerebellum.navMs = 3_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
    await until(() => adopted(bridge, "head").length > 0, 1_000, "the first walk");
    const releasesBefore = bridge.cerebellum.releases.length;
    exec.load(plan({ nodes: [{ id: "m1", action: { type: "head", direction: "W" } }] }));
    await until(() => adopted(bridge, "head").length > 1, 1_000, "the second walk");
    expect(bridge.cerebellum.releases.length).toBe(releasesBefore); // replaced in place
    exec.load(plan({ nodes: [{ id: "k1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => bridge.called("doorToggle").length > 0, 2_000, "the timed step");
    expect(bridge.cerebellum.releases.length).toBeGreaterThan(releasesBefore);
    expect(bridge.cerebellum.intent).toBeNull();
  });

  test("stop() gives the hand back; so does a plan that ends with nothing more to do", async () => {
    const { bridge, exec } = rig();
    bridge.cerebellum.navMs = 3_000;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
    await until(() => adopted(bridge).length > 0, 1_000, "the walk");
    await exec.stop("paused");
    expect(bridge.cerebellum.releases.some((reason) => reason.startsWith("plan_stopped"))).toBe(true);
    expect(bridge.cerebellum.intent).toBeNull();
    // idempotent and cheap when there is nothing to give back
    const before = bridge.called("ctlRelease").length;
    await exec.stop("paused again");
    expect(bridge.called("ctlRelease")).toHaveLength(before);
  });

  test("a step that works through the game's own queue (a transfer, a bandage) never starts with the cerebellum holding the hand", async () => {
    const { bridge, exec } = rig();
    bridge.cerebellum.navMs = 2_000;
    bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 50, [item(5, "Apple", "Apple", "Food", 0.3, { food: {} })])];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
    await until(() => adopted(bridge).length > 0, 1_000, "the walk");
    exec.load(plan({ nodes: [{ id: "m1", action: { type: "loot_nearby", containerKey: "obj:crate" } }] }));
    await until(() => bridge.called("transferItem").length > 0, 2_000, "the transfer");
    const calls = bridge.calls.map((call) => call.name);
    expect(calls.lastIndexOf("ctlRelease")).toBeLessThan(calls.indexOf("transferItem"));
    expect(bridge.cerebellum.intent).toBeNull();
  });

  test("adopting an order stops what the game's own queue was doing (what makes the release-before-timed-step rule necessary)", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    bridge.actionMs = 800;
    bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 50, [item(5, "Apple", "Apple", "Food", 0.3)])];
    await bridge.transferItem({ itemId: 5, from: "obj:crate", to: "inventory" });
    expect((await bridge.state()).currentActions.length).toBe(1);
    await bridge.ctlIntent({ kind: "combat", stance: "clear_pocket" });
    await until(async () => (await bridge.ctlState()).intent !== null, 500, "the adoption");
    expect((await bridge.state()).currentActions.length).toBe(0);
  });
});

// ---- 7. a bridge that is older than 0.7.0 ----------------------------------------------------------------------------------

describe("a bridge without the cerebellum degrades to plain words, it does not crash the body", () => {
  test("every /ctl/* call answers 404: the step is blocked with a reason and the executor keeps standing", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.missing = true;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "head", direction: "N" } }] }));
    await until(() => wakes.length > 0, 2_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(exec.planView?.thinking).toBe(true);
  });
});
