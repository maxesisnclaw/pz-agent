/**
 * The OpenAI-compatible endpoint the L2 brain talks to: an address, a key, a model id and the model's own limits.
 * Everything here comes from `runtime/.env`, so any provider that speaks `openai-completions` works.
 */

export interface LlmConfig {
  /** Base URL of the API, without a trailing slash (e.g. `https://api.deepseek.com/v1`). */
  baseUrl: string;
  apiKey: string;
  /** The model id sent in the request body. */
  model: string;
  /** Passed to pi unchanged; must be the model's real window or compaction fires too late. */
  contextWindow: number;
  maxOutputTokens: number;
  vision: boolean;
  /** How the endpoint streams its reasoning: `deepseek` (`reasoning_content`), `openai` (`reasoning`) or `none`. */
  thinkingFormat: "deepseek" | "openai" | "none";
  /** True when the endpoint rejects an assistant turn whose reasoning content was not replayed. */
  reasoningReplay: boolean;
  /** Header carrying the stable session id; some endpoints use it to keep prompt-cache affinity. */
  sessionHeader: string;
}

export const LLM_PROVIDER_ID = "pz-agent-llm";

export function llmHeaders(llm: LlmConfig, sessionId: string): Record<string, string> {
  return { [llm.sessionHeader]: sessionId };
}
