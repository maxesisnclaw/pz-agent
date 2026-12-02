import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { silentLog, type LogFn } from "./infra";
import type { MacroGoal } from "./macro-goal";

/**
 * Survival across generations: what earlier lives proved works (champions), how they died and what to do instead
 * (pitfalls), what keeps blocking every life (bottlenecks), and the one unexplored question this life is for
 * (experiment). The four columns are deliberately separate: champions keep the best runs from being averaged away,
 * pitfalls keep one bad death from turning into a fear of everything, bottlenecks are the only place a repeated wall is
 * allowed to become a rule, and the experiment stops the agent from polishing a local optimum.
 *
 * Nothing here invents a restriction. A pitfall only carries an adjustment when the autopsy produced one, and the
 * validator refuses blanket bans ("never leave the house", "stop scavenging", "never fight", "never climb a window"):
 * those are not conditional adjustments and would trade every future life for one death.
 */

export const GENERATIONS_FILE = "generations.json";
export const DEFAULT_RESPAWN_DELAY_MS = 30_000;
export const MAX_CHAMPIONS = 2;
export const PITFALL_GENERATIONS = 3;
/** How many of the last generations a bottleneck must appear in to stay on the list. */
export const BOTTLENECK_WINDOW = 3;

export interface ChampionRecord {
  generation: number;
  saveName: string | null;
  /** How long the character lived, ms. */
  survivedMs: number;
  gameDays: number;
  zombieKills: number;
  clearedHouses: number;
  storedItems: number;
  /** The run's working playbook, in plain words, from the autopsy (empty when none was produced). */
  playbook: string;
  endedAt: string;
}

export interface PitfallRecord {
  generation: number;
  at: string;
  /** The fact: what killed this character. */
  cause: string;
  detail: string;
  /** The condition under which the alternative applies ("听到第三只僵尸靠近"). */
  condition: string | null;
  /** What to do instead under that condition; null when the autopsy produced none. */
  instead: string | null;
}

export interface BottleneckRecord {
  id: string;
  text: string;
  /** Generations that got stuck on it. */
  generations: number[];
}

export interface ExperimentRecord {
  id: string;
  text: string;
  generation: number;
  at: string;
  /** What this life learned about it, written at the end of the generation. */
  result: string | null;
}

/** One change of the live 4 Hz script: a new version the model wrote after a death went live, or a rollback to an older one. */
export interface ReflexEventRecord {
  at: string;
  /** The generation whose death caused it. */
  generation: number;
  kind: "adopted" | "rolled_back";
  version: number;
  /** One plain-words sentence about what changed (or why it was rolled back). */
  summary: string;
}

export const MAX_REFLEX_EVENTS = 8;

/** How many lives the monitor keeps: six is the shortest window it compares, thirty covers a whole reset cycle. */
export const MAX_RUN_HISTORY = 30;

/** One finished life as the cross-generation monitor reads it. */
export interface GenerationRunRecord {
  generation: number;
  endedAt: string;
  aliveMs: number;
  gameDays: number;
  zombieKills: number;
  clearedHouses: number;
  storedItems: number;
  reflexVersion: number;
  earlyDeath: boolean;
}

/** The monitor's own memory: what it last rang about and when, so one bad stretch does not ring on every death. */
export interface EvolutionMonitorState {
  lastAlertGen: number | null;
  lastAlertAt: string | null;
  lastAlertKind: "regression" | "stagnation" | null;
  lastAlertSummary: string | null;
}

const emptyMonitor = (): EvolutionMonitorState => ({ lastAlertGen: null, lastAlertAt: null, lastAlertKind: null, lastAlertSummary: null });

export interface EvolutionState {
  version: 1;
  generation: number;
  champions: ChampionRecord[];
  pitfalls: PitfallRecord[];
  bottlenecks: BottleneckRecord[];
  currentExperiment: ExperimentRecord | null;
  nextExperiment: ExperimentRecord | null;
  /** Experiment ids some generation already took on. */
  tried: string[];
  /** The latest changes of the live reflex script (newest last). */
  reflex?: ReflexEventRecord[];
  /** The last lives, one record per generation (newest last, at most {@link MAX_RUN_HISTORY}); the monitor's input. */
  runs?: GenerationRunRecord[];
  /** The main objective of this life (`macro-goal.ts`); null or absent = none yet. Reset when a new life starts. */
  macroGoal?: MacroGoal | null;
  /** Ids of the main objectives this life already closed (so the same trip is not proposed twice in one life). */
  completedGoals?: string[];
  /** When the evolution monitor last rang, and why. */
  monitor?: EvolutionMonitorState;
  updatedAt: string;
}

export interface EvolutionSummary {
  generation: number;
  champions: string[];
  pitfalls: string[];
  bottlenecks: string[];
  experiment: string | null;
  nextExperiment: string | null;
}

/** The four columns in the viewer's words, one short text each (null while the column has nothing yet). */
export interface EvolutionView {
  generation: number;
  /** Best earlier run and its working playbook. */
  champion: string | null;
  /** The latest death (fact) and the walls that keep recurring. */
  cause: string | null;
  /** `condition → what to do instead`, from the latest autopsy that produced one. */
  adjustment: string | null;
  currentExperiment: string | null;
  nextExperiment: string | null;
  /** The latest change of the emergency-reaction script in the viewer's words (an upgrade after a death, or a rollback), null when it never changed. */
  reflex: string | null;
}

/** Experiments to hand out, one per generation. Each is a question about this world, not a rule. */
export const EXPERIMENT_POOL: ReadonlyArray<{ id: string; text: string }> = [
  { id: "solo_fight", text: "遇到一两只落单僵尸时迎战一次，记录挥击次数和掉血" },
  { id: "sleep_bed", text: "在安全屋的床上睡到自然醒，记录醒来后的疲劳和花掉的时间" },
  { id: "kitchen_only", text: "只翻厨房，看前两天的食物够不够吃" },
  { id: "window_entry", text: "白天从没上锁的窗户翻进民宅，看会不会惊动附近的僵尸" },
  { id: "night_route", text: "宵禁前后各走一遍同一条回家路线，比较路上遇到的僵尸" },
  { id: "two_house_run", text: "一次出门只搜两栋房子就回家，看入库存了多少东西" },
  { id: "tool_first", text: "进屋先翻车库和工具柜，看能不能早些拿到趁手的武器" },
  { id: "water_plan", text: "记下这代人每天喝掉多少水，看安全屋的存水够几天" },
];

export class EvolutionError extends Error {
  constructor(readonly issues: string[]) {
    super(`evolution ledger rejected: ${issues.join("; ")}`);
    this.name = "EvolutionError";
  }
}

/**
 * Words that turn an adjustment into a blanket ban. A pitfall has to say when the alternative applies; "never leave
 * the house" is not an alternative, it is a different way to die slowly.
 */
const BAN_WORDS = /(绝不|永不|永远不|再也不|不再|从此不|一律不|完全不|彻底不|从不|禁止一切|再也不许)/;
const BAN_VERBS = /(出门|外出|离家|搜刮|翻找|战斗|打架|还手|翻窗|开窗|窗户|进屋|上楼|下楼|开车|用枪|开枪|探索)/i;
const BAN_ENGLISH = /\bnever\b[^.]*\b(leave|go out|scavenge|loot|fight|climb|search|open|explore)\b|\bstop\b[^.]*\b(scavenging|looting|fighting|climbing|exploring)\b/i;

/** True when `text` is a blanket prohibition rather than a conditional adjustment. */
export function isUnconditionalBan(text: string): boolean {
  if (BAN_ENGLISH.test(text)) return true;
  return BAN_WORDS.test(text) && BAN_VERBS.test(text);
}

export interface PitfallInput {
  cause: string;
  detail?: string;
  condition?: string | null;
  instead?: string | null;
}

/** Strict check of what goes into the pitfalls column; returns every issue, not just the first. */
export function validatePitfall(input: PitfallInput): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!input.cause?.trim()) issues.push("cause is empty");
  if (input.instead != null && input.instead.trim()) {
    if (!input.condition?.trim()) issues.push("instead without a condition: say when the alternative applies");
    if (isUnconditionalBan(input.instead)) issues.push(`instead is an unconditional ban: ${input.instead}`);
    if (input.condition?.trim() && isUnconditionalBan(input.condition)) issues.push(`condition is an unconditional ban: ${input.condition}`);
  }
  return { ok: issues.length === 0, issues };
}

const nowIso = (): string => new Date().toISOString();

/** The first complete JSON object in a model answer (code fences and prose around it are ignored). */
function extractJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

/** What the autopsy writes in `experimentResult` when the model gave none: the experiment is closed as unanswered, not as a result. */
export const EXPERIMENT_UNANSWERED = "本代未能验证：尸检没有回答本代课题";

const AUTOPSY_KEYS = ["cause", "detail", "condition", "instead", "bottleneck", "experimentResult", "playbook"] as const;

/**
 * An answer cut off mid-object (a model that hit its output limit) or wrapped in prose that has a stray brace: the fields
 * that did arrive whole are read one by one, so a death is not lost for want of a closing bracket.
 */
function salvageFields(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  const body = text.slice(start);
  const out: Record<string, unknown> = {};
  for (const key of AUTOPSY_KEYS) {
    const match = new RegExp(`"${key}"\\s*:\\s*(null|"(?:[^"\\\\]|\\\\.)*")`).exec(body);
    if (!match) continue;
    try {
      out[key] = JSON.parse(match[1]!) as unknown;
    } catch {
      // a half-written string: that field is simply missing
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Reads the autopsy answer and says what it had to do to it. A death with a stated cause is always recorded: what is
 * wrong with the rest is repaired or dropped, never a reason to throw the whole answer away (soak r3 lost a life's
 * lesson to a rejected answer whose cause was fine).
 *
 * - no JSON at all, or no `cause` → null (the death fact alone is recorded by the caller);
 * - JSON cut off or wrapped in prose → the fields that arrived whole are used;
 * - `condition` / `instead` that are a blanket ban, or an `instead` with no `condition` → both dropped, the rest kept;
 * - no `experimentResult` → {@link EXPERIMENT_UNANSWERED}.
 */
export function readAutopsy(text: string): { report: AutopsyReport | null; issues: string[] } {
  const issues: string[] = [];
  let parsed: Record<string, unknown> | null = null;
  const raw = extractJson(text);
  if (raw) {
    try {
      const value = JSON.parse(raw) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>;
      else issues.push("json is not an object");
    } catch {
      issues.push("json does not parse");
    }
  } else if (text.includes("{")) issues.push("json is cut off");
  else issues.push("no json");
  if (!parsed) {
    parsed = salvageFields(text);
    if (parsed) issues.push("fields salvaged from broken json");
  }
  if (!parsed) return { report: null, issues };
  const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const cause = str(parsed.cause);
  if (!cause) {
    issues.push("cause is empty");
    return { report: null, issues };
  }
  let condition = str(parsed.condition) || null;
  let instead = str(parsed.instead) || null;
  const pitfall = validatePitfall({ cause, condition, instead });
  if (!pitfall.ok) {
    issues.push(...pitfall.issues.map((issue) => `dropped condition/instead: ${issue}`));
    condition = null;
    instead = null;
  }
  let experimentResult = str(parsed.experimentResult);
  if (!experimentResult) {
    issues.push("experimentResult is empty");
    experimentResult = EXPERIMENT_UNANSWERED;
  }
  return {
    report: { cause, detail: str(parsed.detail), condition, instead, bottleneck: str(parsed.bottleneck) || null, experimentResult, playbook: str(parsed.playbook) },
    issues,
  };
}

/** The autopsy answer as a report, or null when it has no stated cause (see {@link readAutopsy}). */
export function parseAutopsy(text: string): AutopsyReport | null {
  return readAutopsy(text).report;
}
function emptyState(): EvolutionState {
  return {
    version: 1,
    generation: 0,
    champions: [],
    pitfalls: [],
    bottlenecks: [],
    currentExperiment: null,
    nextExperiment: null,
    tried: [],
    updatedAt: nowIso(),
  };
}

/** The four columns on disk (`runtime/data/generations.json`). Loads what is there, repairs what is not. */
export class EvolutionLedger {
  private data: EvolutionState;

  constructor(
    private readonly file: string | null = null,
    seed?: Partial<EvolutionState>,
  ) {
    this.data = { ...emptyState(), ...(this.load() ?? {}), ...(seed ?? {}) };
    this.data.champions = [...(this.data.champions ?? [])].sort(championOrder).slice(0, MAX_CHAMPIONS);
    this.data.pitfalls = trimPitfalls([...(this.data.pitfalls ?? [])]);
    this.data.bottlenecks = trimBottlenecks([...(this.data.bottlenecks ?? [])]);
    this.data.tried = [...new Set(this.data.tried ?? [])];
    this.data.runs = [...(this.data.runs ?? [])].sort((a, b) => a.generation - b.generation).slice(-MAX_RUN_HISTORY);
    this.data.monitor = { ...emptyMonitor(), ...(this.data.monitor ?? {}) };
  }

  get state(): EvolutionState {
    return this.data;
  }

  get generation(): number {
    return this.data.generation;
  }

  /** The champion column: at most two runs, best first by how long they lived, then by what they stored. */
  addChampion(record: ChampionRecord): void {
    const others = this.data.champions.filter((champion) => champion.generation !== record.generation);
    this.data.champions = [...others, record].sort(championOrder).slice(0, MAX_CHAMPIONS);
    this.persist();
  }

  /** The pitfall column: the last three generations' deaths, fact plus (when the autopsy gave one) the alternative. */
  addPitfall(generation: number, input: PitfallInput): PitfallRecord {
    const check = validatePitfall(input);
    if (!check.ok) throw new EvolutionError(check.issues);
    const record: PitfallRecord = {
      generation,
      at: nowIso(),
      cause: input.cause.trim(),
      detail: (input.detail ?? "").trim(),
      condition: input.condition?.trim() ? input.condition.trim() : null,
      instead: input.instead?.trim() ? input.instead.trim() : null,
    };
    this.data.pitfalls = trimPitfalls([...this.data.pitfalls.filter((entry) => entry.generation !== generation), record]);
    this.persist();
    return record;
  }

  /** The live reflex script changed (a version went live after a death, or it was rolled back): the sentence goes into `generations.json`. */
  addReflexEvent(record: Omit<ReflexEventRecord, "at"> & { at?: string }): ReflexEventRecord {
    const full: ReflexEventRecord = { ...record, at: record.at ?? nowIso(), summary: record.summary.trim().slice(0, 120) };
    this.data.reflex = [...(this.data.reflex ?? []), full].slice(-MAX_REFLEX_EVENTS);
    this.persist();
    return full;
  }

  /** One life's numbers, one record per generation (a repeated death updates its row), newest last, at most thirty. */
  recordRun(run: GenerationRunRecord): void {
    const kept = (this.data.runs ?? []).filter((entry) => entry.generation !== run.generation);
    this.data.runs = [...kept, { ...run }].sort((a, b) => a.generation - b.generation).slice(-MAX_RUN_HISTORY);
    this.persist();
  }

  runs(): GenerationRunRecord[] {
    return (this.data.runs ?? []).map((run) => ({ ...run }));
  }

  monitorState(): EvolutionMonitorState {
    return { ...emptyMonitor(), ...(this.data.monitor ?? {}) };
  }

  recordMonitorAlert(alert: { generation: number; at: string; kind: "regression" | "stagnation"; summary: string }): void {
    this.data.monitor = { lastAlertGen: alert.generation, lastAlertAt: alert.at, lastAlertKind: alert.kind, lastAlertSummary: alert.summary.trim().slice(0, 200) };
    this.persist();
  }

  /** A wall that more than one generation ran into; single sightings are not bottlenecks. */
  addBottleneck(text: string, generation: number): void {
    const wanted = text.trim();
    if (!wanted) return;
    const existing = this.data.bottlenecks.find((entry) => entry.text === wanted);
    const generations = existing ? [...new Set([...existing.generations, generation])] : [generation];
    const entry: BottleneckRecord = { id: existing?.id ?? `bn-${this.data.bottlenecks.length + 1}`, text: wanted, generations };
    this.data.bottlenecks = trimBottlenecks([...this.data.bottlenecks.filter((other) => other.text !== wanted), entry]);
    this.persist();
  }

  /** Hand this generation its question. A generation always has exactly one. */
  assignExperiment(generation: number): ExperimentRecord {
    if (this.data.currentExperiment && this.data.currentExperiment.generation === generation) return this.data.currentExperiment;
    const chosen = this.data.nextExperiment ?? this.pickUntried(generation);
    const experiment: ExperimentRecord = { ...chosen, generation, at: nowIso(), result: null };
    this.data.currentExperiment = experiment;
    this.data.nextExperiment = null;
    if (!this.data.tried.includes(experiment.id)) this.data.tried.push(experiment.id);
    this.persist();
    return experiment;
  }

  /** End of the generation: its question must be answered before the next one is proposed. */
  reconcileExperiment(result: string): void {
    const current = this.data.currentExperiment;
    if (!current) throw new EvolutionError(["no experiment is open for this generation"]);
    if (!result.trim()) throw new EvolutionError(["experiment result is empty: the question must be answered"]);
    current.result = result.trim();
    this.persist();
  }

  /** The next generation's question: a topic no generation has tried yet. */
  proposeNext(generation: number): ExperimentRecord {
    const experiment = this.pickUntried(generation);
    this.data.nextExperiment = experiment;
    this.persist();
    return experiment;
  }

  /** A new life begins on the question proposed at the end of the last one. */
  advanceGeneration(generation: number): ExperimentRecord {
    this.data.generation = generation;
    // a new life starts its own main objective: the dead one's trip is not carried over, nor is what it closed
    this.data.macroGoal = null;
    this.data.completedGoals = [];
    const experiment = this.assignExperiment(generation);
    this.persist();
    return experiment;
  }

  /** The main objective of this life (`macro-goal.ts`), or null when none was set yet (an older `generations.json`). */
  macroGoal(): MacroGoal | null {
    return this.data.macroGoal ?? null;
  }

  /** Writes the main objective (null clears it). */
  setMacroGoal(goal: MacroGoal | null): void {
    this.data.macroGoal = goal;
    this.persist();
  }

  /** The objectives this life already closed. */
  completedGoals(): string[] {
    return [...(this.data.completedGoals ?? [])];
  }

  /** Closes an objective: its id is remembered for this life, and it stops being the main one. */
  completeMacroGoal(id: string): void {
    const completed = new Set(this.data.completedGoals ?? []);
    completed.add(id);
    this.data.completedGoals = [...completed];
    if (this.data.macroGoal?.id === id) this.data.macroGoal = { ...this.data.macroGoal, status: "done", updatedAt: nowIso() };
    this.persist();
  }

  /** The brief the in-game prompt and the console both read. */
  summary(): EvolutionSummary {
    const experiment = this.data.currentExperiment;
    return {
      generation: this.data.generation,
      champions: this.data.champions.map(championLine),
      pitfalls: this.data.pitfalls.map(pitfallLine),
      bottlenecks: recurringBottlenecks(this.data.bottlenecks).map((entry) => `${entry.text}（第 ${entry.generations.join("/")} 代）`),
      experiment: experiment ? `${experiment.text}${experiment.result ? `（上代结论：${experiment.result}）` : ""}` : null,
      nextExperiment: this.data.nextExperiment?.text ?? null,
    };
  }

  /** The same four columns as short viewer texts, for the stream pages. */
  view(): EvolutionView {
    const best = this.data.champions[0];
    const pitfall = this.data.pitfalls[0];
    const withRule = this.data.pitfalls.find((entry) => entry.instead && entry.condition);
    const walls = recurringBottlenecks(this.data.bottlenecks).map((entry) => entry.text);
    const cause = [pitfall ? [pitfall.cause, pitfall.detail].filter(Boolean).join("，") : "", walls.length > 0 ? `反复卡住：${walls.join("、")}` : ""].filter(Boolean).join("；");
    return {
      generation: this.data.generation,
      champion: best ? championText(best) : null,
      cause: cause || null,
      adjustment: withRule ? `${withRule.condition} → ${withRule.instead}` : null,
      currentExperiment: this.data.currentExperiment?.text ?? null,
      nextExperiment: this.data.nextExperiment?.text ?? null,
      reflex: reflexLine(this.data.reflex?.at(-1)),
    };
  }

  private pickUntried(generation: number): ExperimentRecord {
    const untried = EXPERIMENT_POOL.find((entry) => !this.data.tried.includes(entry.id));
    const chosen = untried ?? EXPERIMENT_POOL[(generation + EXPERIMENT_POOL.length) % EXPERIMENT_POOL.length]!;
    return { id: chosen.id, text: chosen.text, generation, at: nowIso(), result: null };
  }

  private load(): EvolutionState | null {
    if (!this.file || !existsSync(this.file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<EvolutionState>;
      if (parsed.version !== 1) return null;
      return parsed as EvolutionState;
    } catch {
      return null;
    }
  }

  private persist(): void {
    this.data.updatedAt = nowIso();
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    renameSync(temp, this.file);
  }
}

/** `应急反应更新（第 3 代教训）：…` / `应急反应已退回旧版：…` — the one line the stream shows for the latest script change. */
function reflexLine(event: ReflexEventRecord | undefined): string | null {
  if (!event) return null;
  return event.kind === "adopted" ? `应急反应更新（第 ${event.generation} 代教训）：${event.summary}` : `应急反应已退回旧版：${event.summary}`;
}

const championOrder = (a: ChampionRecord, b: ChampionRecord): number =>
  b.survivedMs - a.survivedMs || b.storedItems - a.storedItems || a.generation - b.generation;

function trimPitfalls(pitfalls: PitfallRecord[]): PitfallRecord[] {
  const generations = [...new Set(pitfalls.map((entry) => entry.generation))].sort((a, b) => b - a).slice(0, PITFALL_GENERATIONS);
  return pitfalls.filter((entry) => generations.includes(entry.generation)).sort((a, b) => b.generation - a.generation);
}

function trimBottlenecks(bottlenecks: BottleneckRecord[]): BottleneckRecord[] {
  const highest = bottlenecks.reduce((max, entry) => Math.max(max, ...entry.generations), 0);
  return bottlenecks
    .map((entry) => ({ ...entry, generations: [...new Set(entry.generations)].sort((a, b) => a - b) }))
    // only the ones still current: a wall nobody hit in the last `BOTTLENECK_WINDOW` generations is history
    .filter((entry) => entry.generations.some((generation) => generation > highest - BOTTLENECK_WINDOW))
    .sort((a, b) => b.generations.at(-1)! - a.generations.at(-1)!);
}

/** The entries that blocked more than one of the last generations: what the brief calls a bottleneck. */
export function recurringBottlenecks(bottlenecks: BottleneckRecord[]): BottleneckRecord[] {
  const highest = bottlenecks.reduce((max, entry) => Math.max(max, ...entry.generations), 0);
  return bottlenecks.filter((entry) => entry.generations.filter((generation) => generation > highest - BOTTLENECK_WINDOW).length >= 2);
}

function championLine(champion: ChampionRecord): string {
  const hours = Math.floor(champion.survivedMs / 3_600_000);
  const minutes = Math.round((champion.survivedMs % 3_600_000) / 60_000);
  const time = hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分钟`;
  const playbook = champion.playbook ? `；打法：${champion.playbook}` : "";
  return `第 ${champion.generation} 代活了 ${time}，${champion.gameDays} 个游戏日，击杀 ${champion.zombieKills}，入库 ${champion.storedItems} 件${playbook}`;
}

function championText(champion: ChampionRecord): string {
  const hours = Math.floor(champion.survivedMs / 3_600_000);
  const minutes = Math.round((champion.survivedMs % 3_600_000) / 60_000);
  const time = hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分钟`;
  return `第 ${champion.generation} 代存活 ${time}，入库 ${champion.storedItems} 件${champion.playbook ? ` — ${champion.playbook}` : ""}`;
}

function pitfallLine(pitfall: PitfallRecord): string {
  const fact = `第 ${pitfall.generation} 代：${pitfall.cause}${pitfall.detail ? `（${pitfall.detail}）` : ""}`;
  if (!pitfall.instead) return fact;
  return `${fact} → ${pitfall.condition}时改成${pitfall.instead}`;
}

// ---- the death → countdown → next world cycle -----------------------------------------------------------------------

export interface TelemetrySample {
  at: number;
  x: number;
  y: number;
  z: number;
  health: number;
  bodyHealth: number;
  zombies: number;
  task: string | null;
  /** Distance to the closest zombie on the character's floor (tiles); null when none is in sight. */
  nearest?: number | null;
  /** Parts that are bleeding right now. */
  bleeding?: number;
  /** The plan step that was running (its label). */
  step?: string | null;
}

/** What a dead generation left behind, frozen at the moment of death. */
export interface DeathSnapshot {
  generation: number;
  saveName: string | null;
  aliveMs: number;
  gameDays: number;
  zombieKills: number;
  clearedHouses: number;
  storedItems: number;
  /** Short factual cause ("被 4 只僵尸围住打死"), from the last telemetry and the engine's own log. */
  cause: string;
  /** The last ~60 seconds, oldest first. */
  telemetry: TelemetrySample[];
  /** Recent decisions/actions, oldest first. */
  actions: string[];
}

/** The L2 autopsy, strictly validated before it can touch the ledger. */
export interface AutopsyReport {
  cause: string;
  detail: string;
  condition: string | null;
  instead: string | null;
  bottleneck: string | null;
  experimentResult: string;
  playbook: string;
}

export interface RespawnPort {
  /** Cut the stream to the standby screen while the character is dead. */
  standby(label: string): Promise<void> | void;
  safeLogout(reason: string): Promise<{ ok: boolean; finalState?: string }>;
  newSingleplayer(request: { saveName: string; preset?: string }): Promise<unknown>;
  /** Waits until the loading screen of the new world is up (or the game is already in). */
  waitForLoading(timeoutMs: number): Promise<boolean>;
  clickToStart(): Promise<unknown>;
  /** Waits until the new character stands in the world. */
  waitForInGame(timeoutMs: number): Promise<boolean>;
  /** A fresh life: register the starting building, reset the session bookkeeping. */
  onGenerationStart(state: EvolutionState): Promise<void> | void;
}

export interface GenerationStatus {
  generation: number;
  dead: boolean;
  countdownEndsAt: number | null;
  countdownRemainingSec: number | null;
  evolution: EvolutionSummary;
  /** The four columns as short texts for the stream pages. */
  view: EvolutionView;
}

export interface GenerationCycleOptions {
  ledger: EvolutionLedger;
  respawn: RespawnPort;
  now?: () => number;
  respawnDelayMs?: number;
  log?: LogFn;
  /** Preset for the new worlds (`new_singleplayer`). */
  preset?: string;
  loadingTimeoutMs?: number;
  inGameTimeoutMs?: number;
  /** Retries of the loading-screen click while the game answers `still_loading` (default 60 attempts, 2 s apart). */
  clickAttempts?: number;
  clickRetryDelayMs?: number;
  clickTimeoutMs?: number;
}

export const saveNameOf = (generation: number): string => `pz-agent-gen-${generation}`;

export class GenerationCycle {
  private countdownEndsAt: number | null = null;
  private respawning = false;
  /** The safe logout that starts as soon as the countdown does (the exit itself takes ~20 s); the respawn waits for it instead of starting it. */
  private preLogout: Promise<{ ok: boolean; finalState?: string }> | null = null;
  private readonly now: () => number;
  private readonly delayMs: number;
  private readonly log: LogFn;

  constructor(private readonly options: GenerationCycleOptions) {
    this.now = options.now ?? (() => Date.now());
    this.delayMs = options.respawnDelayMs ?? DEFAULT_RESPAWN_DELAY_MS;
    this.log = options.log ?? silentLog;
  }

  get ledger(): EvolutionLedger {
    return this.options.ledger;
  }

  status(): GenerationStatus {
    const ends = this.countdownEndsAt;
    return {
      generation: this.options.ledger.generation,
      dead: ends !== null,
      countdownEndsAt: ends,
      countdownRemainingSec: ends === null ? null : Math.max(0, Math.ceil((ends - this.now()) / 1000)),
      evolution: this.options.ledger.summary(),
      view: this.options.ledger.view(),
    };
  }

  /** Death of the current generation: freeze the columns, start the countdown, cut the stream to standby. */
  async onDeath(death: DeathSnapshot, autopsy: AutopsyReport | null): Promise<GenerationStatus> {
    if (this.countdownEndsAt !== null) return this.status();
    const generation = death.generation;
    const ledger = this.options.ledger;
    this.log("generation_death", { generation, cause: death.cause, aliveMs: death.aliveMs, autopsy: autopsy !== null });

    const playbook = autopsy?.playbook?.trim() ?? "";
    if (death.aliveMs > 0 || death.storedItems > 0) {
      ledger.addChampion({
        generation,
        saveName: death.saveName,
        survivedMs: death.aliveMs,
        gameDays: death.gameDays,
        zombieKills: death.zombieKills,
        clearedHouses: death.clearedHouses,
        storedItems: death.storedItems,
        playbook,
        endedAt: new Date(this.now()).toISOString(),
      });
    }
    const pitfall = autopsy ?? { cause: death.cause, detail: "", condition: null, instead: null };
    try {
      ledger.addPitfall(generation, {
        cause: pitfall.cause,
        detail: pitfall.detail,
        condition: pitfall.condition,
        instead: pitfall.instead,
      });
    } catch (error) {
      // a rejected adjustment never drops the fact: the death is still recorded, without a rule
      this.log("pitfall_rejected", { generation, error: (error as Error).message });
      ledger.addPitfall(generation, { cause: death.cause, detail: death.cause === pitfall.cause ? "" : pitfall.cause });
    }
    if (autopsy?.bottleneck?.trim()) ledger.addBottleneck(autopsy.bottleneck, generation);

    if (ledger.state.currentExperiment) {
      try {
        ledger.reconcileExperiment(autopsy?.experimentResult ?? "");
      } catch (error) {
        this.log("experiment_unanswered", { generation, error: (error as Error).message });
      }
    }
    ledger.proposeNext(generation + 1);

    this.countdownEndsAt = this.now() + this.delayMs;
    await this.options.respawn.standby(`第 ${generation} 代结束：${death.cause}`);
    this.log("generation_countdown", { generation, endsAt: this.countdownEndsAt, delayMs: this.delayMs });
    // leave the dead world now, while the stream sits on the standby screen: by the time the countdown is over the game is
    // already at the main menu and the new world can be started at once
    this.preLogout = this.options.respawn
      .safeLogout(`generation ${generation} is dead`)
      .then((result) => {
        this.log("generation_prelogout", { ok: result.ok, finalState: result.finalState });
        return result;
      })
      .catch((error: Error) => {
        this.log("generation_prelogout_failed", { error: error.message });
        return { ok: false } as { ok: boolean; finalState?: string };
      });
    return this.status();
  }

  /** Called on a timer; does nothing until the countdown is over. */
  async tick(): Promise<void> {
    const ends = this.countdownEndsAt;
    if (ends === null || this.respawning || this.now() < ends) return;
    this.respawning = true;
    try {
      await this.respawn();
    } catch (error) {
      this.log("generation_respawn_failed", { error: (error as Error).message });
      // try again in a minute rather than spinning
      this.countdownEndsAt = this.now() + 60_000;
    } finally {
      this.respawning = false;
    }
  }

  private async respawn(): Promise<void> {
    const { respawn } = this.options;
    const ledger = this.options.ledger;
    const nextGeneration = ledger.generation + 1;
    const saveName = saveNameOf(nextGeneration);
    this.log("generation_respawn_begin", { generation: nextGeneration, saveName });

    // the logout normally started with the countdown; one that did not finish cleanly gets one more try here
    const early = this.preLogout;
    this.preLogout = null;
    let logout = early ? await early : await respawn.safeLogout(`generation ${ledger.generation} is dead`);
    if (early && !logout.ok) logout = await respawn.safeLogout(`generation ${ledger.generation} is dead (retry)`);
    this.log("generation_respawn_logout", { ok: logout.ok, finalState: logout.finalState });
    await respawn.newSingleplayer({ saveName, preset: this.options.preset });
    const loading = await respawn.waitForLoading(this.options.loadingTimeoutMs ?? 180_000);
    this.log("generation_respawn_loading", { loading });
    if (loading) await this.clickWhenReady();
    const inGame = await respawn.waitForInGame(this.options.inGameTimeoutMs ?? 240_000);
    if (!inGame) throw new Error("the new character never reached the world");
    ledger.advanceGeneration(nextGeneration);
    this.countdownEndsAt = null;
    await respawn.onGenerationStart(ledger.state);
    this.log("generation_started", { generation: nextGeneration, saveName, experiment: ledger.state.currentExperiment?.text });
  }

  /**
   * The loading screen is up while the world is still being generated, and the game refuses the click with
   * `still_loading` until it is done (live, 2026-11-29: the screen appeared 1 s after `new_singleplayer` but the world
   * needed another 40 s). One attempt left the new character on that screen until the in-game wait gave up, so the click
   * is retried while the game keeps saying it is still loading.
   */
  private async clickWhenReady(): Promise<void> {
    const delay = this.options.clickRetryDelayMs ?? 2_000;
    const attempts = Math.max(1, this.options.clickAttempts ?? 60);
    const deadline = this.now() + (this.options.clickTimeoutMs ?? 180_000);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.options.respawn.clickToStart();
        this.log("generation_respawn_clicked", { attempts: attempt });
        return;
      } catch (error) {
        const message = (error as Error).message;
        // the bridge's own code, or the message a port throws (the game's text is "the game is still loading")
        const code = (error as { code?: string }).code;
        const stillLoading = code === "still_loading" || /still[-_ ]loading/i.test(message);
        if (attempt >= attempts || this.now() >= deadline || !stillLoading) {
          this.log("generation_respawn_click_failed", { error: message, attempts: attempt });
          return;
        }
      }
      if (delay > 0) await new Promise<void>((done) => setTimeout(done, delay));
    }
  }
}
