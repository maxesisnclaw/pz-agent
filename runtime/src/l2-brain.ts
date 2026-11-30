import type { PlayerState } from "./bridge-types";
import { plainWords } from "./plain";
import { mergeEvents, type EventQueue, type MergedBatch } from "./events";
import type { FeedLog } from "./feed";
import type { EngineStatus, L1Engine } from "./l1-engine";
import { silentLog, type LogFn } from "./infra";
import type { Policy, PolicyStore } from "./policy";
import { inSafehouse, zombiesWithin } from "./world";
import type { PromptImage } from "./vision-capture";

/** The fixed system prompt prefix of the L2 brain (byte-stable; see prompt.ts). */
export { SYSTEM_PROMPT } from "./prompt";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
}

/** What the brain sees of a pi session; the real one wraps AgentSession, tests substitute a fake. */
export interface BrainSession {
  /** `images`: the live game picture(s) that ride along with this wake-up (only given when the model reads images). */
  prompt(text: string, images?: PromptImage[]): Promise<void>;
  compact(instructions: string): Promise<{ tokensBefore?: number; summaryChars?: number }>;
  /**
   * Summarise the old part of the conversation while the session keeps running, warm the provider's cache for the shortened
   * context, and hand back a job whose `commit()` swaps the context in one synchronous step. `null` = not possible here
   * (nothing worth cutting, or a session without the hooks): the brain then falls back to `compact()` at a safe point.
   */
  beginBackgroundCompaction?(request: BackgroundCompactionRequest): Promise<BackgroundCompaction | null>;
  contextUsage(): { tokens: number | null; contextWindow: number } | undefined;
  subscribe(listener: (event: SessionNote) => void): () => void;
  readonly systemPrompt: string;
  dispose(): void;
  /** Abort the run in flight (the model call and its tool loop) and wait until the session is idle. Optional: tests may omit it. */
  abort?(): Promise<void>;
}

export interface BackgroundCompactionRequest {
  instructions: string;
  /** The newest this-many turns stay verbatim; everything before them is summarised. */
  keepRecentTurns: number;
  signal: AbortSignal;
}

export interface BackgroundCompaction {
  tokensBefore: number;
  summaryChars: number;
  /** The provider was asked to prefill the shortened prefix (`max_tokens: 1`) before the swap. */
  prewarmed: boolean;
  prewarmCacheRead?: number;
  keptTurnsRequested: number;
  /** Replace the session's context; only between runs. Entries written while the summary was being made stay in. */
  commit(): { entriesAddedDuringSummary: number; messagesAfter?: number };
}

export type SessionNote =
  | { type: "tool_start"; name: string; args: unknown }
  | { type: "tool_end"; name: string; isError: boolean; durationMs?: number; result?: string }
  | { type: "assistant"; text: string; usage?: TokenUsage; stopReason?: string; error?: string };

export interface BrainOptions {
  /** Wait this long after the first event so a burst becomes one run. */
  coalesceMs: number;
  heartbeatMs: number;
  /** Share of the context window at which a compaction is requested (a background one starts at once). */
  compactSoftRatio: number;
  /**
   * Context size in tokens at which a compaction starts, whatever the window: the trigger is
   * `min(contextWindow * compactSoftRatio, compactSoftTokens)`. 0 = only the ratio.
   */
  compactSoftTokens: number;
  /** Recent turns a compaction keeps verbatim. */
  compactKeepRecentTurns: number;
  safePointCheckMs: number;
  /** Wait this long before trying a failed compaction again. */
  compactRetryMs: number;
}

export const DEFAULT_BRAIN_OPTIONS: BrainOptions = {
  coalesceMs: 800,
  heartbeatMs: 10 * 60_000,
  compactSoftRatio: 0.6,
  compactSoftTokens: 240_000,
  compactKeepRecentTurns: 4,
  safePointCheckMs: 1_000,
  compactRetryMs: 30_000,
};

/** The context size at which a compaction starts: the smaller of the window's share and the absolute soft limit. */
export function compactThreshold(contextWindow: number, options: Pick<BrainOptions, "compactSoftRatio" | "compactSoftTokens">): number {
  const byRatio = contextWindow * options.compactSoftRatio;
  return options.compactSoftTokens > 0 ? Math.min(byRatio, options.compactSoftTokens) : byRatio;
}

export const COMPACT_INSTRUCTIONS =
  "这是一个《僵尸毁灭工程》单人生存存档里 AI 玩家替身的对话历史（每轮是一次[现场]picture 加一张 submit_plan 计划）。摘要里保留：安全屋和已知的重要地点（坐标、搜空/锁死/有危险的房子）、物资存放位置与库存、已经学到的打法与教训（哪样做受伤、哪样做安全）、当前的目标和还没做完的事、主人下过的指示、角色的伤病和装备状况。丢弃：已经完成的单步细节、重复的现场快照、被拒绝重交的计划。";

/**
 * True when the text is nothing but a JSON object/array (`{"cause": ...}`): an answer meant for a parser, never a line
 * for the viewer. Both the feed and the report screen must stay free of it.
 */
export function isBareJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}

/**
 * The one call that is made after a character died: the model is asked, once, to turn the generation's facts into the
 * four-column ledger's entries. The answer is parsed as strict JSON by `parseAutopsy` — a sentence that is not JSON, or
 * a blanket ban in the "instead" field, is dropped rather than stored.
 */
export function autopsyPrompt(facts: string): string {
  return [
    "[DEATH] 这一代角色死了。下面是这一代最后的数字、死前约一分钟的遥测和最近的动作。",
    "",
    facts,
    "",
    "只输出一个 JSON 对象，不要任何其他文字、不要代码块标记。字段：",
    '- "cause": 一句中文，这次到底为什么死（事实，不要推测没发生的事）',
    '- "detail": 一两句补充（在哪、周围几只、当时在做什么）',
    '- "condition": 下次遇到同样的情形时，触发条件是什么（一句中文，具体到可判断，例如"周围出现第三只僵尸时"）；没有可靠替代做法就填 null',
    '- "instead": 在该条件下改做什么（一句中文，必须是具体做法。禁止写"绝不出门""不再搜刮""绝不战斗""绝不翻窗"这类无条件禁令，也不要写禁止任何整类行为）',
    '- "bottleneck": 如果这一代反复卡在同一个问题上，用一句中文写它，否则 null',
    '- "experimentResult": 本代课题（见简报里的「本代课题」）这一代的结论，一句中文；如果没来得及验证就写"本代未能验证：<原因>"',
    '- "playbook": 一句话总结这一代跑通的做法（给后代替补参考，可以留空字符串）',
  ].join("\n");
}

export interface DecisionRecord {
  at: string;
  kind: "tool" | "chat" | "error" | "compact";
  text: string;
}

export interface RunRecord {
  at: string;
  ms: number;
  events: string[];
  llmCalls: number;
  usage: TokenUsage;
  tools: string[];
  error?: string;
}

export interface CompactionRecord {
  at: string;
  reason: string;
  ok: boolean;
  ms: number;
  tokensBefore?: number;
  error?: string;
  /** `background`: summarised while the game ran, swapped between two runs. `safe_point`: the stop-the-world fallback. */
  mode?: "background" | "safe_point";
  /** Background only: how long the summary took to make (the game kept running meanwhile). */
  summaryMs?: number;
  prewarmed?: boolean;
  prewarmCacheRead?: number;
  /** Background only: entries written while the summary was being made, all still in the context after the swap. */
  addedDuringSummary?: number;
}

/** The small surface the control server needs; the daemon swaps the brain behind it on every generation. */
export interface BrainSurface {
  status(): ReturnType<L2Brain["status"]>;
  kick(): void;
  requestCompactWhenSafe(reason: string): { flagged: true; since: number };
}

/** Safe point = at home, nothing running, nothing hunting the character, no walk or action in flight. */
export function isSafePoint(status: EngineStatus, state: PlayerState | null, policy: Policy): boolean {
  if (!state || !status.online || status.paused || status.loggedOut) return false;
  if (status.task) return false;
  if (!inSafehouse(state, policy.safehouse)) return false;
  if (zombiesWithin(state, policy.minZombieClearance).length > 0) return false;
  if (state.currentActions.length > 0 || state.activeMove.status === "moving") return false;
  return true;
}

const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 });

export class L2Brain {
  private readonly options: BrainOptions;
  private readonly decisions: DecisionRecord[] = [];
  private readonly runs: RunRecord[] = [];
  private readonly compactions: CompactionRecord[] = [];
  private readonly totals = emptyUsage();
  private unsubscribeQueue: (() => void) | null = null;
  private unsubscribeSession: (() => void) | null = null;
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private safePointTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private disposed = false;
  /** The character is dead and the autopsy has taken over: no new wake-ups for this (soon to be replaced) brain. */
  private dying = false;
  private needRestCompact: { reason: string; since: number; retryAfter?: number } | null = null;
  private viewSeqValue = 0;
  /** True while the batch being handled carries a teammate's chat line or an owner directive. */
  chatAllowedForRun = false;
  /** Assistant text of the run in flight, when it is the death autopsy. */
  private capturing: string[] | null = null;
  private currentRun: { tools: string[]; usage: TokenUsage; llmCalls: number } | null = null;
  private lastError: string | null = null;
  private lastRunAt: string | null = null;
  private idleWaiters: Array<() => void> = [];
  /** The one background compaction: running (summary being made) or ready (waiting for the next run boundary). */
  private background: { controller: AbortController; startedAt: number; reason: string; ready: BackgroundCompaction | null; summaryMs: number } | null = null;
  private backgroundRetryAfter = 0;

  constructor(
    private readonly deps: {
      session: BrainSession;
      engine: L1Engine;
      events: EventQueue;
      policy: PolicyStore;
      options?: Partial<BrainOptions>;
      log?: LogFn;
      /** The owner's action feed: the model's closing remark of a run goes there (never to the game chat). */
      feed?: FeedLog;
      /** Every assistant turn's token usage, for the rolling 24 h cost ledger. */
      onUsage?: (model: string, usage: TokenUsage) => void;
      /** Which model the usage belongs to. */
      model?: string;
      /**
       * The live picture appended to every wake-up (`[现场] …`). It is a user-message suffix, never part of the system
       * prefix, so the cached prefix stays byte-identical while the model always decides from the current world.
       */
      situation?: () => Promise<string | null>;
      /**
       * The live game picture to attach to the wake-up (a clean OBS still), or `undefined`. Never throws, never waits longer
       * than its own timeout; the wake-up goes out without a picture when it has none.
       */
      vision?: () => Promise<PromptImage[] | undefined>;
      /**
       * Live-room danmaku waiting for this wake-up (`[HOST_DANMAKU]` / `[DANMAKU]` lines), taken and emptied. It rides along
       * with whatever woke the brain and never wakes it on its own here (the inbox decides when a safe moment may).
       */
      danmaku?: () => string | null;
    },
  ) {
    this.options = { ...DEFAULT_BRAIN_OPTIONS, ...deps.options };
  }

  private get log(): LogFn {
    return this.deps.log ?? silentLog;
  }

  get viewSeq(): number {
    return this.viewSeqValue;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  start(): void {
    this.unsubscribeSession = this.deps.session.subscribe((note) => this.onSessionNote(note));
    this.unsubscribeQueue = this.deps.events.onPush(() => this.wake());
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.options.heartbeatMs);
    if (this.deps.events.size > 0) this.wake();
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.background?.controller.abort();
    this.background = null;
    this.unsubscribeQueue?.();
    this.unsubscribeSession?.();
    if (this.coalesceTimer) clearTimeout(this.coalesceTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.safePointTimer) clearTimeout(this.safePointTimer);
    await this.whenIdle();
    this.deps.session.dispose();
  }

  /** Resolves when no run or compaction is in flight (used by shutdown and tests). */
  whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // ---- event loop ------------------------------------------------------------------------------------------------

  private wake(): void {
    if (this.disposed || this.dying || this.coalesceTimer) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      void this.drain();
    }, this.options.coalesceMs);
  }

  private heartbeat(): void {
    const { engine, events } = this.deps;
    if (this.busy || events.size > 0 || engine.isPaused || !engine.isOnline) return;
    const status = engine.status();
    events.push({
      kind: "HEARTBEAT",
      text: `idle check: task=${status.task?.kind ?? "none"} hour=${status.character?.hour ?? "?"} pos=${status.character ? `${status.character.position.x},${status.character.position.y}` : "?"}`,
      stateSeq: engine.stateSeq,
      at: Date.now(),
      key: "heartbeat",
    });
  }

  /** Single-flight: runs batches until the queue is empty, never two at once. */
  private async drain(): Promise<void> {
    if (this.busy || this.disposed) return;
    this.busy = true;
    try {
      while (!this.disposed && !this.dying && this.deps.events.size > 0) {
        if (this.deps.engine.isPaused) break; // the owner is playing; events wait (heartbeats are stale by then)
        // a run boundary: a finished background summary is swapped in here, before the next wake-up is built on the old context
        this.commitBackground();
        const batch = mergeEvents(this.deps.events.drain());
        if (!batch) break;
        await this.runBatch(batch);
        this.checkCompactionTrigger();
      }
    } finally {
      this.busy = false;
      this.commitBackground();
      this.afterRun();
      this.releaseIdleWaiters();
    }
    if (!this.disposed && !this.dying && this.deps.events.size > 0 && !this.deps.engine.isPaused) this.wake();
  }

  /** Call after the owner resumes AI control so queued events are processed. */
  kick(): void {
    if (this.deps.events.size > 0) this.wake();
  }

  private async runBatch(batch: MergedBatch): Promise<void> {
    this.viewSeqValue = batch.stateSeq;
    // A task report or a heartbeat never opens the public chat; only a teammate or the owner does.
    this.chatAllowedForRun = batch.kinds.some((kind) => kind === "CHAT" || kind === "DIRECTIVE");
    const started = Date.now();
    this.currentRun = { tools: [], usage: emptyUsage(), llmCalls: 0 };
    this.log("l2_run_start", { kinds: batch.kinds, stateSeq: batch.stateSeq, text: batch.text });
    let error: string | undefined;
    let promptText = batch.text;
    const danmaku = this.deps.danmaku?.();
    if (danmaku) {
      promptText = `${batch.text}\n\n${danmaku}`;
      this.log("danmaku_attached", { lines: danmaku.split("\n").length - 1 });
    }
    if (this.deps.situation) {
      try {
        const picture = await this.deps.situation();
        if (picture) promptText = `${promptText}\n\n[现场]\n${picture}`;
      } catch (caught) {
        this.log("situation_failed", { error: (caught as Error).message });
      }
    }
    // the still is taken after the situation text so the two describe the same moment; a failed capture is simply no picture
    let images: PromptImage[] | undefined;
    if (this.deps.vision) {
      try {
        images = await this.deps.vision();
      } catch (caught) {
        this.log("l2_vision_skipped", { why: (caught as Error).message });
      }
    }
    try {
      if (images && images.length > 0) await this.deps.session.prompt(promptText, images);
      else await this.deps.session.prompt(promptText);
    } catch (caught) {
      // a run the death aborted is not an error of the model
      if (!this.dying) {
        error = (caught as Error).message;
        this.lastError = error;
        this.decisions.push({ at: new Date().toISOString(), kind: "error", text: error });
      }
    }
    const run = this.currentRun;
    this.currentRun = null;
    const record: RunRecord = { at: new Date().toISOString(), ms: Date.now() - started, events: batch.kinds, llmCalls: run.llmCalls, usage: run.usage, tools: run.tools, error };
    this.runs.push(record);
    if (this.runs.length > 30) this.runs.shift();
    this.lastRunAt = record.at;
    this.log("l2_run_end", { ...record });
  }

  private onSessionNote(note: SessionNote): void {
    const at = new Date().toISOString();
    if (note.type === "tool_start") {
      this.currentRun?.tools.push(note.name);
      this.decisions.push({ at, kind: "tool", text: `${note.name}(${JSON.stringify(note.args).slice(0, 300)})` });
    } else if (note.type === "tool_end") {
      this.log("l2_tool_result", { name: note.name, isError: note.isError, result: note.result?.slice(0, 600) });
      if (note.isError) this.decisions.push({ at, kind: "error", text: `tool ${note.name} failed` });
    } else if (note.type === "assistant") {
      if (this.capturing) this.capturing.push(note.text);
      if (note.usage) {
        for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
          this.totals[key] += note.usage[key];
          if (this.currentRun) this.currentRun.usage[key] += note.usage[key];
        }
        this.totals.reasoning = (this.totals.reasoning ?? 0) + (note.usage.reasoning ?? 0);
        this.deps.onUsage?.(this.deps.model ?? "unknown", note.usage);
        if (this.currentRun) {
          this.currentRun.usage.reasoning = (this.currentRun.usage.reasoning ?? 0) + (note.usage.reasoning ?? 0);
          this.currentRun.llmCalls += 1;
        }
      }
      if (note.error) {
        this.lastError = note.error;
        this.decisions.push({ at, kind: "error", text: `model: ${note.error}` });
      }
      // plain assistant text is not spoken in game; it is the action note the owner reads in the feed (the closing turn of a run)
      if (note.text.trim()) {
        this.decisions.push({ at, kind: "chat", text: `(unspoken) ${note.text.trim().slice(0, 200)}` });
        // the autopsy turn answers in raw JSON: it is parsed into the report, never published as a decision line
        const publishable = this.capturing === null && !isBareJsonText(note.text);
        if (publishable && note.stopReason !== "toolUse" && !note.error) this.deps.feed?.push("assistant", plainWords(note.text.trim()).slice(0, 400), { tag: "decision" });
      }
    }
    if (this.decisions.length > 60) this.decisions.splice(0, this.decisions.length - 60);
  }

  // ---- safe-point compaction ----------------------------------------------------------------------------------------

  /** Only raises the flag; the compaction itself waits for the character to be home and safe. */
  requestCompactWhenSafe(reason: string): { flagged: true; since: number } {
    if (!this.needRestCompact) this.needRestCompact = { reason, since: Date.now() };
    this.log("compact_requested", { reason });
    this.scheduleSafePointCheck();
    return { flagged: true, since: this.needRestCompact.since };
  }

  private afterRun(): void {
    this.checkCompactionTrigger();
  }

  /**
   * Past the soft threshold a compaction starts at once and in the background (no waiting for the character to be home:
   * the game never stops for it). A session that cannot do that falls back to the old flag-and-wait-for-a-safe-point path.
   */
  private checkCompactionTrigger(): void {
    if (this.disposed) return;
    const usage = this.deps.session.contextUsage();
    if (usage?.tokens == null || usage.contextWindow <= 0) return;
    const threshold = compactThreshold(usage.contextWindow, this.options);
    if (usage.tokens < threshold) return;
    const reason = `context ${usage.tokens} tokens (limit ${Math.round(threshold)})`;
    if (this.deps.session.beginBackgroundCompaction) this.startBackgroundCompaction(reason);
    else this.requestCompactWhenSafe(`context at ${Math.round((usage.tokens / usage.contextWindow) * 100)}%`);
  }

  /** At most one at a time; a failed or nothing-to-cut attempt waits `compactRetryMs` before the next one. */
  private startBackgroundCompaction(reason: string): void {
    const begin = this.deps.session.beginBackgroundCompaction;
    if (!begin || this.background || this.disposed || Date.now() < this.backgroundRetryAfter) return;
    const job = { controller: new AbortController(), startedAt: Date.now(), reason, ready: null as BackgroundCompaction | null, summaryMs: 0 };
    this.background = job;
    this.log("compact_background_started", { reason });
    void begin
      .call(this.deps.session, { instructions: COMPACT_INSTRUCTIONS, keepRecentTurns: this.options.compactKeepRecentTurns, signal: job.controller.signal })
      .then((ready) => {
        // superseded (the brain stopped, a newer job replaced this one): the summary is stale, drop it
        if (this.background !== job || this.disposed || job.controller.signal.aborted) return;
        job.summaryMs = Date.now() - job.startedAt;
        if (!ready) {
          this.background = null;
          this.backgroundRetryAfter = Date.now() + this.options.compactRetryMs;
          this.log("compact_background_skipped", { reason });
          return;
        }
        job.ready = ready;
        this.log("compact_background_ready", { summaryMs: job.summaryMs, tokensBefore: ready.tokensBefore, summaryChars: ready.summaryChars, prewarmed: ready.prewarmed, prewarmCacheRead: ready.prewarmCacheRead ?? null });
        this.commitWhenIdle();
      })
      .catch((caught: Error) => {
        if (this.background !== job) return;
        this.background = null;
        this.backgroundRetryAfter = Date.now() + this.options.compactRetryMs;
        this.lastError = caught.message;
        this.compactions.push({ at: new Date().toISOString(), reason, ok: false, ms: Date.now() - job.startedAt, error: caught.message, mode: "background" });
        this.log("compact_background_failed", { reason, error: caught.message });
      });
  }

  /** The summary is ready while the brain is between runs: swap at once. Otherwise the next run boundary does it. */
  private commitWhenIdle(): void {
    if (this.busy || this.disposed) return;
    this.commitBackground();
    this.releaseIdleWaiters();
    if (this.deps.events.size > 0) this.wake();
  }

  /** Atomically replace the context with `[summary] + kept turns + every turn written meanwhile`. Only between runs. */
  private commitBackground(): void {
    const job = this.background;
    if (!job?.ready || this.disposed) return;
    const ready = job.ready;
    this.background = null;
    const record: CompactionRecord = { at: new Date().toISOString(), reason: job.reason, ok: false, ms: 0, mode: "background", tokensBefore: ready.tokensBefore, summaryMs: job.summaryMs, prewarmed: ready.prewarmed, prewarmCacheRead: ready.prewarmCacheRead };
    const started = Date.now();
    try {
      const swapped = ready.commit();
      record.ok = true;
      record.addedDuringSummary = swapped.entriesAddedDuringSummary;
      this.backgroundRetryAfter = Date.now() + this.options.compactRetryMs; // the context is short now: no second one right behind it
      this.decisions.push({ at: record.at, kind: "compact", text: `compacted in the background (${job.reason}); ${swapped.entriesAddedDuringSummary} entries written meanwhile kept` });
    } catch (caught) {
      record.error = (caught as Error).message;
      this.lastError = record.error;
      this.backgroundRetryAfter = Date.now() + this.options.compactRetryMs;
    } finally {
      record.ms = Date.now() - started;
      this.compactions.push(record);
      this.log("compaction", { ...record });
    }
  }

  private scheduleSafePointCheck(): void {
    if (this.disposed || this.safePointTimer || !this.needRestCompact) return;
    this.safePointTimer = setTimeout(() => {
      this.safePointTimer = null;
      void this.trySafePointCompact();
    }, this.options.safePointCheckMs);
  }

  private async trySafePointCompact(): Promise<void> {
    const flag = this.needRestCompact;
    if (!flag || this.disposed) return;
    const { engine, policy } = this.deps;
    if (this.busy || this.deps.events.size > 0 || Date.now() < (flag.retryAfter ?? 0) || !isSafePoint(engine.status(), engine.latestState(), policy.get())) {
      this.scheduleSafePointCheck();
      return;
    }
    this.busy = true;
    // the stop-the-world compaction replaces the whole context: a summary still being made for the old one is stale now
    this.background?.controller.abort();
    this.background = null;
    const started = Date.now();
    const record: CompactionRecord = { at: new Date().toISOString(), reason: flag.reason, ok: false, ms: 0, mode: "safe_point" };
    try {
      const result = await this.deps.session.compact(COMPACT_INSTRUCTIONS);
      record.ok = true;
      record.tokensBefore = result.tokensBefore;
      this.needRestCompact = null;
      this.decisions.push({ at: record.at, kind: "compact", text: `compacted at safe point (${flag.reason})` });
    } catch (caught) {
      record.error = (caught as Error).message;
      this.lastError = record.error;
      flag.retryAfter = Date.now() + this.options.compactRetryMs; // do not hammer a compaction that cannot work yet
    } finally {
      record.ms = Date.now() - started;
      this.compactions.push(record);
      this.log("compaction", { ...record });
      this.busy = false;
      this.releaseIdleWaiters();
    }
    if (this.needRestCompact) this.scheduleSafePointCheck();
    if (this.deps.events.size > 0) this.wake();
  }

  // ---- the death autopsy --------------------------------------------------------------------------------------------

  /**
   * One L2 call about a dead character: it returns the model's answer as text, nothing more. The caller parses it with
   * `parseAutopsy` and only a valid report is stored — a failure here never blocks the next generation.
   */
  async autopsy(facts: string): Promise<string> {
    // The life is over: whatever the old session was still thinking about (a plan, a few more tool calls that all bounce off
    // a dead character) is worthless and used to cost 70+ s before the autopsy could even start. Stop it, drop what was queued
    // for it, and let nothing wake it again; the autopsy then runs at once on the same context.
    this.dying = true;
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    const dropped = this.deps.events.drain().length;
    const wasBusy = this.busy;
    if (wasBusy && this.deps.session.abort) {
      try {
        await this.deps.session.abort();
      } catch (error) {
        this.log("autopsy_abort_failed", { error: (error as Error).message });
      }
    }
    this.log("autopsy_takeover", { wasBusy, droppedEvents: dropped });
    await this.whenIdle();
    const started = Date.now();
    this.busy = true;
    this.capturing = [];
    try {
      await this.deps.session.prompt(autopsyPrompt(facts));
      const text = this.capturing.join("\n").trim();
      this.log("autopsy_done", { ms: Date.now() - started, chars: text.length });
      return text;
    } catch (error) {
      this.lastError = (error as Error).message;
      this.decisions.push({ at: new Date().toISOString(), kind: "error", text: `autopsy: ${this.lastError}` });
      this.log("autopsy_failed", { error: this.lastError });
      return "";
    } finally {
      this.capturing = null;
      this.busy = false;
      this.releaseIdleWaiters();
    }
  }

  private releaseIdleWaiters(): void {
    if (this.busy) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ---- status ----------------------------------------------------------------------------------------------------

  status() {
    const usage = this.deps.session.contextUsage();
    return {
      busy: this.busy,
      pendingEvents: this.deps.events.size,
      contextUsage: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.tokens == null ? null : Math.round((usage.tokens / usage.contextWindow) * 10_000) / 100 } : null,
      needRestCompact: this.needRestCompact,
      backgroundCompaction: this.background ? { state: this.background.ready ? "ready" : "summarising", reason: this.background.reason, sinceMs: Date.now() - this.background.startedAt } : null,
      compactions: this.compactions.slice(-5),
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      totals: this.totals,
      lastRuns: this.runs.slice(-5),
      recentDecisions: this.decisions.slice(-15),
    };
  }
}

export { plainWords };
