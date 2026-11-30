import { describe, expect, test } from "bun:test";
import { buildBroadcast } from "../src/broadcast";
import { EventQueue } from "../src/events";
import { L1Engine, type DeathFacts } from "../src/l1-engine";
import { L2Brain, type BrainSession, type SessionNote } from "../src/l2-brain";
import { sceneKindFor, type SceneInput } from "../src/obs-controller";
import { PolicyStore } from "../src/policy";
import { FakeBridge } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const ingame: SceneInput = { bridgeReachable: true, inGame: true, gameState: "IngameState", loggedOut: false, paused: false };

describe("the death countdown never leaves PZ-Standby (live 2026-11-30: manual standby was undone by the next tick)", () => {
  test("IngameState + dead is standby on every tick; the next character (dead=false) brings the AI scene back by itself", () => {
    const dead = { ...ingame, dead: true };
    // the same input, tick after tick (engine change, 2 s backstop): never the AI scene
    for (let tick = 0; tick < 10; tick++) expect(sceneKindFor(dead)).toBe("standby");
    expect(sceneKindFor({ ...dead, paused: true })).toBe("standby");
    expect(sceneKindFor({ ...dead, inGame: false, gameState: "MainScreenState", loggedOut: true })).toBe("standby"); // after the early logout: no menu on air
    expect(sceneKindFor({ ...ingame, dead: false })).toBe("ai");
    expect(sceneKindFor(ingame)).toBe("ai"); // callers that do not know about death keep working
  });

  test("the engine reports playerDead from the game's own health answer, and the overlay broadcast follows the same rule", async () => {
    const bridge = new FakeBridge({ multiplayer: false });
    const policy = new PolicyStore(null);
    policy.update({ tvSchedule: { enabled: false } });
    const engine = new L1Engine({ bridge, policy, events: new EventQueue(), options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
    await engine.tick();
    expect(engine.status()).toMatchObject({ dead: false, playerDead: false, gameState: "IngameState" });
    const changes: string[] = [];
    engine.onChange(() => changes.push(`${engine.status().dead}/${engine.status().playerDead}`));
    const realHealth = bridge.health.bind(bridge);
    bridge.health = async () => ({ ...(await realHealth()), playerDead: true });
    await engine.tick();
    // still IngameState in the game, but dead: the stream is told at once
    const status = engine.status();
    expect(status).toMatchObject({ dead: true, playerDead: true, gameState: "IngameState", inGame: true });
    expect(changes.length).toBeGreaterThan(0);
    const input: SceneInput = { bridgeReachable: status.bridgeReachable, inGame: status.inGame, gameState: status.gameState, loggedOut: status.loggedOut, paused: status.paused, dead: Boolean(status.dead || status.playerDead) };
    expect(sceneKindFor(input)).toBe("standby");
    const view = buildBroadcast({ status, state: engine.latestState(), policy: policy.get(), feed: [], explored: { list: () => [] }, shift: engine.shift.summary() });
    expect(view.mode).toBe("standby");
  });
});

describe("single player death: the old L2 session is not woken for a life that is over", () => {
  const facts = async (multiplayer: boolean) => {
    const bridge = new FakeBridge({ multiplayer });
    const policy = new PolicyStore(null);
    policy.update({ tvSchedule: { enabled: false } });
    const events = new EventQueue();
    const deaths: DeathFacts[] = [];
    const engine = new L1Engine({ bridge, policy, events, options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 }, onDeath: (facts) => void deaths.push(facts) });
    await engine.tick();
    events.drain();
    const realHealth = bridge.health.bind(bridge);
    bridge.health = async () => ({ ...(await realHealth()), playerDead: true });
    await engine.tick();
    return { events, deaths };
  };

  test("no '[L0] 角色阵亡' event is queued for the dead character's brain; the cause still reaches the autopsy through onDeath", async () => {
    const { events, deaths } = await facts(false);
    expect(deaths).toHaveLength(1);
    expect(deaths[0]!.cause).toContain("倒下时");
    expect(events.peek().some((event) => event.text.includes("角色阵亡"))).toBe(false);
  });

  test("multiplayer keeps the L0 notice (no autopsy there)", async () => {
    const { events } = await facts(true);
    expect(events.peek().some((event) => event.kind === "L0" && event.text.includes("角色阵亡"))).toBe(true);
  });
});

/** A session whose run only ends when it is aborted (a model that keeps thinking and calling tools). */
class StuckSession implements BrainSession {
  systemPrompt = "x";
  prompts: string[] = [];
  aborts = 0;
  listeners = new Set<(note: SessionNote) => void>();
  private release: (() => void) | null = null;
  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    if (text.startsWith("[DEATH]")) {
      for (const listener of this.listeners) listener({ type: "assistant", text: '{"cause":"被围住"}', stopReason: "endTurn" });
      return;
    }
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
    throw new Error("aborted");
  }
  async abort(): Promise<void> {
    this.aborts += 1;
    this.release?.();
    await sleep(5);
  }
  async compact() {
    return {};
  }
  contextUsage() {
    return { tokens: 10, contextWindow: 1_000_000 };
  }
  subscribe(listener: (note: SessionNote) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  dispose() {}
}

describe("the autopsy takes over from a run that was in flight at the moment of death", () => {
  const rigWithBrain = () => {
    const rig = makeRig();
    const session = new StuckSession();
    const brain = new L2Brain({ session, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 5, heartbeatMs: 60_000 } });
    brain.start();
    return { ...rig, session, brain };
  };
  const push = (rig: ReturnType<typeof rigWithBrain>, text: string) => rig.events.push({ kind: "TASK_DONE", text, stateSeq: 1, at: Date.now() });

  test("the in-flight run is aborted, queued events are dropped, and the autopsy starts at once instead of after the run", async () => {
    const rig = rigWithBrain();
    push(rig, "scavenge done");
    await until(() => rig.session.prompts.length === 1, 2_000, "the old run to start");
    expect(rig.brain.isBusy).toBe(true);
    push(rig, "plan step ended"); // waiting behind the stuck run
    const started = Date.now();
    const answer = await rig.brain.autopsy("facts");
    expect(Date.now() - started).toBeLessThan(1_000); // the stuck run would never have ended on its own
    expect(rig.session.aborts).toBe(1);
    expect(answer).toContain("被围住");
    // the autopsy was the only other prompt: the queued event never became a run
    expect(rig.session.prompts.map((text) => text.slice(0, 7))).toEqual(["[EVENTS", "[DEATH]"]);
    expect(rig.events.size).toBe(0);
    await rig.brain.stop();
  });

  test("an aborted run is not recorded as a model error", async () => {
    const rig = rigWithBrain();
    push(rig, "scavenge done");
    await until(() => rig.session.prompts.length === 1, 2_000, "the old run to start");
    await rig.brain.autopsy("facts");
    const status = rig.brain.status();
    expect(status.lastError).toBeNull();
    expect(status.recentDecisions.some((decision) => decision.kind === "error")).toBe(false);
    await rig.brain.stop();
  });

  test("after the autopsy nothing wakes the dead character's brain again (the logout notice, danmaku, heartbeats)", async () => {
    const rig = rigWithBrain();
    await rig.brain.autopsy("facts");
    const prompts = rig.session.prompts.length;
    push(rig, "safe_logout done");
    rig.brain.kick();
    await sleep(60);
    expect(rig.session.prompts.length).toBe(prompts);
    expect(rig.brain.isBusy).toBe(false);
    await rig.brain.stop();
  });

  test("an idle brain goes straight to the autopsy without an abort", async () => {
    const rig = rigWithBrain();
    const answer = await rig.brain.autopsy("facts");
    expect(answer).toContain("被围住");
    expect(rig.session.aborts).toBe(0);
    await rig.brain.stop();
  });
});
