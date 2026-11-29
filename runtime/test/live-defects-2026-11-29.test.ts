import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { BridgeError } from "../src/bridge-client";
import type { PlayerState } from "../src/bridge-types";
import { ChatOutbox } from "../src/chat";
import { EventQueue } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import { createGameTools } from "../src/l2-tools";
import { LivehimeIpc, type MutexPort } from "../src/livehime-ipc";
import { PolicyStore } from "../src/policy";
import { assessCombat } from "../src/skills/combat";
import { returnToSafehouse } from "../src/skills/context";
import { door, FakeBridge, HOME } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

/**
 * The four defects the 2026-11-29 live broadcast exposed, each with the regression that keeps it closed:
 *
 * 1. L2 took `safe_logout` in a single-player world and left the stream on PZ-Standby.
 * 2. `maintain_needs` bandaging indoors was aborted every tick by the 8-tile warning distance.
 * 3. `returnToSafehouse` came home and left the door open behind it — a zombie walked into the living room.
 * 4. `fightNearby` swung while a bandage was still queued and quit on one `attack_refused`; a restarted daemon then
 *    filled the log with `livehime_listen_failed (EBUSY)` every 300 ms.
 */

function l2Rig(overrides: Partial<PlayerState> = {}) {
  const rig = makeRig({ playerOverrides: overrides });
  const alerts = new AlertLog();
  const outbox = new ChatOutbox(rig.bridge, () => rig.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 0, jitterMs: 0, maxMs: 1 } });
  const tools = createGameTools({ engine: rig.engine, bridge: rig.bridge, policy: rig.policy, outbox, alerts, viewSeq: () => 0 });
  const run = async (name: string, params: Record<string, unknown> = {}) => {
    if (!rig.engine.isOnline) await rig.engine.tick();
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute("call-1", params as never, undefined, undefined, undefined as never);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { ...rig, alerts, run, tools };
}

describe("single-player safety: L2 cannot log out of a persistent world", () => {
  test("safe_logout is refused in single player and the game is never touched", async () => {
    const { run, bridge, engine } = l2Rig({ multiplayer: false });
    await engine.tick();
    expect(engine.status().multiplayer).toBe(false);

    expect(await run("safe_logout", { reason: "ruffed up" })).toEqual({
      ok: false,
      reason: "singleplayer_no_logout",
      message: "单人持久生存模式禁止退服逃避，请战斗、包扎或撤离；阵亡会自动进入下一代",
    });
    expect(bridge.called("safeLogout")).toHaveLength(0);
    expect(bridge.gameState).toBe("IngameState");
    expect(engine.status().loggedOut).toBe(false);
  });

  test("multiplayer keeps the escape hatch", async () => {
    const { run, bridge } = l2Rig();
    expect(await run("safe_logout", { reason: "owner asked" })).toMatchObject({ ok: true, finalState: "MainScreenState" });
    expect(bridge.called("safeLogout")).toHaveLength(1);
  });

  test("the control plane and the death handover still call safeLogout directly", async () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false } });
    await rig.engine.tick();
    expect(rig.engine.status().multiplayer).toBe(false);
    expect(await rig.engine.safeLogout("control: owner")).toMatchObject({ ok: true, finalState: "MainScreenState" });
    expect(rig.bridge.called("safeLogout")).toHaveLength(1);
  });
});

describe("combat: a zombie behind a wall is not engaged", () => {
  const base = { multiplayer: false, z: 0, endurance: 0.9, fatigue: 0.2, bodyHealth: 100 };

  test("indoors with the zombie on the other side of a wall or shut door: no fight, whatever the distance", () => {
    const walled = new FakeBridge({ ...base, isOutside: false }).player;
    walled.nearestZombies = [{ id: 1, distance: 2, x: 1, y: 0, floor: 0, targetsPlayer: true, sameBuilding: false }];
    expect(assessCombat(walled)).toMatchObject({ engage: false, reason: "no_threat", close: [], near: [] });

    walled.nearestZombies = [{ id: 2, distance: 2, x: 1, y: 0, floor: 0, targetsPlayer: false, sameBuilding: false, visible: false }];
    expect(assessCombat(walled).engage).toBe(false);

    // …while the same zombie inside the character's own building is fought, and outdoors everything is reachable
    walled.nearestZombies = [{ id: 3, distance: 2, x: 1, y: 0, floor: 0, targetsPlayer: true, sameBuilding: true }];
    expect(assessCombat(walled)).toMatchObject({ engage: true, reason: null });
    const outside = new FakeBridge({ ...base, isOutside: true }).player;
    outside.nearestZombies = [{ id: 4, distance: 2, x: 1, y: 0, floor: 0, targetsPlayer: true, sameBuilding: false }];
    expect(assessCombat(outside).engage).toBe(true);
  });

  test("three swings that never knock the target down or move it end the fight as blocked_by_obstacle", async () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false, endurance: 0.9, bodyHealth: 100 } });
    rig.bridge.setZombies([{ id: 500, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, sameBuilding: true }]);
    rig.bridge.stalledAttackReplies = 10; // every swing answers like a hit on a closed door

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 5_000, "the fight to end");

    const task = rig.engine.status().recentTasks.find((entry) => entry.kind === "fight")!;
    expect(task.status).toBe("failed");
    expect(task.summary).toContain("without hitting");
    expect(rig.bridge.attacks).toHaveLength(4);
  });

  test("a queued bandage is cleared before the first swing", async () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false, endurance: 0.9, bodyHealth: 100 } });
    rig.bridge.setZombies([{ id: 600, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, sameBuilding: true }]);
    const readState = rig.bridge.state.bind(rig.bridge);
    rig.bridge.state = async () => {
      const state = await readState();
      if (rig.bridge.called("stop").length === 0) {
        state.currentActions = [{ position: 1, type: "ISApplyBandage", started: true, progress: 0.4, maxTime: 2 }];
      }
      return state;
    };

    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 5_000, "the fight to end");

    const names = rig.bridge.calls.map((call) => call.name);
    const stopAt = names.indexOf("stop");
    const firstAttack = names.indexOf("attack");
    expect(stopAt).toBeGreaterThanOrEqual(0);
    expect(firstAttack).toBeGreaterThan(stopAt);
    expect(rig.engine.status().recentTasks.find((task) => task.kind === "fight")!.status).toBe("done");
  });

  test("a hit-stun attack_refused is retried twice within 350 ms, with the game's full detail logged", async () => {
    const bridge = new FakeBridge({ multiplayer: false, endurance: 0.9, bodyHealth: 100 });
    bridge.setZombies([{ id: 700, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, sameBuilding: true }]);
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const engine = new L1Engine({
      bridge,
      policy,
      events: new EventQueue(),
      log: (event, data) => logs.push({ event, data }),
      options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 },
    });
    const realAttack = bridge.attack.bind(bridge);
    let refusals = 2;
    let attempts = 0;
    bridge.attack = async (request) => {
      attempts += 1;
      if (refusals-- > 0) throw new BridgeError("http", "/action/attack", "staggered", 409, "attack_refused", { reason: "hit_stun", staggerMs: 240 });
      return realAttack(request);
    };

    await engine.tick();
    await until(() => engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 5_000, "the fight to end");

    expect(attempts).toBe(4); // two refusals, then the knock-down and the final swing
    const refused = logs.filter((entry) => entry.event === "combat_attack_refused");
    expect(refused).toHaveLength(2);
    expect(refused[0]!.data).toMatchObject({ code: "attack_refused", detail: { reason: "hit_stun", staggerMs: 240 }, attempt: 1 });
    expect(engine.status().recentTasks.find((task) => task.kind === "fight")!.status).toBe("done");
  });

  test("a refusal that outlasts both retries is escalated with its detail", async () => {
    const bridge = new FakeBridge({ multiplayer: false, endurance: 0.9, bodyHealth: 100 });
    bridge.setZombies([{ id: 701, distance: 2, x: HOME.x + 2, y: HOME.y, targetsPlayer: true, sameBuilding: true }]);
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    let attempts = 0;
    bridge.attack = async () => {
      attempts += 1;
      throw new BridgeError("http", "/action/attack", "blocked", 409, "attack_refused", { reason: "wall" });
    };

    await engine.tick();
    await until(() => engine.status().recentTasks.some((task) => task.kind === "fight" && task.status !== "running"), 5_000, "the fight to end");
    const task = engine.status().recentTasks.find((entry) => entry.kind === "fight")!;
    expect(task.status).toBe("escalate");
    expect(attempts).toBe(3);
  });
});

describe("L0 does not interrupt its own escape-proof work", () => {
  /** At home, doors locked (a finished shelter pass), one zombie inside the warning distance but outside the wall. */
  async function lockedHomeRig() {
    const rig = makeRig({ playerOverrides: { multiplayer: false, bodyHealth: 80 } });
    await rig.engine.startTask("shelter_and_lock", async () => ({ status: "done", summary: "in" }), { origin: "l0" });
    await until(() => rig.engine.status().lockedInSafehouse, 2_000, "the shelter pass to land");
    rig.bridge.setZombies([{ id: 1, distance: 6, x: HOME.x + 6, y: HOME.y, targetsPlayer: false, sameBuilding: true }]);
    return rig;
  }

  test("a fight in progress survives the 8-tile warning distance", async () => {
    const rig = await lockedHomeRig();
    const started = await rig.engine.startTask("fight", async (ctx) => {
      await ctx.clock.sleep(3_000, ctx.signal);
      return { status: "done", summary: "swung" };
    }, { origin: "l0" });
    expect(started.started).toBe(true);

    await rig.engine.tick();
    expect(rig.engine.status().task).toMatchObject({ kind: "fight", status: "running" });
    expect(rig.engine.status().recentTasks.some((task) => task.kind === "fight" && task.status === "aborted")).toBe(false);
    await rig.engine.abortTask("test over");
  });

  test("a bleeding character bandaging indoors is not cut off by a zombie outside", async () => {
    const rig = await lockedHomeRig();
    rig.bridge.player.injuries = [{ part: "Hand_L", bleeding: true }];
    const started = await rig.engine.startTask("maintain_needs", async (ctx) => {
      await ctx.clock.sleep(3_000, ctx.signal);
      return { status: "done", summary: "bandaged" };
    }, { origin: "l0", args: { bandage: true } });
    expect(started.started).toBe(true);

    await rig.engine.tick();
    expect(rig.engine.status().task).toMatchObject({ kind: "maintain_needs", status: "running" });
    expect(rig.engine.status().recentTasks.some((task) => task.kind === "maintain_needs" && task.status === "aborted")).toBe(false);
    await rig.engine.abortTask("test over");
  });

  test("anything else running indoors is still stopped by the warning distance", async () => {
    const rig = await lockedHomeRig();
    const started = await rig.engine.startTask("maintain_needs", async (ctx) => {
      await ctx.clock.sleep(3_000, ctx.signal);
      return { status: "done", summary: "ate" };
    }, { origin: "l2", args: { eat: true } });
    expect(started.started).toBe(true);

    await rig.engine.tick();
    expect(rig.engine.status().recentTasks.some((task) => task.kind === "maintain_needs" && task.status === "aborted")).toBe(true);
  });
});

describe("coming home shuts the way in behind the character", () => {
  async function runReturn(rig: ReturnType<typeof makeRig>) {
    let outcome: Awaited<ReturnType<typeof returnToSafehouse>> | null = null;
    const started = await rig.engine.startTask("scavenge_nearby", async (ctx) => {
      outcome = await returnToSafehouse(ctx, rig.policy.get().safehouse!);
      return { status: "done", summary: "returned" };
    }, { origin: "l2" });
    expect(started.started).toBe(true);
    await until(() => rig.engine.status().task === null, 8_000, "the return to finish");
    return outcome!;
  }

  test("a plain walk home pulls the open front door shut from the inside", async () => {
    const rig = makeRig();
    rig.bridge.player.x = HOME.x - 3;
    rig.bridge.player.y = HOME.y;
    rig.bridge.player.isOutside = true;
    rig.bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true, buildingId: 7, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    const walk = rig.bridge.walkTo.bind(rig.bridge);
    rig.bridge.walkTo = async (request) => {
      const reply = await walk(request);
      if (request.x === HOME.x && request.y === HOME.y) {
        rig.bridge.player.isOutside = false;
        rig.bridge.player.buildingId = 7;
      }
      return reply;
    };

    const outcome = await runReturn(rig);
    expect(outcome.via).toBe("walk");
    const front = rig.bridge.doorList[0]!;
    expect(front.open).toBe(false);
    expect(rig.bridge.player.isOutside).toBe(false);
    const closes = rig.bridge.called("doorToggle").map((call) => call.args as { objectKey: string; op: string; preferSide?: string });
    expect(closes).toContainEqual({ objectKey: "door:front", op: "close", preferSide: "inside" });
  });

  test("a window climbed through is shut behind the character as well", async () => {
    const rig = makeRig();
    rig.bridge.player.x = HOME.x - 2;
    rig.bridge.player.y = HOME.y;
    rig.bridge.player.isOutside = true;
    const window = door("window:side", "window", HOME.x, HOME.y - 1, { open: true, climbable: true, buildingId: 7, insideSquare: { x: HOME.x, y: HOME.y, z: 0 } });
    rig.bridge.doorList = [window];
    rig.bridge.windowDestinations.set(window.objectKey, { x: HOME.x, y: HOME.y, buildingId: 7 });

    const outcome = await runReturn(rig);
    expect(outcome.via).toBe("window");
    expect(rig.bridge.doorList[0]!.open).toBe(false);
    const closes = rig.bridge.called("doorToggle").map((call) => call.args as { objectKey: string; op: string; preferSide?: string });
    expect(closes).toContainEqual({ objectKey: "window:side", op: "close", preferSide: "inside" });
  });
});

// ---- Livehime pipe ----------------------------------------------------------------------------------------------

let pipeCounter = 0;
function pipePath(tag: string): string {
  pipeCounter += 1;
  const name = `pz-lh-${tag}-${process.pid}-${pipeCounter}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

const acquiredMutex = (): MutexPort => ({ acquire: () => "acquired", release: () => undefined });

describe("Livehime pipe: a busy listen backs off like a denied one", () => {
  test("EBUSY waits the slow retry instead of 300 ms, and says it once", async () => {
    const logLines: string[] = [];
    let attempts = 0;
    const ipc = new LivehimeIpc({
      pipe: pipePath("ebusy"),
      mutex: acquiredMutex(),
      reconnectDelayMs: 20,
      permissionRetryMs: 150,
      log: (event) => logLines.push(event),
      listen: () => {
        attempts += 1;
        const server = new net.Server();
        setImmediate(() => server.emit("error", Object.assign(new Error("listen EBUSY: resource busy or locked"), { code: "EBUSY" })));
        return server;
      },
    });
    try {
      ipc.start();
      await until(() => attempts >= 1 && ipc.status().lastError !== null, 1_000, "the first busy listen");
      expect(ipc.status().lastError).toContain("listen_busy");
      await sleep(80);
      expect(attempts).toBe(1); // not the fast reconnect path
      await until(() => attempts >= 2, 2_000, "the retry after the slow backoff");
      await sleep(60);
      expect(logLines.filter((event) => event === "livehime_listen_busy")).toHaveLength(1);
      expect(logLines.filter((event) => event === "livehime_listen_failed")).toHaveLength(0);
    } finally {
      ipc.stop();
    }
  });
});
