/**
 * The asynchronous, never-blocking evolution of the script after a death.
 *
 * The 30-second respawn does not wait for any of this: the new life starts on `active.js` at once while `evolveAfterDeath` runs in
 * the background, one at a time (`evolving`). It asks the production model — in its own request, nothing of it enters the main
 * brain's history — to rewrite the live script given the real cause of death and the last minute of events, then puts the candidate
 * through the two-layer gate. A failed public scenario is fed back (at most two retries); a failed held-out category is only
 * named. 12/12 green: the candidate becomes `history/v{N+1}.js`, replaces `active.js` atomically and is hot-loaded by the running
 * engine. Anything else is thrown away and the live version keeps running.
 */

import { silentLog, type LogFn } from "../infra";
import type { LlmConfig } from "../llm";
import { gateSummary, holdoutFeedback, publicFeedback, runGate, type GateReport } from "./gate";
import type { ReflexRuntime } from "./runtime";
import type { EvolutionRecord, GateSummary, PendingDeath, ReflexStore, VersionRecord } from "./store";

export const EVOLVE_RETRIES = 2;
const LLM_TIMEOUT_MS = 12 * 60_000;

export interface ReflexLlmUsage {
  input: number;
  output: number;
  cacheRead: number;
}
export interface ReflexLlmReply {
  text: string;
  usage: ReflexLlmUsage;
  ms: number;
}
export interface ReflexLlmRequest {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}
/** One independent chat completion; no history of the main brain is involved. */
export type ReflexLlm = (request: ReflexLlmRequest) => Promise<ReflexLlmReply>;

/** A streamed OpenAI-compatible chat completion against the configured production endpoint (its own request, its own session id). */
export function createReflexLlm(llm: LlmConfig, sessionId: string, fetchImpl: typeof fetch = fetch): ReflexLlm {
  return async ({ system, messages }) => {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`${llm.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${llm.apiKey}`, [llm.sessionHeader]: `${sessionId}-reflex` },
        body: JSON.stringify({ model: llm.model, messages: [{ role: "system", content: system }, ...messages], max_tokens: llm.maxOutputTokens, stream: true, stream_options: { include_usage: true } }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}`);
      const decoder = new TextDecoder();
      let buffer = "";
      let text = "";
      let usage: ReflexLlmUsage = { input: 0, output: 0, cacheRead: 0 };
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let json: { choices?: Array<{ delta?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }; error?: unknown };
          try {
            json = JSON.parse(data);
          } catch {
            continue;
          }
          if (json.error) throw new Error(`stream error ${JSON.stringify(json.error).slice(0, 200)}`);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) text += delta;
          if (json.usage) usage = { input: json.usage.prompt_tokens ?? 0, output: json.usage.completion_tokens ?? 0, cacheRead: json.usage.prompt_cache_hit_tokens ?? json.usage.prompt_tokens_details?.cached_tokens ?? 0 };
        }
      }
      if (!text.trim()) throw new Error("the model answered with no text");
      return { text, usage, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---- the prompt ----------------------------------------------------------------------------------------------------------------

export const EVOLVER_SYSTEM = `你在维护一个僵尸生存游戏角色的「4Hz 反射脚本」。游戏是 Project Zomboid，角色由三层大脑配合：
1. 60Hz 小脑（Java，你改不了）：物理输入、举械风筝压尸、护栏反杀、楼梯寻路、流血/撞怪硬件熔断。
2. 4Hz 反射脚本（就是你写的这份 JS）：每 ~250ms 看一次世界快照，决定要不要抢占当前计划做一个紧急动作，或在空闲期做点什么。
3. L2 大脑（慢，纯文本）：30-60 秒级的战术和生存规划，每次人物阵亡后由你重写本脚本。

【脚本契约】纯 JS，不要 import/export/require，顶层只定义两个函数：
function reflex(snap, mem) { ... }  // 主计划在跑，或在等新计划时每 ~250ms 求值。返回 null = 不介入（继续当前计划）；返回动作 = 抢占当前计划并唤醒 L2 重新规划。
function dmn(snap, mem) { ... }     // 无计划（或等新计划）、且 reflex 返回 null 时每 ~250ms 求值：空闲期的意图惯性，可返回 null。
mem 是你自己的状态袋（纯 JSON，≤4KB，每代清空，别依赖 Date / Math.random）。snap 是只读冻结快照：

玩家：hp(0-100) bleeding(流血部位数) bleedingRate(估计每秒掉血) endurance(0-1) fatigue(0-1，>=0.6 就是困得举不起武器，别主动开打) overweight(背包超重：走得慢又打不动) panic(0-1) hasBandage weaponBroken hasSpareWeapon indoors room z onStairs(人在楼梯斜坡上：游戏会取消楼梯上的包扎，别在原地返回 bandage) x y busy(正在包扎/换武等定时动作)
意图：planKind("combat"|"navigate"|"interact"|"idle"|"waiting_plan") planStance planTarget(罗盘方向/房间名) bodyOrder(小脑当前指令，如 "combat/peel_retreat"，空串=手空着) fusedReason(小脑熔断原因，如 stamina / bleeding / too_many:3 / trapped_indoors) dmnHint(计划写的空闲偏好：tidy_home / loot_more / cautious_drift / sit_rest / stand_still，空串=没有) heading(正在朝哪个罗盘方向走)
威胁：zombies[] 每只 {id, dx, dy, dist, speed, down(倒地会再爬起), crawling(爬行), walled(隔墙/关着的门，够不着也过不来), dormant(没发现你), targetPlayer(盯着你)}；快捷字段 zombiesReachable standingReachable zombiesAhead(前方 100° 扇形 6 格内) nearestAnyDist nearestStandingDist(无怪=99) shoveReady
地形：sectors.N/NE/E/SE/S/SW/W/NW 各 {clearDist(0-15), zombies, nearestZombie(无怪=99)}；nearestFence = {dir, dist} 或 null。坐标：x 向东增大，y 向南增大（N 是 -y）。

【返回值白名单，非法一律拒绝并计一次异常】
{type:"combat", stance:"clear_pocket"|"lure_to_fence"|"hold_doorway"|"peel_retreat", dir?:罗盘方向, maxZombies?:1-8, staminaFloor?:0-1}
{type:"navigate", mode:"head"|"go_home"|"go_room", dir?:罗盘方向(head 必填), dist?:1-40, room?:房间名(go_room 必填), run?:boolean}
{type:"bandage"} {type:"equip_spare"} {type:"idle"}   // reflex 可返回 combat/navigate/bandage/equip_spare/idle
{type:"dmn_loot"} {type:"dmn_tidy"} {type:"dmn_rest"} {type:"idle"} 或 navigate   // dmn 可返回 navigate/dmn_loot/dmn_tidy/dmn_rest/idle
null = 不介入。罗盘方向只能是 N NE E SE S SW W NW。peel_retreat 不写 dir 时小脑自己找出口（室内应该这样）。

【硬限制】单次调用 5ms 超时；代码里不能出现 require import process eval Function globalThis global fetch Bun Deno Buffer Proxy Reflect constructor __proto__ prototype Date Promise async while(true) for(;;) 这类词；只有一个只读的 Math（没有 random）。连续 3 次异常/超时会熔断并回滚到上一个版本。
动作要有惯性：同一个动作每个 tick 重复返回就是「继续」，别每个 tick 换方向或换动作（会抖）；移动类动作用 mem 记下方向和起点，走完一段再重新选。

【验证】你的脚本会先过 12 个离线 4Hz 仿真场景：公开的 8 个失败时我会把回放给你，留出的 4 个只会告诉你「第几类泛化失稳」，不会给细节。所以要做通用的防御改进，不要针对某个场景写死坐标或常量，也不要在代码里写场景编号。必须保留原脚本已经正确的行为（流血先拉开再包扎、导航遇怪群转向、换备用武器、隔墙怪不误逃、空闲期平滑长段巡视等），只在死因暴露的缺口上改进。

【改之前先想清楚】
1. 只改跨多代重复出现的共同反射缺口：同一种机制在这批阵亡里出现过至少两次才值得动；单次偶发（随机刷怪、运气差、L2 选错地点）不要为它堆特例。
2. 如果几代死因各不相同，或者根因在 L2 战略（计划本身在冒险、去了不该去的地方）而不是 4Hz 反射，就不要改代码：只输出一行「结论：无需修改」，再输出一行「摘要：」用大白话说明为什么。
3. 严禁为了塞进字数而压行、去掉缩进、用两字母缩写命名、把多个函数揉成一行。静态门禁红线：单行 ≤ 280 字符、每行分号 ≤ 6、函数 ≤ 28 个、函数名 ≥ 3 个字符、不许把变量名批量缩成 1-2 个字母。要改大就删掉过时的分支或合并真正重复的逻辑，不要混淆压缩。
4. 下面会给出最近几版的变化与回滚原因：刚被回滚掉的改法不要再改回来，也不要在这两个方向之间来回横跳。

【输出格式】先一行「摘要：」后面用一句大白话（不超过 40 个字，不出现代码术语）说这次改了什么；再给一个 \`\`\`js 代码块，里面是完整的新脚本（不是补丁），不要写代码块以外的解释。如果结论是无需修改，就只输出「结论：无需修改」和一行「摘要：…」，不要给代码块。`;

export interface EvolveInput {
  generation: number;
  /** The engine's factual cause of death. */
  cause: string;
  /** The death report: numbers, the last 60 s of telemetry, the last actions (see `deathFactsText`). */
  deathText: string;
  /** This very death rolled the live version back: let the rolled-back version gather fresh samples first. */
  rolledBack?: boolean;
  /** How long the life lasted (the generation's age at death). */
  aliveMs: number;
}

/** Each death alone may be chance; several generations sharing a cause are a gap in the script. */
export const EVOLVE_MIN_DEATHS = 3;

export interface EvolutionContext {
  /** Every death in this batch, oldest first. */
  deaths?: PendingDeath[];
  /** The version changes so far (adopted and reverted ones carry their summary and reason). */
  history?: VersionRecord[];
}

export function evolutionPrompt(input: EvolveInput, activeSource: string, version: number, context: EvolutionContext = {}): string {
  const deaths = context.deaths && context.deaths.length > 0
    ? context.deaths
    : [{ generation: input.generation, at: new Date(0).toISOString(), aliveMs: input.aliveMs, version, cause: input.cause, deathText: input.deathText }];
  const lines: string[] = [`这批攒下了 ${deaths.length} 代阵亡（都跑在这份脚本上），先找它们的共同点：`, ""];
  for (const death of deaths) {
    lines.push(`第 ${death.generation} 代（存活 ${Math.round(death.aliveMs / 1000)} 秒，当时运行 v${death.version}）：死因（引擎记录的事实）—— ${death.cause}`);
    lines.push(death.deathText);
    lines.push("");
  }
  const history = (context.history ?? []).filter((record) => record.version > 0).slice(-5);
  if (history.length > 0) {
    lines.push("最近 5 条版本变更历史（已采纳与已回滚；回滚掉的改法不要再改回来，也不要来回横跳）：");
    for (const record of history) {
      const state = record.status === "reverted" ? `已回滚${record.revertReason ? `（${record.revertReason}）` : ""}` : record.status === "active" ? "当前在用" : "已采纳";
      lines.push(`- v${record.version} ${state}：${record.summary}`);
    }
    lines.push("");
  }
  lines.push(`当前正在运行的反射脚本（v${version}）：`, "```js", activeSource.trimEnd(), "```", "");
  lines.push("请先判断这几代死亡有没有共同反射缺口：有就做通用改进；没有（死因各异，或根因在 L2 战略）就只输出「结论：无需修改」。不要针对单个场景写死常量。");
  return lines.join("\n");
}

export interface ParsedReply {
  code: string | null;
  summary: string;
  /** The model judged the deaths not a 4 Hz gap and asked for no change. */
  noop: boolean;
}

/** The script (the last fenced block that defines `reflex`) and the one-line summary out of a model reply. */
export function parseReply(text: string): ParsedReply {
  const blocks = [...text.matchAll(/```(?:javascript|js|JS)?[ \t]*\r?\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const code = [...blocks].reverse().find((block) => /function\s+reflex\s*\(/.test(block)) ?? blocks.at(-1) ?? null;
  const line = /(?:^|\n)\s*(?:\*\*)?(?:摘要|SUMMARY|Summary)(?:\*\*)?\s*[:：]\s*(.+)/.exec(text);
  const summary = (line?.[1] ?? "").replace(/[*`]/g, "").trim().slice(0, 80);
  const explicit = /结论\s*[:：]\s*无需修改/.test(text);
  const prose = code === null && /(?:无需修改|不需要修改|无需改动)/.test(text);
  return { code: code ? code.trim() + "\n" : null, summary, noop: explicit || prose };
}

export interface EvolutionOutcome {
  outcome: "adopted" | "discarded" | "error" | "skipped" | "queued" | "noop";
  version: number | null;
  summary: string;
  attempts: number;
  reason: string | null;
  gate: GateReport | null;
}

export interface EvolverOptions {
  store: ReflexStore;
  runtime: ReflexRuntime;
  /** Null = no model (offline): nothing is evolved. */
  llm: ReflexLlm | null;
  /** `PZ_REFLEX_EVOLVE`: false switches the automatic evolution off. */
  enabled?: boolean;
  /** How many deaths of the live version gather before one evolution run (default `EVOLVE_MIN_DEATHS`). */
  minDeaths?: number;
  log?: LogFn;
  now?: () => number;
  gate?: (code: string) => GateReport;
  onUsage?: (usage: ReflexLlmUsage) => void;
  /** A new version went live: the daemon writes it into the generation ledger and tells the broadcast. */
  onAdopted?: (event: { version: number; summary: string; generation: number }) => void;
}

const gateSummaryOf = (report: GateReport): GateSummary => ({ publicPassed: report.publicPassed, publicTotal: report.publicTotal, holdoutPassed: report.holdoutPassed, holdoutTotal: report.holdoutTotal, maxTickUs: report.maxTickUs });

export class ReflexEvolver {
  private running: Promise<EvolutionOutcome> | null = null;
  private readonly log: LogFn;
  private readonly now: () => number;
  private readonly gate: (code: string) => GateReport;
  private readonly enabled: boolean;
  private readonly minDeaths: number;

  constructor(private readonly options: EvolverOptions) {
    this.log = options.log ?? silentLog;
    this.now = options.now ?? (() => Date.now());
    this.gate = options.gate ?? runGate;
    this.enabled = options.enabled ?? true;
    this.minDeaths = Math.max(1, Math.floor(options.minDeaths ?? EVOLVE_MIN_DEATHS));
  }

  get evolving(): boolean {
    return this.running !== null;
  }

  get isEnabled(): boolean {
    return this.enabled && this.options.llm !== null;
  }

  status(): { enabled: boolean; evolving: boolean; lastEvolution: EvolutionRecord | null } {
    return { enabled: this.isEnabled, evolving: this.evolving, lastEvolution: this.options.store.lastEvolution };
  }

  /**
   * Fire and forget: returns the running promise, but nothing may await it on the respawn path. Deaths of the live version queue up
   * and only a full batch (default three generations) is analysed once; a death that comes while an evolution is still running is
   * queued and the running one carries on.
   */
  evolveAfterDeath(input: EvolveInput): Promise<EvolutionOutcome> {
    if (!this.isEnabled) {
      return Promise.resolve({ outcome: "skipped", version: null, summary: "", attempts: 0, reason: this.enabled ? "no model" : "PZ_REFLEX_EVOLVE is off", gate: null });
    }
    if (input.rolledBack === true) {
      const skipped: EvolutionOutcome = { outcome: "skipped", version: null, summary: "", attempts: 0, reason: "这一代刚触发自动回滚，先让回滚后的版本重新攒样本", gate: null };
      this.record(input.generation, skipped, 0);
      this.log("reflex_evolve_skipped", { generation: input.generation, reason: "rolled_back" });
      return Promise.resolve(skipped);
    }
    const store = this.options.store;
    store.recordPendingDeath({ generation: input.generation, at: new Date(this.now()).toISOString(), aliveMs: input.aliveMs, version: store.activeVersion, cause: input.cause, deathText: input.deathText });
    const pending = store.pendingDeaths();
    if (pending.length < this.minDeaths) {
      const queued: EvolutionOutcome = { outcome: "queued", version: null, summary: "", attempts: 0, reason: `已记录 ${pending.length}/${this.minDeaths} 代阵亡，攒满后一起分析共同死因`, gate: null };
      this.record(input.generation, queued, 0);
      this.log("reflex_evolve_queued", { generation: input.generation, pending: pending.length, minDeaths: this.minDeaths });
      return Promise.resolve(queued);
    }
    if (this.running) {
      this.log("reflex_evolve_busy", { generation: input.generation });
      const skipped: EvolutionOutcome = { outcome: "skipped", version: null, summary: "", attempts: 0, reason: "上一次进化还在进行（这一次的阵亡已经入队）", gate: null };
      this.record(input.generation, skipped, 0);
      return Promise.resolve(skipped);
    }
    const run = this.run(input, pending).finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private record(generation: number, outcome: EvolutionOutcome, ms: number, usage?: { input: number; output: number }): void {
    this.options.store.recordEvolution({
      at: new Date(this.now()).toISOString(),
      generation,
      outcome: outcome.outcome,
      version: outcome.version,
      summary: outcome.summary,
      attempts: outcome.attempts,
      reason: outcome.reason,
      gate: outcome.gate ? gateSummary(outcome.gate) : null,
      ms,
      ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
    });
  }

  private async run(input: EvolveInput, batch: PendingDeath[]): Promise<EvolutionOutcome> {
    const { store, runtime, llm } = this.options;
    const started = this.now();
    const baseVersion = store.activeVersion;
    const baseSource = store.activeSource();
    const messages: ReflexLlmRequest["messages"] = [{ role: "user", content: evolutionPrompt(input, baseSource, baseVersion, { deaths: batch, history: store.versions() }) }];
    const usage = { input: 0, output: 0 };
    let attempts = 0;
    let lastReport: GateReport | null = null;
    let reason = "没有拿到可用的脚本";
    this.log("reflex_evolve_begin", { generation: input.generation, baseVersion, deaths: batch.length });
    try {
      for (let attempt = 0; attempt <= EVOLVE_RETRIES; attempt++) {
        attempts += 1;
        const reply = await llm!({ system: EVOLVER_SYSTEM, messages });
        usage.input += reply.usage.input;
        usage.output += reply.usage.output;
        this.options.onUsage?.(reply.usage);
        const parsed = parseReply(reply.text);
        if (parsed.noop) {
          store.clearPendingDeaths();
          const summary = parsed.summary || "这几代死因没有共同的反射缺口，不改脚本";
          const outcome: EvolutionOutcome = { outcome: "noop", version: null, summary, attempts, reason: summary, gate: null };
          this.record(input.generation, outcome, this.now() - started, usage);
          this.log("reflex_evolve_noop", { generation: input.generation, summary });
          return outcome;
        }
        if (!parsed.code) {
          reason = "回复里没有 ```js 代码块";
          messages.push({ role: "assistant", content: reply.text }, { role: "user", content: "回复里没有找到 ```js 代码块。请只输出「摘要：…」一行和一个包含完整脚本的 ```js 代码块；如果确实不需要改，只输出「结论：无需修改」和「摘要：…」。" });
          continue;
        }
        const report = this.gate(parsed.code);
        lastReport = report;
        this.log("reflex_evolve_gate", { attempt: attempts, ok: report.ok, summary: gateSummary(report) });
        if (report.ok) {
          const summary = parsed.summary || `根据第 ${input.generation} 代的阵亡教训调整了反射脚本`;
          // the atomic part: archive + active.js + the engine's next tick
          const record = store.commitEvolved(parsed.code, { summary, generation: input.generation, gate: gateSummaryOf(report) });
          runtime.reload(`evolved v${record.version}`);
          const outcome: EvolutionOutcome = { outcome: "adopted", version: record.version, summary, attempts, reason: null, gate: report };
          this.record(input.generation, outcome, this.now() - started, usage);
          this.log("reflex_evolve_adopted", { version: record.version, summary, attempts });
          this.options.onAdopted?.({ version: record.version, summary, generation: input.generation });
          return outcome;
        }
        reason = !report.static.ok ? `静态检查：${report.static.problems.join("；")}` : `${gateSummary(report)}`;
        const feedback = [publicFeedback(report), holdoutFeedback(report)].filter(Boolean).join("\n\n");
        messages.push(
          { role: "assistant", content: reply.text },
          { role: "user", content: `你的脚本没有通过验证门禁（${gateSummary(report)}）。\n\n${feedback}\n\n请修正并输出完整的新脚本（同样的输出格式）。不要针对上面的单个场景写死常量。` },
        );
      }
      // the batch was analysed and found no passable fix: those deaths are answered, do not hand them to the next run
      store.clearPendingDeaths();
      const outcome: EvolutionOutcome = { outcome: "discarded", version: null, summary: "", attempts, reason: `草稿没有通过门禁，已丢弃，原版继续运行（${reason}）`, gate: lastReport };
      this.record(input.generation, outcome, this.now() - started, usage);
      this.log("reflex_evolve_discarded", { attempts, reason });
      return outcome;
    } catch (error) {
      const outcome: EvolutionOutcome = { outcome: "error", version: null, summary: "", attempts, reason: `进化请求失败：${(error as Error).message}`, gate: lastReport };
      this.record(input.generation, outcome, this.now() - started, usage);
      this.log("reflex_evolve_failed", { error: (error as Error).message });
      return outcome;
    }
  }
}
