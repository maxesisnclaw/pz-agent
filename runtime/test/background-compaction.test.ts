import { describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runBackgroundCompaction, tokensOfRecentTurns } from "../src/compaction-bg";
import { loadConfig } from "../src/config";
import { compactThreshold, L2Brain, type BackgroundCompaction, type BackgroundCompactionRequest, type BrainSession, type SessionNote } from "../src/l2-brain";
import { makeRig, sleep, until } from "./harness";

// ---- the brain: when it starts, how often, and that the swap only ever happens between two runs -----------------------

class BgSession implements BrainSession {
  systemPrompt = "fixed";
  /** The conversation as the model would see it: one entry per finished run. */
  context: string[] = [];
  tokens = 1_000;
  promptMs = 20;
  active = 0;
  started = 0;
  prewarmed = 0;
  commits = 0;
  commitWhileActive = 0;
  aborted = 0;
  failWith: string | null = null;
  gate: Promise<void>;
  release!: () => void;
  listeners = new Set<(note: SessionNote) => void>();

  constructor() {
    this.gate = new Promise<void>((resolve) => (this.release = resolve));
  }

  async prompt(text: string) {
    this.active += 1;
    await sleep(this.promptMs);
    this.context.push(text.match(/e\d+/)?.[0] ?? text);
    this.active -= 1;
  }
  async compact(): Promise<{ tokensBefore?: number }> {
    throw new Error("the stop-the-world path must not be used when a background one exists");
  }
  async beginBackgroundCompaction(request: BackgroundCompactionRequest): Promise<BackgroundCompaction | null> {
    this.started += 1;
    const cut = this.context.length; // locked now: everything before it is summarised, whatever comes later is kept
    request.signal.addEventListener("abort", () => (this.aborted += 1));
    await this.gate;
    if (this.failWith) throw new Error(this.failWith);
    this.prewarmed += 1; // the pre-warm request goes out after the summary exists and before the swap is offered
    return {
      tokensBefore: 300_000,
      summaryChars: 40,
      prewarmed: true,
      keptTurnsRequested: request.keepRecentTurns,
      commit: () => {
        if (this.active > 0) this.commitWhileActive += 1;
        this.commits += 1;
        const kept = this.context.slice(Math.max(0, cut - request.keepRecentTurns));
        const added = this.context.length - cut;
        this.context = ["SUMMARY", ...kept];
        this.tokens = 300;
        return { entriesAddedDuringSummary: added };
      },
    };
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

const ev = (n: number) => ({ kind: "CHAT" as const, text: `e${n}`, stateSeq: 1, at: 0 });

function bgRig(options: Partial<ConstructorParameters<typeof L2Brain>[0]["options"] & object> = {}) {
  const rig = makeRig();
  const session = new BgSession();
  const brain = new L2Brain({ session, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 5, heartbeatMs: 60_000, safePointCheckMs: 10, ...options } });
  brain.start();
  const run = async (n: number) => {
    const before = session.context.length;
    rig.events.push(ev(n));
    await until(() => session.context.length > before || session.context.at(0) === "SUMMARY", 3_000, `run e${n}`);
    await brain.whenIdle();
  };
  return { ...rig, session, brain, run };
}

describe("the soft token limit", () => {
  test("the trigger is the smaller of the window's share and the absolute limit; 0 switches the absolute limit off", () => {
    expect(compactThreshold(1_000_000, { compactSoftRatio: 0.6, compactSoftTokens: 240_000 })).toBe(240_000);
    expect(compactThreshold(128_000, { compactSoftRatio: 0.6, compactSoftTokens: 240_000 })).toBe(76_800);
    expect(compactThreshold(1_000_000, { compactSoftRatio: 0.6, compactSoftTokens: 0 })).toBe(600_000);
  });

  test("PZ_COMPACT_SOFT_TOKENS defaults to 240000 and reads the environment; the real window is never touched", () => {
    const base = { PZ_LLM_BASE_URL: "http://x", PZ_LLM_API_KEY: "k", PZ_LLM_MODEL: "m", PZ_CONTROL_TOKEN: "t", PZ_LLM_CONTEXT_WINDOW: "1000000" };
    const fallback = loadConfig(base, null);
    expect(fallback.compactSoftTokens).toBe(240_000);
    expect(fallback.compactKeepRecentTurns).toBe(4);
    expect(fallback.llm.contextWindow).toBe(1_000_000);
    const custom = loadConfig({ ...base, PZ_COMPACT_SOFT_TOKENS: "50000", PZ_COMPACT_KEEP_RECENT_TURNS: "6" }, null);
    expect(custom.compactSoftTokens).toBe(50_000);
    expect(custom.compactKeepRecentTurns).toBe(6);
    expect(custom.llm.contextWindow).toBe(1_000_000);
  });
});

describe("background compaction in the brain", () => {
  test("past the limit the summary is made while the game keeps running; turns written meanwhile survive the swap, which happens between runs", async () => {
    const { session, brain, events, run } = bgRig();
    for (let n = 1; n <= 6; n++) await run(n);
    expect(session.started).toBe(0);

    session.tokens = 300_000; // over the 240k limit
    await run(7);
    await until(() => session.started === 1, 1_000, "the background compaction to start");
    expect(brain.status().backgroundCompaction).toMatchObject({ state: "summarising" });

    // the summary is still being written: the brain keeps answering on the old context, nothing stops
    session.promptMs = 60;
    events.push(ev(8));
    await until(() => session.context.includes("e8"), 2_000, "run e8 during the summary");
    events.push(ev(9));
    await sleep(25); // run e9 is under way ...
    expect(session.active).toBe(1);
    session.release(); // ... when the summary and its pre-warm finish: the swap waits for the run boundary
    await until(() => session.commits === 1, 3_000, "the swap");
    await brain.whenIdle();

    expect(session.commitWhileActive).toBe(0);
    expect(session.prewarmed).toBe(1);
    // [summary] + the newest 4 of the 7 turns that existed when the cut was locked + everything written after it
    expect(session.context).toEqual(["SUMMARY", "e4", "e5", "e6", "e7", "e8", "e9"]);
    expect(brain.status().compactions.at(-1)).toMatchObject({ ok: true, mode: "background", prewarmed: true, addedDuringSummary: 2 });
    expect(brain.status().backgroundCompaction).toBeNull();
    await brain.stop();
  });

  test("at most one summary at a time, however many runs cross the limit meanwhile", async () => {
    const { session, brain, run } = bgRig();
    session.tokens = 300_000;
    for (let n = 1; n <= 4; n++) await run(n);
    expect(session.started).toBe(1);
    session.release();
    await until(() => session.commits === 1, 2_000, "the swap");
    expect(session.started).toBe(1);
    await brain.stop();
  });

  test("a summary that is ready while the brain is idle is swapped in at once", async () => {
    const { session, brain, run } = bgRig();
    for (let n = 1; n <= 5; n++) await run(n);
    session.tokens = 300_000;
    await run(6);
    await until(() => session.started === 1, 1_000, "start");
    await brain.whenIdle();
    session.release();
    await until(() => session.commits === 1, 2_000, "the idle swap");
    expect(session.context).toEqual(["SUMMARY", "e3", "e4", "e5", "e6"]);
    await brain.stop();
  });

  test("a failed summary backs off instead of retrying every run, and the game never noticed", async () => {
    const { session, brain, run } = bgRig({ compactRetryMs: 60_000 });
    session.failWith = "summary model unavailable";
    session.tokens = 300_000;
    await run(1);
    session.release();
    await until(() => brain.status().compactions.length === 1, 2_000, "the failure record");
    await run(2);
    await run(3);
    expect(session.started).toBe(1);
    expect(brain.status().compactions[0]).toMatchObject({ ok: false, mode: "background", error: "summary model unavailable" });
    expect(session.context).toEqual(["e1", "e2", "e3"]);
    await brain.stop();
  });

  test("stopping the brain drops a summary that is still being made: nothing is swapped into a dead session", async () => {
    const { session, brain, run } = bgRig();
    session.tokens = 300_000;
    await run(1);
    await until(() => session.started === 1, 1_000, "start");
    await brain.stop();
    expect(session.aborted).toBe(1);
    session.release();
    await sleep(50);
    expect(session.commits).toBe(0);
  });

  test("a session without background support still falls back to the safe-point compaction", async () => {
    const rig = makeRig();
    let compactions = 0;
    const plain: BrainSession = {
      systemPrompt: "x",
      prompt: async () => undefined,
      compact: async () => {
        compactions += 1;
        return { tokensBefore: 1 };
      },
      contextUsage: () => ({ tokens: 300_000, contextWindow: 1_000_000 }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    const brain = new L2Brain({ session: plain, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 5, heartbeatMs: 60_000, safePointCheckMs: 10 } });
    brain.start();
    rig.events.push(ev(1));
    await rig.engine.tick();
    await until(() => compactions === 1, 3_000, "the safe-point fallback");
    await brain.stop();
  });
});

// ---- the pi session: real session entries, a fake model -----------------------------------------------------------

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() });
const assistant = (text: string) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
  api: "openai-completions",
  provider: "t",
  model: "m",
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop" as const,
  timestamp: Date.now(),
});
const filler = (label: string) => `${label} ${"字".repeat(380)}`;

function piRig() {
  const sm = SessionManager.inMemory("/tmp/pz-agent-test");
  sm.appendMessage({ role: "system", content: "SYS PROMPT", timestamp: 0 } as never);
  const calls = { summaries: 0, prewarms: [] as Array<{ context: { messages: Array<{ role: string; content?: unknown }> }; options: Record<string, unknown> }> };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const session = {
    model: { id: "m" },
    settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 1000, keepRecentTokens: 100 }) },
    sessionManager: sm,
    isStreaming: false,
    agent: {
      sessionId: "pz-session",
      state: { thinkingLevel: "low", messages: [{ role: "system", content: "SYS PROMPT", timestamp: 0 }] as Array<{ role: string; content?: unknown; timestamp?: number }> },
      streamFunction: async (_model: unknown, context: { messages: Array<{ role: string; content?: unknown; timestamp?: number }> }, options: Record<string, unknown>) => {
        calls.prewarms.push({ context, options });
        return { result: async () => ({ usage: { cacheRead: 11 } }) };
      },
    },
    _runDefaultCompaction: async (preparation: { firstKeptEntryId: string; tokensBefore: number }) => {
      calls.summaries += 1;
      await gate;
      return { summary: "SUMMARY-OF-THE-OLD-DAYS", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore };
    },
    _getSummarizationRequestAuth: async (model: unknown) => ({ model, apiKey: "key" }),
    _refreshFinalizedContext() {
      this.agent.state.messages = sm.buildSessionProjection().messages as unknown as Array<{ role: string; content?: unknown }>;
    },
  };
  const turn = (n: number) => {
    sm.appendMessage(user(filler(`USER-TURN-${n}`)) as never);
    sm.appendMessage(assistant(filler(`ASSISTANT-TURN-${n}`)) as never);
  };
  return { sm, session, calls, release, turn };
}

const textOf = (messages: unknown[]): string => JSON.stringify(messages);

describe("the pi session: background summary, cache pre-warm, atomic replacement", () => {
  test("tokensOfRecentTurns counts from the opening user message of the newest N turns", () => {
    const entries = [
      { type: "message", message: user("a".repeat(400)) },
      { type: "message", message: assistant("b".repeat(400)) },
      { type: "message", message: user("c".repeat(400)) },
      { type: "message", message: assistant("d".repeat(400)) },
    ];
    const one = tokensOfRecentTurns(entries as never, 1);
    const two = tokensOfRecentTurns(entries as never, 2);
    expect(one).toBeGreaterThan(90);
    expect(two).toBeGreaterThan(one * 1.8);
    expect(tokensOfRecentTurns([], 4)).toBe(0);
  });

  test("the cut is locked at the start; turns written during the summary are kept; the new prefix is pre-warmed with max_tokens 1; commit swaps once", async () => {
    const { sm, session, calls, release, turn } = piRig();
    for (let n = 1; n <= 12; n++) turn(n);
    const entriesAtCut = sm.getBranch().length;

    const pending = runBackgroundCompaction(session, 100, { instructions: "summarise", keepRecentTurns: 4, signal: new AbortController().signal });
    await until(() => calls.summaries === 1, 2_000, "the summary call");
    // the game goes on while the summary is being written
    turn(13);
    turn(14);
    release();
    const job = await pending;
    expect(job).not.toBeNull();

    // pre-warm: one request, one token, carrying system prompt + summary + the kept turns + the turns written meanwhile
    expect(calls.prewarms).toHaveLength(1);
    const prewarm = calls.prewarms[0]!;
    expect(prewarm.options.maxTokens).toBe(1);
    // asked in the thinking mode the real runs use: the endpoint's prefix cache is keyed on it
    expect(prewarm.options.reasoning).toBe("low");
    expect(prewarm.context.messages[0]!.role).toBe("system");
    const warmed = textOf(prewarm.context.messages);
    expect(warmed).toContain("SYS PROMPT");
    expect(warmed).toContain("SUMMARY-OF-THE-OLD-DAYS");
    for (const n of [11, 12, 13, 14]) expect(warmed).toContain(`USER-TURN-${n}`);
    expect(warmed).not.toContain("USER-TURN-1 ");
    expect(warmed).not.toContain("USER-TURN-5 ");
    expect(job!.prewarmed).toBe(true);
    expect(job!.prewarmCacheRead).toBe(11);

    // nothing is replaced until commit
    expect(textOf(session.agent.state.messages as never)).not.toContain("SUMMARY-OF-THE-OLD-DAYS");
    const swapped = job!.commit();
    expect(swapped.entriesAddedDuringSummary).toBe(4);
    void entriesAtCut;

    const after = textOf(session.agent.state.messages as never);
    expect(after).toContain("SYS PROMPT");
    expect(after).toContain("SUMMARY-OF-THE-OLD-DAYS");
    for (const n of [9, 10, 11, 12, 13, 14]) expect(after).toContain(`USER-TURN-${n}`);
    expect(after).not.toContain("USER-TURN-1 ");
    expect(after).not.toContain("USER-TURN-2 ");
    // at least the newest four complete old turns are kept verbatim
    for (const n of [9, 10, 11, 12]) expect(after).toContain(`ASSISTANT-TURN-${n}`);
  });

  test("a session in the middle of a run refuses the swap", async () => {
    const { session, release, turn } = piRig();
    for (let n = 1; n <= 12; n++) turn(n);
    release();
    const job = await runBackgroundCompaction(session, 100, { instructions: "s", keepRecentTurns: 4, signal: new AbortController().signal });
    session.isStreaming = true;
    expect(() => job!.commit()).toThrow("between runs");
  });

  test("a pre-warm the provider rejects does not lose the summary", async () => {
    const { session, release, turn, calls } = piRig();
    for (let n = 1; n <= 12; n++) turn(n);
    session.agent.streamFunction = async () => {
      calls.prewarms.length += 0;
      throw new Error("400 max_tokens too small");
    };
    release();
    const job = await runBackgroundCompaction(session, 100, { instructions: "s", keepRecentTurns: 4, signal: new AbortController().signal });
    expect(job).not.toBeNull();
    expect(job!.prewarmed).toBe(false);
    expect(() => job!.commit()).not.toThrow();
  });

  test("an aborted summary yields nothing to swap", async () => {
    const { session, release, turn } = piRig();
    for (let n = 1; n <= 12; n++) turn(n);
    const controller = new AbortController();
    const pending = runBackgroundCompaction(session, 100, { instructions: "s", keepRecentTurns: 4, signal: controller.signal });
    controller.abort();
    release();
    expect(await pending).toBeNull();
  });

  test("a session that is too short to cut says so with null, and the brain falls back", async () => {
    const { session, release, turn } = piRig();
    turn(1);
    release();
    expect(await runBackgroundCompaction(session, 100, { instructions: "s", keepRecentTurns: 4, signal: new AbortController().signal })).toBeNull();
  });
});
