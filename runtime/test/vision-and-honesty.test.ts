import { describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import * as overlay from "../public/overlay.js";
import { runBackgroundCompaction, tokensOfRecentTurns } from "../src/compaction-bg";
import { DagExecutor, doorReached, type PlanWake } from "../src/dag-executor";
import { EventQueue, type L2Event } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import { L2Brain, type BrainSession, type SessionNote } from "../src/l2-brain";
import { ObsController, type ObsConfig } from "../src/obs-controller";
import { compilePlan, viewerNote } from "../src/plan-dag";
import { PolicyStore } from "../src/policy";
import { base64Bytes, createVisionCapture, VISION_HEIGHT, VISION_QUALITY, VISION_WIDTH, type PromptImage } from "../src/vision-capture";
import { container, door, FakeBridge, HOME, item } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const plan = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

function rig(bridge = new FakeBridge({ multiplayer: false })) {
  const wakes: PlanWake[] = [];
  const exec = new DagExecutor({ bridge, pollMs: 5, onAskL2: (wake) => wakes.push(wake) });
  return { bridge, exec, wakes };
}

const frame = Buffer.alloc(30_000, 7).toString("base64");

// ---- 1. the live game picture -----------------------------------------------------------------------------------------

describe("vision: the clean game still for the thinking layer", () => {
  const goodObs = { gameScreenshot: async () => ({ ok: true as const, base64: frame, mimeType: "image/jpeg" as const, source: "PZ-Game" }) };

  test("a good frame becomes one pi ImageContent (pure base64) and the log carries sizes and timing, never the picture", async () => {
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const capture = createVisionCapture({ obs: goodObs, modelSeesImages: true, enabled: true, log: (event, data) => logs.push({ event, data }) });
    const images = await capture();
    expect(images).toEqual([{ type: "image", data: frame, mimeType: "image/jpeg" }]);
    expect(images![0]!.data.startsWith("data:")).toBe(false);
    const attached = logs.find((entry) => entry.event === "l2_vision_attached")!;
    expect(attached.data).toMatchObject({ width: VISION_WIDTH, height: VISION_HEIGHT, bytes: base64Bytes(frame) });
    expect(typeof attached.data!.ms).toBe("number");
    expect(JSON.stringify(logs)).not.toContain(frame.slice(0, 40));
  });

  test("off by the switch, or a model that reads no images: nothing is asked of OBS", async () => {
    let asked = 0;
    const obs = { gameScreenshot: async () => (asked++, goodObs.gameScreenshot()) };
    expect(await createVisionCapture({ obs, modelSeesImages: true, enabled: false })()).toBeUndefined();
    expect(await createVisionCapture({ obs, modelSeesImages: false, enabled: true })()).toBeUndefined();
    expect(asked).toBe(0);
  });

  test("OBS failing, throwing, answering too late or sending a black frame: no picture, no exception, no long wait", async () => {
    const logs: string[] = [];
    const log = (event: string) => logs.push(event);
    const failing = createVisionCapture({ obs: { gameScreenshot: async () => ({ ok: false as const, why: "obs_not_connected" }) }, modelSeesImages: true, enabled: true, log });
    expect(await failing()).toBeUndefined();
    const throwing = createVisionCapture({ obs: { gameScreenshot: async () => { throw new Error("boom"); } }, modelSeesImages: true, enabled: true, log });
    expect(await throwing()).toBeUndefined();
    const slow = createVisionCapture({ obs: { gameScreenshot: () => new Promise(() => undefined) }, modelSeesImages: true, enabled: true, log, timeoutMs: 40 });
    const started = Date.now();
    expect(await slow()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    const black = createVisionCapture({ obs: { gameScreenshot: async () => ({ ok: true as const, base64: Buffer.alloc(900, 0).toString("base64"), mimeType: "image/jpeg" as const, source: "PZ-Game" }) }, modelSeesImages: true, enabled: true, log });
    expect(await black()).toBeUndefined();
    expect(logs.filter((event) => event === "l2_vision_skipped")).toHaveLength(4);
  });

  test("ObsController.gameScreenshot finds the capture source, asks for a 1024x576 jpeg at quality 75, strips the data: prefix", async () => {
    const seen: Array<{ type: string; data: Record<string, any> }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, srv) {
        if (srv.upgrade(request, { data: undefined, headers: { "Sec-WebSocket-Protocol": "obswebsocket.json" } })) return undefined;
        return new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: "5.5.4", rpcVersion: 1 } }));
        },
        message(ws, raw) {
          const message = JSON.parse(String(raw));
          if (message.op === 1) ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
          if (message.op !== 6) return;
          const { requestType, requestId, requestData } = message.d;
          seen.push({ type: requestType, data: requestData });
          const reply = (responseData?: unknown) => ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: true, code: 100 }, ...(responseData ? { responseData } : {}) } }));
          if (requestType === "GetCurrentProgramScene") reply({ currentProgramSceneName: "PZ-AI-Live" });
          else if (requestType === "GetSceneItemList") reply({ sceneItems: [{ sourceName: "PZ-Overlay", inputKind: "browser_source", sceneItemEnabled: true }, { sourceName: "PZ-Game", inputKind: "game_capture", sceneItemEnabled: true }] });
          else if (requestType === "GetSourceScreenshot") reply({ imageData: `data:image/jpeg;base64,${frame}` });
          else reply();
        },
      },
    });
    const config: ObsConfig = { url: `ws://127.0.0.1:${server.port}`, password: null, sceneAi: "PZ-AI-Live", sceneHuman: "PZ-Human-Live", sceneStandby: "PZ-Standby" };
    const controller = new ObsController({ config, requestTimeoutMs: 800 });
    try {
      controller.start();
      await until(() => controller.status().connected, 3_000, "OBS identified");
      const shot = await controller.gameScreenshot({ width: VISION_WIDTH, height: VISION_HEIGHT, quality: VISION_QUALITY, timeoutMs: 1_500 });
      expect(shot).toMatchObject({ ok: true, base64: frame, mimeType: "image/jpeg", source: "PZ-Game" });
      expect(seen.find((entry) => entry.type === "GetSceneItemList")!.data).toEqual({ sceneName: "PZ-AI-Live" });
      expect(seen.find((entry) => entry.type === "GetSourceScreenshot")!.data).toEqual({ sourceName: "PZ-Game", imageFormat: "jpeg", imageWidth: 1024, imageHeight: 576, imageCompressionQuality: 75 });
    } finally {
      controller.stop();
      server.stop(true);
    }
  });

  test("OBS offline: gameScreenshot answers ok:false at once and the vision capture hands back nothing", async () => {
    const controller = new ObsController({ config: { url: "ws://127.0.0.1:1", password: null, sceneAi: "PZ-AI-Live", sceneHuman: "h", sceneStandby: "s" }, backoffBaseMs: 10_000 });
    controller.start();
    try {
      const shot = await controller.gameScreenshot({ width: 1024, height: 576, quality: 75, timeoutMs: 300 });
      expect(shot.ok).toBe(false);
      expect(await createVisionCapture({ obs: controller, modelSeesImages: true, enabled: true })()).toBeUndefined();
    } finally {
      controller.stop();
    }
  });
});

describe("vision: the brain attaches the picture to the wake-up and survives its absence", () => {
  class ImageSession implements BrainSession {
    calls: Array<{ text: string; images?: PromptImage[] }> = [];
    systemPrompt = "fixed";
    async prompt(text: string, images?: PromptImage[]) {
      this.calls.push({ text, images });
    }
    async compact() {
      return {};
    }
    contextUsage() {
      return { tokens: 100, contextWindow: 1_000_000 };
    }
    subscribe(_listener: (note: SessionNote) => void) {
      return () => undefined;
    }
    dispose() {}
  }
  const wake = (events: EventQueue) => events.push({ kind: "PLAN", text: "第 1 步停了", stateSeq: 1, at: 0 } as L2Event);

  test("images ride along with the text; without a picture the plain one-argument prompt is used", async () => {
    const { engine, events, policy } = makeRig();
    const session = new ImageSession();
    let picture: PromptImage[] | undefined = [{ type: "image", data: frame, mimeType: "image/jpeg" }];
    const brain = new L2Brain({ session, engine, events, policy, options: { coalesceMs: 5, heartbeatMs: 60_000 }, vision: async () => picture });
    brain.start();
    wake(events);
    await until(() => session.calls.length === 1, 2_000, "the first run");
    expect(session.calls[0]!.images).toEqual([{ type: "image", data: frame, mimeType: "image/jpeg" }]);
    picture = undefined;
    wake(events);
    await until(() => session.calls.length === 2, 2_000, "the second run");
    expect(session.calls[1]!.images).toBeUndefined();
    await brain.stop();
  });

  test("a vision capture that throws never stops the wake-up", async () => {
    const { engine, events, policy } = makeRig();
    const session = new ImageSession();
    const brain = new L2Brain({ session, engine, events, policy, options: { coalesceMs: 5, heartbeatMs: 60_000 }, vision: async () => { throw new Error("obs exploded"); } });
    brain.start();
    wake(events);
    await until(() => session.calls.length === 1, 2_000, "the run");
    expect(session.calls[0]!.images).toBeUndefined();
    await brain.stop();
  });
});

describe("vision: a history with pictures in it compacts without a throw", () => {
  const withImage = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }, { type: "image" as const, data: frame.slice(0, 400), mimeType: "image/jpeg" }], timestamp: Date.now() });
  const reply = (text: string) => ({
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-completions",
    provider: "t",
    model: "m",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  });

  test("tokens of a picture turn are counted, the summary is made, the pre-warm keeps the kept pictures, commit swaps once", async () => {
    const sm = SessionManager.inMemory("/tmp/pz-agent-test-images");
    sm.appendMessage({ role: "system", content: "SYS PROMPT", timestamp: 0 } as never);
    for (let n = 1; n <= 12; n++) {
      sm.appendMessage(withImage(`TURN-${n} ${"字".repeat(380)}`) as never);
      sm.appendMessage(reply(`ANSWER-${n} ${"字".repeat(380)}`) as never);
    }
    const plainTurn = [{ type: "message", message: { role: "user", content: [{ type: "text", text: "a".repeat(40) }], timestamp: 0 } }];
    const imageTurn = [{ type: "message", message: withImage("a".repeat(40)) }];
    expect(tokensOfRecentTurns(imageTurn as never, 1)).toBeGreaterThan(tokensOfRecentTurns(plainTurn as never, 1) + 500);

    const prewarms: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
    const session = {
      model: { id: "m" },
      settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 1000, keepRecentTokens: 100 }) },
      sessionManager: sm,
      isStreaming: false,
      agent: {
        sessionId: "s",
        state: { thinkingLevel: "low", messages: [{ role: "system", content: "SYS PROMPT", timestamp: 0 }] as Array<{ role: string; content?: unknown; timestamp?: number }> },
        streamFunction: async (_model: unknown, context: { messages: Array<{ role: string; content?: unknown }> }) => {
          prewarms.push(context);
          return { result: async () => ({ usage: { cacheRead: 3 } }) };
        },
      },
      _runDefaultCompaction: async (preparation: { firstKeptEntryId: string; tokensBefore: number }) => ({ summary: "SUMMARY", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore }),
      _getSummarizationRequestAuth: async (model: unknown) => ({ model, apiKey: "k" }),
      _refreshFinalizedContext() {
        this.agent.state.messages = sm.buildSessionProjection().messages as unknown as Array<{ role: string; content?: unknown }>;
      },
    };
    const job = await runBackgroundCompaction(session, 100, { instructions: "s", keepRecentTurns: 4, signal: new AbortController().signal });
    expect(job).not.toBeNull();
    expect(job!.prewarmed).toBe(true);
    expect(JSON.stringify(prewarms[0])).toContain("image/jpeg");
    expect(() => job!.commit()).not.toThrow();
    const after = JSON.stringify(session.agent.state.messages);
    expect(after).toContain("SUMMARY");
    expect(after).toContain("TURN-12");
  });
});

// ---- 2. a new plan does not cut itself on what the model was just woken for -----------------------------------------------

describe("a new plan inherits the known threats", () => {
  const chaser = (id: number, distance = 6) => ({ id, distance, x: HOME.x + distance, y: HOME.y, targetsPlayer: true });

  test("the zombie that was already after the character does not cut the new plan after a few ms; a newcomer still does", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([chaser(1)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 2 } }] }));
    await sleep(150);
    expect(wakes).toHaveLength(0);
    expect(exec.planView?.nodes[0]?.state).toBe("current");
    bridge.setZombies([chaser(1), chaser(2, 7)]);
    await until(() => wakes.length === 1, 1_500, "the newcomer's wake");
    expect(wakes[0]).toMatchObject({ event: "spotted", source: "live" });
  });

  test("a zombie that closes in to arm's reach is news again", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([chaser(1)]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 2 } }] }));
    await sleep(80);
    expect(wakes).toHaveLength(0);
    bridge.setZombies([{ ...chaser(1, 1.4), meleeReachable: true }]);
    await until(() => wakes.length === 1, 1_500, "the zombie_1 wake");
    expect(wakes[0]!.event).toBe("zombie_1");
  });

  test("a zombie already on the character when the plan starts is the baseline too: it does not cut the plan, a second one that steps in does", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([{ ...chaser(1, 1.4), meleeReachable: true }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 2 } }] }));
    await sleep(150);
    expect(wakes).toHaveLength(0);
    bridge.setZombies([{ ...chaser(1, 1.4), meleeReachable: true }, { ...chaser(2, 2.6), meleeReachable: true }]);
    await until(() => wakes.length === 1, 1_500, "the crowd's wake");
    expect(wakes[0]!.event).toBe("zombie_2plus");
  });

  test("a first step that answers the zombie (fight_nearest) is not cut by the one that was already touching", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.setZombies([{ ...chaser(1, 1.0), meleeReachable: true }]);
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "fight_nearest" } }] }));
    await until(() => bridge.attacks.length > 0, 2_000, "the first swing");
    expect(wakes.filter((wake) => wake.source === "live")).toHaveLength(0);
  });

  test("wounds that were already bleeding when the plan started are known; a new one is news", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 2 } }] }));
    await sleep(120);
    expect(wakes).toHaveLength(0);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }, { part: "Head", bleeding: true }];
    await until(() => wakes.length === 1, 1_500, "the new wound");
    expect(wakes[0]!.event).toBe("bleeding");
  });
});

describe("a plan that was just accepted clears the stale plan wake-ups", () => {
  test("PLAN events waiting in the queue are dropped; chat, directives and L0 stay", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const policy = new PolicyStore(null);
    policy.update({ safehouse: { name: "屋", ...HOME, radius: 6 }, tvSchedule: { enabled: false } });
    const events = new EventQueue();
    const engine = new L1Engine({ bridge, policy, events, options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0, planPollMs: 5 } });
    await engine.tick();
    const push = (kind: L2Event["kind"], text: string, key?: string) => events.push({ kind, text, stateSeq: 1, at: 0, key });
    push("PLAN", "old blocked wake", "plan:n3:blocked");
    push("PLAN", "old tail wake", "plan:tail:n3");
    push("CHAT", "阿狸: 在吗");
    push("DIRECTIVE", "去搜屋");
    push("L0", "reflex");
    const submitted = await engine.submitPlan({ title: "等一下", nodes: [{ action: { type: "wait", seconds: 1 } }] });
    expect(submitted.ok).toBe(true);
    expect(events.peek().map((event) => event.kind)).toEqual(["CHAT", "DIRECTIVE", "L0"]);
    await engine.cancelPlan("test over");
  });
});

// ---- 3. nothing is reported as done that the game did not do -----------------------------------------------------------

describe("climb_window only says it climbed when the character is on the other side", () => {
  test("a window that was really crossed is ok", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("window:w", "window", HOME.x, HOME.y, { north: false, climbable: true })];
    bridge.windowDestinations.set("window:w", { x: HOME.x - 1.5, y: HOME.y, buildingId: 9 });
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:w" } }] }));
    await until(() => wakes.length > 0, 8_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(wakes[0]!.note).toContain("做完了");
  }, 12_000);

  test("actions over, same side of the window, same indoors/outdoors: blocked, climb_no_effect, never a lie", async () => {
    const { bridge, exec, wakes } = rig();
    // the window is accepted by the game and nothing moves the character (a closed, stuck or blocked window)
    bridge.doorList = [door("window:w", "window", HOME.x, HOME.y, { north: false, climbable: true })];
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "翻窗", action: { type: "climb_window", key: "window:w" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 9_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked", source: "result" });
    expect(wakes[0]!.note).toContain("没翻过去（窗户可能关着、上锁或被挡住了）");
    expect(exec.planView?.nodes[0]?.state).toBe("current");
    expect(exec.planView?.thinking).toBe(true);
  }, 12_000);
});

describe("door steps are read back from the game", () => {
  test("a lock thrown from the street is dropped by the game: blocked, door_no_effect words", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.isOutside = true;
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, {})];
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "锁门", action: { type: "door", key: "door:front", op: "lock", preferSide: "any" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("门没锁上");
    expect(bridge.doorList[0]!.locked).toBe(false);
  });

  test("a door that really closed is ok; doorReached knows every op", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } })];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "door", key: "door:front", op: "close" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(doorReached("open", { open: true, locked: false, curtainOpen: false })).toBe(true);
    expect(doorReached("close", { open: true, locked: false, curtainOpen: false })).toBe(false);
    expect(doorReached("lock", { open: false, locked: true, curtainOpen: false })).toBe(true);
    expect(doorReached("unlock", { open: false, locked: true, curtainOpen: false })).toBe(false);
    expect(doorReached("curtain_close", { open: false, locked: false, curtainOpen: false })).toBe(true);
    expect(doorReached("curtain_open", { open: false, locked: false, curtainOpen: false })).toBe(false);
  });
});

describe("loot_nearby and store_loot count only what really moved", () => {
  const silentTransfer = (bridge: FakeBridge) => {
    bridge.transferItem = async (args) => {
      bridge.calls.push({ name: "transferItem", args });
      return { ok: true, accepted: true };
    };
  };

  test("the game cancels every pick-up (a wall in the way): nothing taken, blocked, not 'took 3 items'", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.containerList = [container("container:box", "crate", HOME.x + 1, HOME.y, 50, [item(5, "Hammer", "Hammer", "Tool", 1), item(6, "Nail", "Nails", "Tool", 0.2)])];
    silentTransfer(bridge);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "翻箱", action: { type: "loot_nearby", containerKey: "container:box" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("没进到背包");
    expect(bridge.inventoryItems).toHaveLength(0);
  });

  test("the game cancels every put-down: nothing stored, blocked", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.inventoryItems = [item(11, "Hammer", "Hammer", "Tool", 1), item(12, "Nail", "Nails", "Tool", 0.2)];
    bridge.containerList = [container("container:box", "crate", HOME.x + 1, HOME.y, 50, [])];
    silentTransfer(bridge);
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "放箱", action: { type: "store_loot", containerKey: "container:box" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("一件也没放进去");
  });

  test("a real transfer is still counted (loot and store)", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.containerList = [container("container:box", "crate", HOME.x + 1, HOME.y, 50, [item(5, "Hammer", "Hammer", "Tool", 1)])];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "loot_nearby", containerKey: "container:box" } }, { id: "n2", action: { type: "store_loot", containerKey: "container:box" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(bridge.find("container:box")!.items).toHaveLength(1);
  });
});

describe("bandage and craft are read back from the game", () => {
  test("a bandage the game cancelled leaves the wound bleeding: blocked, not 'bandaged'", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.inventoryItems = [item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } })];
    bridge.bandage = async () => {
      bridge.calls.push({ name: "bandage" });
      return { ok: true, accepted: true };
    };
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "包扎", action: { type: "bandage" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("伤口没有好转");
  });

  test("a real bandage is ok", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.inventoryItems = [item(70, "Bandage", "Bandage", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } })];
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "bandage" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
  });

  test("a craft that left the pack exactly as it was is blocked with craft_no_effect words", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.craftRecipeList = [{ name: "RipClothing", displayName: "撕开衣服", category: "Misc", timeTicks: 10, canPerform: true, inputsSummary: "x", outputsSummary: "y" }];
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", action: { type: "craft", recipe: "RipClothing", label: "撕开衣服" }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "blocked" });
    expect(wakes[0]!.note).toContain("没做成");
  });
});

// ---- 4. the route box: no green tick on a blocked step, no English under it ------------------------------------------

describe("the route box tells the truth", () => {
  test("a step that came back blocked stays the current (orange, thinking) node, not a green done one", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.stuckWalks = 3;
    exec.load(plan({ default_while_thinking: "stand_still", nodes: [{ id: "n1", label: "走到开着的门", action: { type: "move_to", x: HOME.x + 5, y: HOME.y }, on: { blocked: "ask_l2:stand_still" } }, { id: "n2", label: "进门", action: { type: "wait", seconds: 0.05 } }] }));
    await until(() => wakes.length > 0, 5_000, "the wake");
    const view = exec.planView!;
    expect(view.thinking).toBe(true);
    expect(view.nodes[0]!.state).toBe("current");
    expect(view.nodes[1]!.state).toBe("pending");
    expect(view.triggerNote).toContain("被挡住");
    expect(view.triggerNote).not.toMatch(/pathfinding|failed|aborted|tiles|moved less/i);
    expect(view.triggerNote ?? "").not.toMatch(/[A-Za-z]{4,}/);
  });

  test("a finished step stays green; a plan that ended well shows done", async () => {
    const { exec, wakes } = rig();
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "wait", seconds: 0.05 } }, { id: "n2", action: { type: "move_to", x: HOME.x + 1, y: HOME.y } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(exec.planView!.nodes.map((node) => node.state)).toEqual(["done", "done"]);
  });

  test("viewerNote cuts the engine's English out of any note, however the older text was written", () => {
    const old = "第 1 步「走到开着的那扇门」遇到“被挡住”（走路结果：failed（pathfinding ended 2.8 tiles short of the target）；路走不通，离目标还差 2.8 米，多半被门、家具挡住）";
    const shown = viewerNote(old)!;
    expect(shown).toContain("被挡住");
    expect(shown).toContain("离目标还差 2.8 米");
    expect(shown).not.toMatch(/pathfinding|failed|tiles/i);
    expect(viewerNote("pathfinding ended 2.8 tiles short of the target")).toBeNull();
    expect(viewerNote(null)).toBeNull();
  });

  test("the overlay's last guard filters the same way", () => {
    const text = overlay.viewerText("第 1 步「走到门」遇到“被挡住”（failed（pathfinding ended 2.8 tiles short of the target）；前面被墙挡住了，离目标还差 2.8 米）")!;
    expect(text).toContain("前面被墙挡住了");
    expect(text).not.toMatch(/pathfinding|failed|tiles/i);
    const reason = overlay.planReason({ plan: { thinking: true, triggerNote: "pathfinding ended 2.8 tiles short", reason: "绕北边进去", dmnLabel: null, nodes: [] }, evolution: null } as never);
    expect(reason.text).toBe("绕北边进去");
  });
});

describe("the system prompt teaches how to read the picture", () => {
  test("it names the isometric directions and tells the model to go straight to the exact key", async () => {
    const { SYSTEM_PROMPT } = await import("../src/prompt");
    expect(SYSTEM_PROMPT).toContain("左上 = 西（x 减小）");
    expect(SYSTEM_PROMPT).toContain("右上 = 北（y 减小）");
    expect(SYSTEM_PROMPT).toContain("右下 = 东（x 增大）");
    expect(SYSTEM_PROMPT).toContain("左下 = 南（y 增大）");
    expect(SYSTEM_PROMPT).toContain("角色在画面正中");
    expect(SYSTEM_PROMPT).toContain("别每隔 6 格拆成碎步盲试");
  });
});

describe("climb_window into: never climbs back to where the character already is", () => {
  test("already on the wanted side: ok without touching the window; the other side still climbs", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.doorList = [door("window:w", "window", HOME.x, HOME.y, { north: false, climbable: true })];
    bridge.windowDestinations.set("window:w", { x: HOME.x - 1.5, y: HOME.y, buildingId: 9 });
    // indoors already, asked to get in: nothing to do
    bridge.player.isOutside = false;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:w", into: "inside" } }] }));
    await until(() => wakes.length > 0, 3_000, "the wake");
    expect(wakes[0]).toMatchObject({ event: "ok" });
    expect(bridge.called("climbWindow")).toHaveLength(0);
    expect(exec.planView?.nodes[0]?.state).toBe("done");
    // outdoors, asked to get in: the climb happens
    bridge.player.isOutside = true;
    exec.load(plan({ nodes: [{ id: "n1", action: { type: "climb_window", key: "window:w", into: "inside" } }] }));
    await until(() => bridge.called("climbWindow").length === 1, 3_000, "the climb");
    await until(() => wakes.length > 1, 3_000, "the second wake");
    expect(wakes[1]).toMatchObject({ event: "ok" });
  });

  test("into only takes inside / outside", () => {
    expect(compilePlan({ nodes: [{ action: { type: "climb_window", key: "window:w", into: "sideways" } }] }).ok).toBe(false);
    const ok = compilePlan({ nodes: [{ action: { type: "climb_window", key: "window:w", into: "Inside" } }] });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.plan.nodes[0]!.action).toEqual({ type: "climb_window", key: "window:w", into: "inside" });
  });
});
