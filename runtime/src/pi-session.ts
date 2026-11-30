import { createAgentSession, createExtensionRuntime, SessionManager, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import type { BrainSession, SessionNote, TokenUsage } from "./l2-brain";
import { createLlmModel } from "./l2-model";
import type { LlmConfig } from "./llm";
import { RUNTIME_ROOT } from "./config";
import { runBackgroundCompaction } from "./compaction-bg";
import { GAME_TOOL_NAMES } from "./l2-tools";
import { SYSTEM_PROMPT } from "./prompt";

export interface PiSessionOptions {
  llm: LlmConfig;
  /** Stable per daemon install: sent as the configured session header, so the endpoint keeps prompt-cache affinity. */
  sessionId: string;
  dataDir: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high";
  /** How much recent conversation survives a compaction verbatim; the rest is summarised. */
  keepRecentTokens: number;
  tools: ToolDefinition[];
  /** Defaults to the constant SYSTEM_PROMPT; the daemon passes SYSTEM_PROMPT + this generation's four-column brief. */
  systemPrompt?: string;
}

/**
 * The pi session with the coding tools switched off and only the game tools registered. pi's own auto-compaction is
 * disabled on purpose: compaction happens only at safe points, driven by the brain.
 */
export async function createPiBrainSession(options: PiSessionOptions): Promise<BrainSession> {
  const { modelRuntime, model } = await createLlmModel({ llm: options.llm, sessionId: options.sessionId, dataDir: options.dataDir });

  // No file discovery: the prompt is exactly SYSTEM_PROMPT (+ the generation brief) + pi's fixed <cwd> block, nothing
  // from disk or the clock.
  const systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
  const resourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };

  const { session } = await createAgentSession({
    cwd: RUNTIME_ROOT,
    agentDir: join(options.dataDir, "pi-agent"),
    model,
    thinkingLevel: options.thinkingLevel,
    modelRuntime,
    resourceLoader,
    tools: [...GAME_TOOL_NAMES],
    customTools: options.tools,
    sessionManager: SessionManager.inMemory(RUNTIME_ROOT),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: options.keepRecentTokens }, retry: { enabled: true, maxRetries: 2 } }),
  });

  return {
    get systemPrompt() {
      return session.systemPrompt;
    },
    prompt: (text, images) => (images && images.length > 0 ? session.prompt(text, { images }) : session.prompt(text)),
    async compact(instructions) {
      const result = await session.compact(instructions);
      return { tokensBefore: result.tokensBefore, summaryChars: result.summary.length };
    },
    async beginBackgroundCompaction(request) {
      return runBackgroundCompaction(session, options.keepRecentTokens, request);
    },
    contextUsage() {
      const usage = session.getContextUsage();
      return usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : undefined;
    },
    subscribe(listener: (note: SessionNote) => void) {
      return session.subscribe((event) => {
        if (event.type === "tool_execution_start") listener({ type: "tool_start", name: event.toolName, args: event.args });
        else if (event.type === "tool_execution_end") listener({ type: "tool_end", name: event.toolName, isError: event.isError, durationMs: event.durationMs, result: resultText(event.result) });
        else if (event.type === "message_end" && event.message.role === "assistant") {
          const message = event.message;
          const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
          const usage = message.usage as (TokenUsage & { reasoning?: number }) | undefined;
          listener({ type: "assistant", text, usage, stopReason: message.stopReason, error: message.errorMessage });
        }
      });
    },
    dispose: () => session.dispose(),
    abort: () => session.abort(),
  };
}

/** The text blocks of a tool result (what the model was told), for the audit log. */
function resultText(result: unknown): string | undefined {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
  return text === "" ? undefined : text;
}
