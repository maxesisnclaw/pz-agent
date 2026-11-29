import type { PlayerState } from "./bridge-types";
import { plainWords } from "./plain";
import { mergeEvents, type EventQueue, type MergedBatch } from "./events";
import type { FeedLog } from "./feed";
import type { EngineStatus, L1Engine } from "./l1-engine";
import { silentLog, type LogFn } from "./infra";
import type { Policy, PolicyStore } from "./policy";
import { inSafehouse, zombiesWithin } from "./world";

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
  prompt(text: string): Promise<void>;
  compact(instructions: string): Promise<{ tokensBefore?: number; summaryChars?: number }>;
  contextUsage(): { tokens: number | null; contextWindow: number } | undefined;
  subscribe(listener: (event: SessionNote) => void): () => void;
  readonly systemPrompt: string;
  dispose(): void;
}

export type SessionNote =
  | { type: "tool_start"; name: string; args: unknown }
  | { type: "tool_end"; name: string; isError: boolean; durationMs?: number; result?: string }
  | { type: "assistant"; text: string; usage?: TokenUsage; stopReason?: string; error?: string };

export interface BrainOptions {
  /** Wait this long after the first event so a burst becomes one run. */
  coalesceMs: number;
  heartbeatMs: number;
  /** Share of the context window at which a compaction is requested (it still waits for a safe point). */
  compactSoftRatio: number;
  safePointCheckMs: number;
  /** Wait this long before trying a failed compaction again. */
  compactRetryMs: number;
}

export const DEFAULT_BRAIN_OPTIONS: BrainOptions = { coalesceMs: 800, heartbeatMs: 10 * 60_000, compactSoftRatio: 0.6, safePointCheckMs: 1_000, compactRetryMs: 30_000 };

export const COMPACT_INSTRUCTIONS =
  "这是游戏替身队友的对话历史。摘要里保留：主人下过的未完成指示、队友的习惯和请求、已发生的重要事件（物资变化、遇险、退服）、当前正在做的事。丢弃：已经完成的工具往返细节和重复的快照数据。";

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
    if (this.disposed || this.coalesceTimer) return;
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
      while (!this.disposed && this.deps.events.size > 0) {
        if (this.deps.engine.isPaused) break; // the owner is playing; events wait (heartbeats are stale by then)
        const batch = mergeEvents(this.deps.events.drain());
        if (!batch) break;
        await this.runBatch(batch);
      }
    } finally {
      this.busy = false;
      this.afterRun();
      this.releaseIdleWaiters();
    }
    if (!this.disposed && this.deps.events.size > 0 && !this.deps.engine.isPaused) this.wake();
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
    if (this.deps.situation) {
      try {
        const picture = await this.deps.situation();
        if (picture) promptText = `${batch.text}\n\n[现场]\n${picture}`;
      } catch (caught) {
        this.log("situation_failed", { error: (caught as Error).message });
      }
    }
    try {
      await this.deps.session.prompt(promptText);
    } catch (caught) {
      error = (caught as Error).message;
      this.lastError = error;
      this.decisions.push({ at: new Date().toISOString(), kind: "error", text: error });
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
    const usage = this.deps.session.contextUsage();
    if (usage?.tokens != null && usage.tokens / usage.contextWindow >= this.options.compactSoftRatio) this.requestCompactWhenSafe(`context at ${Math.round((usage.tokens / usage.contextWindow) * 100)}%`);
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
    const started = Date.now();
    const record: CompactionRecord = { at: new Date().toISOString(), reason: flag.reason, ok: false, ms: 0 };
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
