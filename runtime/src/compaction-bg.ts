import { convertToLlm, estimateTokens, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { BackgroundCompaction, BackgroundCompactionRequest } from "./l2-brain";

/**
 * Background compaction of a live pi session: summarise the old part of the conversation while the session keeps
 * answering, warm the provider's prompt cache for the shortened context, and replace the context in one synchronous step
 * when the brain is between two runs.
 *
 * pi's own `session.compact()` aborts the running agent and blocks on the summary call (the whole game waits for it);
 * here only the three pieces that need no running agent are used — `prepareCompaction` (where to cut), the default
 * summary generator, and `sessionManager.appendCompaction` + the finalized-context refresh that `compact()` itself ends
 * with. The compaction entry is appended at the END of the branch and points at `firstKeptEntryId`, which is exactly the
 * shape pi projects as `[summary] + everything from the cut up to now + whatever comes after`: runs that finish while the
 * summary is still being written are kept, never lost.
 *
 * pi keeps `prepareCompaction` and the private helpers off its public surface, so they are reached through the loaded
 * module and the session object; a pi version without them makes this return null and the brain falls back to the
 * stop-the-world `session.compact()` at a safe point.
 */

interface PiCompactionPreparation {
  firstKeptEntryId: string;
  tokensBefore: number;
  messagesToSummarize: unknown[];
  turnPrefixMessages: unknown[];
}

interface PiSummaryResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: unknown;
  details?: unknown;
}

/** What is used of AgentSession: public members typed loosely, plus the private ones this module needs to reach. */
interface SessionInternals {
  model?: unknown;
  settingsManager: { getCompactionSettings(model: unknown): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } };
  sessionManager: {
    getBranch(): Array<{ id: string; type: string; message?: { role: string } }>;
    appendCompaction(summary: string, firstKeptEntryId: string, tokensBefore: number, details: unknown, fromHook: boolean, usage?: unknown): string;
  };
  agent: {
    state: { messages: Array<{ role: string }>; thinkingLevel?: string };
    streamFunction: (model: unknown, context: unknown, options: Record<string, unknown>) => Promise<{ result(): Promise<{ stopReason?: string; errorMessage?: string; usage?: { cacheRead?: number; input?: number } }> }>;
    sessionId?: string;
  };
  isStreaming?: boolean;
  _runDefaultCompaction?: (preparation: PiCompactionPreparation, model: unknown, instructions: string, signal: AbortSignal, reason: string) => Promise<PiSummaryResult>;
  _getSummarizationRequestAuth?: (model: unknown, signal: AbortSignal) => Promise<{ model: unknown; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; thinkingLevel?: string }>;
  _refreshFinalizedContext?: () => void;
}

type PrepareCompaction = (entries: unknown[], settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number }) => PiCompactionPreparation | undefined;

let preparePromise: Promise<PrepareCompaction | null> | null = null;

function loadPrepareCompaction(): Promise<PrepareCompaction | null> {
  preparePromise ??= (async () => {
    try {
      const url = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js", import.meta.url).href;
      const mod = (await import(url)) as { prepareCompaction?: PrepareCompaction };
      return typeof mod.prepareCompaction === "function" ? mod.prepareCompaction : null;
    } catch {
      return null;
    }
  })();
  return preparePromise;
}

/** Tokens of the newest `turns` user turns (from the user message that opens the oldest of them to the end). */
export function tokensOfRecentTurns(entries: Array<{ type: string; message?: { role: string } }>, turns: number): number {
  let total = 0;
  let seen = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type !== "message" || !entry.message) continue;
    total += estimateTokens(entry.message as never);
    if (entry.message.role === "user") {
      seen += 1;
      if (seen >= turns) break;
    }
  }
  return total;
}

export async function runBackgroundCompaction(rawSession: unknown, keepRecentTokens: number, request: BackgroundCompactionRequest): Promise<BackgroundCompaction | null> {
  const session = rawSession as SessionInternals;
  const prepare = await loadPrepareCompaction();
  const model = session.model;
  if (!prepare || !model || typeof session._runDefaultCompaction !== "function" || typeof session._refreshFinalizedContext !== "function") return null;

  // the cut is locked now: everything before the newest `keepRecentTurns` turns is summarised, whatever comes later is kept
  const entriesAtCut = session.sessionManager.getBranch();
  const settings = session.settingsManager.getCompactionSettings(model);
  const wantKeep = Math.ceil(tokensOfRecentTurns(entriesAtCut, request.keepRecentTurns) * 1.1) + 200;
  const preparation = prepare(entriesAtCut, { ...settings, keepRecentTokens: Math.max(keepRecentTokens, wantKeep) });
  if (!preparation) return null;

  const result = await session._runDefaultCompaction(preparation, model, request.instructions, request.signal, "manual");
  if (request.signal.aborted) return null;

  const prewarmed = await prewarm(session, model, result, request.signal);
  const cutEntryCount = entriesAtCut.length;

  return {
    tokensBefore: result.tokensBefore,
    summaryChars: result.summary.length,
    prewarmed: prewarmed.ok,
    prewarmCacheRead: prewarmed.cacheRead,
    keptTurnsRequested: request.keepRecentTurns,
    commit() {
      if (session.isStreaming) throw new Error("the session is mid-run: a compaction is only committed between runs");
      const entriesNow = session.sessionManager.getBranch();
      session.sessionManager.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details, false, result.usage);
      session._refreshFinalizedContext!();
      return { entriesAddedDuringSummary: Math.max(0, entriesNow.length - cutEntryCount), messagesAfter: session.agent.state.messages.length };
    },
  };
}

function thinkingOf(session: SessionInternals, auth: { thinkingLevel?: string }): string | undefined {
  const level = auth.thinkingLevel ?? session.agent.state.thinkingLevel;
  return level === undefined || level === "off" ? undefined : level;
}

/**
 * One request with the context the next real run will start from — system prompt and tools, the summary, the kept turns —
 * and `maxTokens: 1`, answered and thrown away. Its only job is to get the provider to prefill (and cache) that prefix, so
 * the first real wake-up after the swap does not pay a cold prefill for the whole shortened context.
 */
async function prewarm(session: SessionInternals, model: unknown, result: PiSummaryResult, signal: AbortSignal): Promise<{ ok: boolean; cacheRead?: number }> {
  try {
    if (typeof session._getSummarizationRequestAuth !== "function") return { ok: false };
    const system = session.agent.state.messages.find((message) => message.role === "system");
    const branch = session.sessionManager.getBranch();
    const keptFrom = branch.findIndex((entry) => entry.id === result.firstKeptEntryId);
    if (keptFrom < 0) return { ok: false };
    const projected = sessionEntryToContextMessages({
      type: "compaction",
      id: "prewarm",
      parentId: null,
      timestamp: new Date().toISOString(),
      summary: result.summary,
      firstKeptEntryId: result.firstKeptEntryId,
      tokensBefore: result.tokensBefore,
      ...(system ? { systemMessage: system } : {}),
    } as never);
    const kept = branch.slice(keptFrom).filter((entry) => entry.type !== "compaction").flatMap((entry) => sessionEntryToContextMessages(entry as never).filter((message) => (message as { role: string }).role !== "system"));
    const llmMessages = convertToLlm([...projected, ...kept] as never);
    const auth = await session._getSummarizationRequestAuth(model, signal);
    const stream = await session.agent.streamFunction(auth.model, { messages: llmMessages }, {
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      sessionId: session.agent.sessionId,
      // The endpoint keys its prefix cache on the thinking mode as well: measured 2026-11-29, the same 13k-token prompt
      // hits the cache 12928/12962 when primed without it and 0/12963 once `reasoning_effort` is added. A pre-warm in a
      // different mode primes a cache entry the real runs never read, so it must ask exactly as the agent loop does.
      reasoning: thinkingOf(session, auth),
      maxTokens: 1,
      signal,
    });
    const reply = await stream.result();
    if (reply.errorMessage) return { ok: false };
    return { ok: true, cacheRead: reply.usage?.cacheRead };
  } catch {
    return { ok: false };
  }
}
