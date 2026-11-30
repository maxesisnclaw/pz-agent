import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBilibiliConfig, type BilibiliConfig } from "./bilibili-danmaku";
import type { LlmConfig } from "./llm";
import { loadLivehimeConfig, type LivehimeConfig } from "./livehime-ipc";
import { loadPingConfig, type PingConfig } from "./maintainer-ping";
import { loadObsConfig, type ObsConfig } from "./obs-controller";
import type { TokenPrice } from "./token-cost";

export const RUNTIME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal dotenv reader: KEY=VALUE lines, `#` comments, optional surrounding quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

export interface RuntimeConfig {
  /** The OpenAI-compatible endpoint the L2 brain talks to. */
  llm: LlmConfig;
  bridgeUrl: string;
  controlHost: string;
  controlPort: number;
  controlToken: string;
  dataDir: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high";
  /** Fraction of the context window after which a compaction is *requested* (it still waits for a safe point). */
  compactSoftRatio: number;
  /** Absolute context size (tokens) at which a background compaction starts; the trigger is `min(window * ratio, this)`. 0 = ratio only. */
  compactSoftTokens: number;
  /** Recent turns a compaction keeps verbatim. */
  compactKeepRecentTurns: number;
  /** Tokens of recent conversation kept verbatim by a compaction. */
  compactKeepRecentTokens: number;
  heartbeatMs: number;
  tickMs: number;
  /** Death → new world countdown (`PZ_RESPAWN_DELAY_MS`); the ledger default is five minutes. */
  respawnDelayMs: number;
  /** Per-million-token prices of the configured model, for the rolling 24 h spend figure. */
  price: TokenPrice;
  /** Display currency of that figure: `local = usd * currencyRate`, printed with `currencySymbol`. */
  currencyRate: number;
  currencySymbol: string;
  /** OBS scene control; `obs.url` null = off. */
  obs: ObsConfig;
  /** Attach OBS's clean game still to every L2 wake-up when the model reads images (`PZ_VISION_CAPTURE`, default on; `false` for headless runs). */
  visionCapture: boolean;
  /** Bilibili Livehime IPC link; `livehime.enabled` false = the module stays idle and touches nothing. */
  livehime: LivehimeConfig;
  /** Bilibili live-room danmaku (`PZ_BILIBILI_*`); `bilibili.roomId` null = the module stays idle and opens nothing. */
  bilibili: BilibiliConfig;
  /** "Come and take a look" doorbell to the maintainer (`PZ_PING_*`); `ping.url` null = the press is only logged. */
  ping: PingConfig;
}

const numberOr = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return value === undefined || value.trim() === "" || Number.isNaN(parsed) ? fallback : parsed;
};

export function loadConfig(envOverrides: Record<string, string | undefined> = {}, envFile: string | null = join(RUNTIME_ROOT, ".env")): RuntimeConfig {
  const fileValues = envFile && existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  const read = (key: string): string | undefined => envOverrides[key] ?? process.env[key] ?? fileValues[key];
  const require = (key: string): string => {
    const value = read(key);
    if (!value) throw new Error(`missing ${key}: set it in runtime/.env`);
    return value;
  };
  const trimmed = (key: string): string | undefined => {
    const value = read(key)?.trim();
    return value ? value : undefined;
  };
  return {
    llm: {
      baseUrl: require("PZ_LLM_BASE_URL").replace(/\/+$/, ""),
      apiKey: require("PZ_LLM_API_KEY"),
      model: require("PZ_LLM_MODEL"),
      contextWindow: numberOr(read("PZ_LLM_CONTEXT_WINDOW"), 128_000),
      maxOutputTokens: numberOr(read("PZ_LLM_MAX_OUTPUT_TOKENS"), 8_192),
      vision: trimmed("PZ_LLM_VISION") === "true",
      thinkingFormat: (trimmed("PZ_LLM_THINKING_FORMAT") as LlmConfig["thinkingFormat"] | undefined) ?? "deepseek",
      reasoningReplay: trimmed("PZ_LLM_REASONING_REPLAY") !== "false",
      sessionHeader: trimmed("PZ_LLM_SESSION_HEADER") ?? "X-PZ-Session",
    },
    bridgeUrl: (read("PZ_BRIDGE_URL") ?? "http://127.0.0.1:18799").replace(/\/+$/, ""),
    controlHost: read("PZ_CONTROL_HOST") ?? "0.0.0.0",
    controlPort: numberOr(read("PZ_CONTROL_PORT"), 18899),
    controlToken: require("PZ_CONTROL_TOKEN"),
    dataDir: read("PZ_DATA_DIR") ? resolve(read("PZ_DATA_DIR")!) : join(RUNTIME_ROOT, "data"),
    thinkingLevel: (read("PZ_THINKING_LEVEL") as RuntimeConfig["thinkingLevel"] | undefined) ?? "low",
    compactSoftRatio: numberOr(read("PZ_COMPACT_SOFT_RATIO"), 0.6),
    compactSoftTokens: numberOr(read("PZ_COMPACT_SOFT_TOKENS"), 240_000),
    compactKeepRecentTurns: Math.max(1, Math.round(numberOr(read("PZ_COMPACT_KEEP_RECENT_TURNS"), 4))),
    compactKeepRecentTokens: numberOr(read("PZ_COMPACT_KEEP_RECENT_TOKENS"), 4000),
    heartbeatMs: numberOr(read("PZ_HEARTBEAT_MS"), 10 * 60_000),
    tickMs: numberOr(read("PZ_TICK_MS"), 350),
    respawnDelayMs: numberOr(read("PZ_RESPAWN_DELAY_MS"), 300_000),
    price: {
      inputPerM: numberOr(read("PZ_PRICE_INPUT_PER_M"), 0),
      outputPerM: numberOr(read("PZ_PRICE_OUTPUT_PER_M"), 0),
      cacheReadPerM: numberOr(read("PZ_PRICE_CACHE_READ_PER_M"), 0),
      cacheWritePerM: numberOr(read("PZ_PRICE_CACHE_WRITE_PER_M"), 0),
    },
    currencyRate: numberOr(read("PZ_CURRENCY_RATE"), 1),
    currencySymbol: trimmed("PZ_CURRENCY_SYMBOL") ?? "$",
    obs: loadObsConfig(read),
    visionCapture: trimmed("PZ_VISION_CAPTURE") !== "false",
    livehime: loadLivehimeConfig(read),
    bilibili: loadBilibiliConfig(read),
    ping: loadPingConfig(read),
  };
}
