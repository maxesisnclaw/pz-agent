/**
 * Live endpoint probe: runs the real L2 pi session (fixed system prompt, game tools stubbed out) against the model
 * configured in runtime/.env, on a handful of chat events, and prints timing plus token/cache fields per LLM call.
 * Usage: bun run scripts/llm-probe.ts
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "../src/config";
import { GAME_TOOL_NAMES } from "../src/l2-tools";
import { createPiBrainSession } from "../src/pi-session";

const config = loadConfig();
console.log(JSON.stringify({ step: "config", model: config.llm.model, baseUrl: config.llm.baseUrl, contextWindow: config.llm.contextWindow, maxOutputTokens: config.llm.maxOutputTokens }));

const spoken: string[] = [];
const stubs = GAME_TOOL_NAMES.map((name) =>
  defineTool({
    name,
    label: name,
    description: name === "say_chat" ? "在游戏公屏发一句话" : name === "get_world_snapshot" ? "读取现场（背包、容器）" : `game tool ${name}`,
    parameters: name === "say_chat" ? Type.Object({ text: Type.String() }) : Type.Object({}),
    async execute(_id, params) {
      if (name === "say_chat") spoken.push((params as { text: string }).text);
      const reply = name === "get_world_snapshot" ? { containers: [{ type: "fridge", sample: ["Salami (Fresh)", "Salmon (Fresh, Uncooked)", "Pickle"] }], inventory: [] } : { ok: true };
      return { content: [{ type: "text" as const, text: JSON.stringify(reply) }], details: {} };
    },
  }),
);

const session = await createPiBrainSession({ llm: config.llm, sessionId: "pz-agent-llm-probe", dataDir: config.dataDir, thinkingLevel: config.thinkingLevel, keepRecentTokens: config.compactKeepRecentTokens, tools: stubs as never });
let calls = 0;
session.subscribe((note) => {
  if (note.type === "assistant") {
    calls += 1;
    console.log(JSON.stringify({ step: "llm_call", n: calls, stopReason: note.stopReason, usage: note.usage, error: note.error }));
  } else if (note.type === "tool_start") console.log(JSON.stringify({ step: "tool", name: note.name, args: note.args }));
});

for (const text of ["[EVENTS stateSeq=1]\n[CHAT] 阿狸: 有没有肉", "[EVENTS stateSeq=2]\n[CHAT] 阿狸: 在吗", "[EVENTS stateSeq=3]\n[CHAT] 阿狸: 冰箱里还有啥", "[EVENTS stateSeq=4]\n[CHAT] 阿狸: 有没有罐头", "[EVENTS stateSeq=5]\n[CHAT] 阿狸: 在不在"]) {
  const start = Date.now();
  await session.prompt(text);
  console.log(JSON.stringify({ step: "run", input: text.split("\n")[1], ms: Date.now() - start, spoken: [...spoken], contextUsage: session.contextUsage() }));
}

// compaction ("换代") and a follow-up run on the compacted session
const compactStart = Date.now();
try {
  const result = await session.compact("保留队友的请求和已回复的内容");
  console.log(JSON.stringify({ step: "compact", ms: Date.now() - compactStart, ...result, contextUsage: session.contextUsage() }));
} catch (error) {
  console.log(JSON.stringify({ step: "compact_failed", ms: Date.now() - compactStart, error: (error as Error).message }));
}
const after = Date.now();
await session.prompt("[EVENTS stateSeq=3]\n[CHAT] 阿狸: 还在不");
console.log(JSON.stringify({ step: "run_after_compaction", ms: Date.now() - after, spoken: [...spoken], contextUsage: session.contextUsage() }));
session.dispose();
