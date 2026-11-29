import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { llmHeaders, LLM_PROVIDER_ID, type LlmConfig } from "./llm";

export interface LlmModelSetup {
  modelRuntime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
}

/**
 * Registers the configured OpenAI-compatible endpoint as a pi provider. Limits (contextWindow, maxTokens) come from
 * `runtime/.env`; the endpoint speaks `openai-completions` at `baseUrl`.
 */
export async function createLlmModel(options: {
  llm: LlmConfig;
  sessionId: string;
  dataDir: string;
}): Promise<LlmModelSetup> {
  const { llm, sessionId, dataDir } = options;
  const agentDir = join(dataDir, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider(LLM_PROVIDER_ID, {
    name: "pz-agent",
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey,
    authHeader: true,
    api: "openai-completions",
    headers: llmHeaders(llm, sessionId),
    models: [
      {
        id: llm.model,
        name: llm.model,
        reasoning: true,
        input: llm.vision ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: llm.contextWindow,
        maxTokens: llm.maxOutputTokens,
        compat: { thinkingFormat: llm.thinkingFormat === "none" ? undefined : llm.thinkingFormat, requiresReasoningContentOnAssistantMessages: llm.reasoningReplay },
      },
    ],
  });
  const model = modelRuntime.getModel(LLM_PROVIDER_ID, llm.model);
  if (!model) throw new Error(`pi did not register ${llm.model} under ${LLM_PROVIDER_ID}`);
  return { modelRuntime, model };
}
