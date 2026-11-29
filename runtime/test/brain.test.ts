import { describe, expect, test } from "bun:test";
import { EventQueue, mergeEvents, type L2Event } from "../src/events";
import { L2Brain, type BrainSession, type SessionNote } from "../src/l2-brain";
import { HOME } from "./fake-bridge";
import { makeRig, sleep, until } from "./harness";

const event = (kind: L2Event["kind"], text: string, extra: Partial<L2Event> = {}): L2Event => ({ kind, text, stateSeq: 1, at: 0, ...extra });

describe("event merge queue", () => {
  test("one batch, arrival order, policy updates always at the end, stateSeq header = newest", () => {
    const batch = mergeEvents([event("POLICY_UPDATE", "v2 …", { stateSeq: 4 }), event("CHAT", "阿狸: 在吗", { stateSeq: 5 }), event("TASK_DONE", "scavenge done", { stateSeq: 7 }), event("POLICY_UPDATE", "v3 …", { stateSeq: 8 })])!;
    expect(batch.text.split("\n")).toEqual(["[EVENTS stateSeq=8]", "[CHAT] 阿狸: 在吗", "[TASK_DONE] scavenge done", "[POLICY_UPDATE] v2 …", "[POLICY_UPDATE] v3 …"]);
    expect(batch.stateSeq).toBe(8);
    expect(batch.count).toBe(4);
  });

  test("events with the same key replace each other; a heartbeat is dropped when anything real is waiting", () => {
    const queue = new EventQueue();
    queue.push(event("HEARTBEAT", "idle 1", { key: "hb" }));
    queue.push(event("HEARTBEAT", "idle 2", { key: "hb" }));
    expect(queue.size).toBe(1);
    expect(queue.onlyHeartbeats).toBe(true);
    queue.push(event("CHAT", "hi"));
    const merged = mergeEvents(queue.drain())!;
    expect(merged.text).not.toContain("idle");
    expect(merged.kinds).toEqual(["CHAT"]);
    expect(queue.size).toBe(0);
  });

  test("a lone heartbeat still produces a batch", () => {
    expect(mergeEvents([event("HEARTBEAT", "idle")])!.kinds).toEqual(["HEARTBEAT"]);
    expect(mergeEvents([])).toBeNull();
  });
});

class FakeSession implements BrainSession {
  prompts: string[] = [];
  compactions = 0;
  active = 0;
  maxActive = 0;
  promptMs = 20;
  tokens: number | null = 1_000;
  listeners = new Set<(note: SessionNote) => void>();
  systemPrompt = "fixed";
  async prompt(text: string) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.prompts.push(text);
    for (const listener of this.listeners) listener({ type: "tool_start", name: "say_chat", args: { text: "1" } });
    await sleep(this.promptMs);
    for (const listener of this.listeners) listener({ type: "assistant", text: "", usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, totalTokens: 17 } });
    this.active -= 1;
  }
  async compact() {
    this.compactions += 1;
    this.tokens = 300;
    return { tokensBefore: 900_000 };
  }
  contextUsage() {
    return { tokens: this.tokens, contextWindow: 1_000_000 };
  }
  subscribe(listener: (note: SessionNote) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  dispose() {}
}

function brainRig(options: Partial<ConstructorParameters<typeof L2Brain>[0]["options"]> = {}) {
  const rig = makeRig();
  const session = new FakeSession();
  const brain = new L2Brain({ session, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 25, heartbeatMs: 60_000, safePointCheckMs: 10, ...options } });
  brain.start();
  return { ...rig, session, brain };
}

describe("L2 brain loop", () => {
  test("a burst of events becomes one run, and the text it sees is the merged batch", async () => {
    const { events, session, brain } = brainRig();
    events.push(event("CHAT", "阿狸: 有没有肉"));
    events.push(event("TASK_DONE", "unload done"));
    events.push(event("POLICY_UPDATE", "v2"));
    await until(() => session.prompts.length === 1, 2_000, "first run");
    await brain.whenIdle();
    expect(session.prompts).toHaveLength(1);
    expect(session.prompts[0]).toContain("[CHAT] 阿狸: 有没有肉");
    expect(session.prompts[0]!.endsWith("[POLICY_UPDATE] v2")).toBe(true);
    expect(brain.status().totals).toMatchObject({ input: 10, cacheRead: 5 });
    expect(brain.status().recentDecisions[0]!.text).toContain("say_chat");
    await brain.stop();
  });

  test("never re-entered: events arriving mid-run wait and are merged into the next run", async () => {
    const { events, session, brain } = brainRig();
    session.promptMs = 120;
    events.push(event("CHAT", "first"));
    await until(() => session.prompts.length === 1, 2_000, "run 1 started");
    events.push(event("CHAT", "second"));
    events.push(event("CHAT", "third"));
    await until(() => session.prompts.length === 2, 3_000, "run 2");
    await brain.whenIdle();
    expect(session.maxActive).toBe(1);
    expect(session.prompts[1]).toContain("second");
    expect(session.prompts[1]).toContain("third");
    await brain.stop();
  });

  test("while AI control is paused events wait; after resume they are delivered", async () => {
    const { events, session, brain, engine } = brainRig();
    await engine.pause();
    events.push(event("CHAT", "hello?"));
    await sleep(120);
    expect(session.prompts).toHaveLength(0);
    engine.resume();
    brain.kick();
    await until(() => session.prompts.length === 1, 2_000, "delivery after resume");
    await brain.stop();
  });
});

describe("safe-point compaction", () => {
  test("the flag alone never compacts: not while away from the safehouse, not while a task runs, not with a zombie near", async () => {
    const { session, brain, engine, bridge } = brainRig();
    bridge.moveTo(HOME.x + 40, HOME.y);
    await engine.tick();
    brain.requestCompactWhenSafe("test");
    await sleep(120);
    expect(session.compactions).toBe(0);
    expect(brain.status().needRestCompact).not.toBeNull();

    bridge.moveTo(HOME.x, HOME.y);
    bridge.setZombies([{ distance: 3 }]);
    await engine.tick();
    // the zombie reflex sends it into a shelter task or leaves it locked in; either way it is not a safe point yet
    await sleep(60);
    expect(session.compactions).toBe(0);
    await brain.stop();
  });

  test("once the character is home, idle and unthreatened the compaction runs, the flag clears, and the next event still works", async () => {
    const { session, brain, engine, bridge, events } = brainRig();
    bridge.moveTo(HOME.x + 40, HOME.y);
    await engine.tick();
    brain.requestCompactWhenSafe("control request");
    await sleep(60);
    expect(session.compactions).toBe(0);

    bridge.moveTo(HOME.x, HOME.y);
    await engine.tick();
    await until(() => session.compactions === 1, 2_000, "compaction");
    await brain.whenIdle();
    expect(brain.status().needRestCompact).toBeNull();
    expect(brain.status().compactions[0]).toMatchObject({ ok: true, reason: "control request", tokensBefore: 900_000 });

    events.push(event("CHAT", "还在吗"));
    await until(() => session.prompts.length === 1, 2_000, "event after compaction");
    await brain.stop();
  });

  test("crossing the soft token ratio after a run raises the flag by itself", async () => {
    const { session, brain, events, engine } = brainRig({ compactSoftRatio: 0.6 });
    session.tokens = 650_000;
    events.push(event("CHAT", "ping"));
    await until(() => session.prompts.length === 1, 2_000, "run");
    await brain.whenIdle();
    await engine.tick();
    await until(() => session.compactions === 1, 3_000, "automatic compaction at the safe point");
    await brain.stop();
  });

  test("a compaction that fails (pi: session too small) keeps the flag and backs off instead of retrying every second", async () => {
    const { session, brain, engine } = brainRig({ compactRetryMs: 60_000 });
    session.compact = async () => {
      session.compactions += 1;
      throw new Error("Nothing to compact (session too small)");
    };
    await engine.tick();
    brain.requestCompactWhenSafe("test");
    await until(() => session.compactions === 1, 2_000, "first attempt");
    await sleep(150);
    expect(session.compactions).toBe(1);
    expect(brain.status().needRestCompact).not.toBeNull();
    expect(brain.status().compactions[0]).toMatchObject({ ok: false, error: "Nothing to compact (session too small)" });
    await brain.stop();
  });

  test("an event arriving during the compaction waits for it and is handled right after", async () => {
    const { session, brain, engine, events } = brainRig();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    session.compact = async () => {
      session.compactions += 1;
      await gate;
      return { tokensBefore: 1 };
    };
    await engine.tick();
    brain.requestCompactWhenSafe("test");
    await until(() => session.compactions === 1, 2_000, "compaction started");
    events.push(event("CHAT", "during compaction"));
    await sleep(80);
    expect(session.prompts).toHaveLength(0);
    release();
    await until(() => session.prompts.length === 1, 2_000, "prompt after compaction");
    await brain.stop();
  });
});
