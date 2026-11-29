import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertLog } from "../src/alerts";
import { ChatOutbox, typingDelayMs } from "../src/chat";
import { RUNTIME_ROOT } from "../src/config";
import { createGameTools, GAME_TOOL_NAMES } from "../src/l2-tools";
import type { LlmConfig } from "../src/llm";
import { createPiBrainSession } from "../src/pi-session";
import { SYSTEM_PROMPT } from "../src/prompt";
import { container, door, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

function toolRig(chatAllowed?: () => boolean) {
  const rig = makeRig();
  const alerts = new AlertLog();
  const outbox = new ChatOutbox(rig.bridge, () => rig.engine.actionBlock(), { typing: { baseMs: 10, perCharMs: 2, jitterMs: 0, maxMs: 100 } });
  const tools = createGameTools({ engine: rig.engine, bridge: rig.bridge, policy: rig.policy, outbox, alerts, viewSeq: () => 0, chatAllowed });
  const run = async (name: string, params: Record<string, unknown> = {}) => {
    if (!rig.engine.isOnline) await rig.engine.tick();
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute("call-1", params as never, undefined, undefined, undefined as never);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { ...rig, alerts, run, tools };
}

describe("L2 game tools", () => {
  test("exactly the thirteen game tools are registered", () => {
    const { tools } = toolRig();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...GAME_TOOL_NAMES].sort());
    expect(tools).toHaveLength(13);
  });

  test("say_chat types with a delay that grows with the text, then sends to the bridge", async () => {
    const { run, bridge } = toolRig();
    const short = await run("say_chat", { text: "1" });
    const long = await run("say_chat", { text: "有 冰箱里还有点 你要的话我给你留着" });
    expect(long.delayMs).toBeGreaterThan(short.delayMs);
    expect(bridge.sentChat).toEqual([{ channel: "all", text: "1" }, { channel: "all", text: "有 冰箱里还有点 你要的话我给你留着" }]);
  });

  test("say_chat stays silent while AI control is paused", async () => {
    const { run, bridge, engine } = toolRig();
    await engine.pause();
    expect(await run("say_chat", { text: "hi" })).toMatchObject({ sent: false });
    expect(bridge.sentChat).toHaveLength(0);
  });

  test("say_chat refuses an unsolicited report: nobody asked, the public chat stays silent", async () => {
    const { run, bridge } = toolRig(() => false);
    expect(await run("say_chat", { text: "这趟清了一栋 拿了10件 都入库了" })).toMatchObject({ ok: false, error: "chat_silent" });
    expect(bridge.sentChat).toHaveLength(0);
  });

  test("typing delay model: reaction + per character + jitter, capped", () => {
    const config = { baseMs: 500, perCharMs: 100, jitterMs: 200, maxMs: 1_000 };
    expect(typingDelayMs("1", config, () => 0)).toBe(600);
    expect(typingDelayMs("一二三四", config, () => 0.5)).toBe(1_000);
    expect(typingDelayMs("x".repeat(100), config, () => 1)).toBe(1_000);
  });

  test("a refused order comes back as data for the model, not as a thrown error", async () => {
    const { run, bridge } = toolRig();
    bridge.setHour(22);
    const reply = await run("start_scavenge", {});
    expect(reply).toMatchObject({ accepted: false, reason: "curfew" });
    expect(reply.liveState.hour).toBe(22);
  });

  test("an accepted order starts the L1 task and the snapshot tool shows it running", async () => {
    const { run, bridge, engine } = toolRig();
    bridge.containerList = [container("obj:a", "counter", HOME.x + 3, HOME.y, 20, [item(1, "Hammer", "Hammer", "Weapon", 1)])];
    bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y)];
    expect(await run("start_scavenge", { thenUnload: false })).toMatchObject({ accepted: true, kind: "scavenge_nearby" });
    const snapshot = await run("get_world_snapshot");
    expect(snapshot.containers[0]).toMatchObject({ key: "obj:a", type: "counter", sample: ["Hammer"] });
    expect(snapshot.doors[0].key).toBe("door:front");
    await until(() => engine.status().task === null, 3_000, "scavenge");
  });

  test("update_wishlist edits the live policy (replace by id, remove by id) and rejects bad entries", async () => {
    const { run, policy } = toolRig();
    await run("update_wishlist", { add: [{ id: "bandage", match: "Bandage", maxCount: 4, mode: "auto_grab" }] });
    await run("update_wishlist", { add: [{ id: "bandage", match: "Bandage", maxCount: 6, mode: "auto_grab" }, { id: "gas", match: "PetrolCan", maxCount: 1, mode: "ask_l2" }] });
    expect(policy.get().wishlist.map((entry) => [entry.id, entry.maxCount])).toEqual([["bandage", 6], ["gas", 1]]);
    await run("update_wishlist", { removeIds: ["gas"] });
    expect(policy.get().wishlist.map((entry) => entry.id)).toEqual(["bandage"]);
    expect(await run("update_wishlist", { add: [{ id: "x", match: "x", maxCount: -1, mode: "auto_grab" }] })).toMatchObject({ ok: false });
  });

  test("push_alert, play_emote and safe_logout reach their targets", async () => {
    const { run, alerts, bridge } = toolRig();
    expect((await run("push_alert", { level: "warn", text: "水快没了" })).ok).toBe(true);
    expect(alerts.unread()[0]).toMatchObject({ level: "warn", text: "水快没了", source: "l2" });
    await run("play_emote", { name: "wavehi" });
    expect(bridge.called("emote")[0]!.args).toBe("wavehi");
    expect(await run("safe_logout", { reason: "test" })).toMatchObject({ ok: true, finalState: "MainScreenState" });
  });
});

const FAKE_LLM: LlmConfig = {
  baseUrl: "http://127.0.0.1:1/never-called",
  apiKey: "test-key",
  model: "y",
  vision: false,
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  thinkingFormat: "deepseek",
  reasoningReplay: false,
  sessionHeader: "X-PZ-Session",
};

describe("system prompt", () => {
  test("is plain constant text: no clock, coordinates or policy values", () => {
    expect(SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(SYSTEM_PROMPT).not.toMatch(/\b\d{1,2}:\d{2}\b/);
    expect(SYSTEM_PROMPT).not.toMatch(/\d{3,}/);
    expect(SYSTEM_PROMPT).toContain("1"); // the few-shot reply
    expect(SYSTEM_PROMPT).toContain("有 冰箱里还有点");
    expect(SYSTEM_PROMPT).toContain("等下我看一眼");
  });

  test("the effective pi prompt is byte-identical across sessions created on different days, and only the game tools are active", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-prompt-"));
    try {
      const rig = toolRig();
      const make = () => createPiBrainSession({ llm: FAKE_LLM, sessionId: "s", dataDir: dir, thinkingLevel: "low", keepRecentTokens: 6000, tools: rig.tools });
      setSystemTime(new Date("2026-01-02T03:04:05Z"));
      const first = await make();
      setSystemTime(new Date("2027-12-30T23:59:59Z"));
      const second = await make();
      setSystemTime();
      expect(first.systemPrompt).toBe(second.systemPrompt);
      expect(first.systemPrompt).toBe(`${SYSTEM_PROMPT}\n\n<cwd>\n${RUNTIME_ROOT.replace(/\\/g, "/")}\n</cwd>`);
      first.dispose();
      second.dispose();
    } finally {
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
