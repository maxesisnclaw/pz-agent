/**
 * The plan-generation benchmark: forty real situations, the production system prompt and the production
 * `submit_plan` schema, the real endpoint from `runtime/.env` (deepseek-v4.1-flash).
 *
 * For every situation the model gets exactly what a wake-up carries — `[EVENTS stateSeq=N]`, a `[PLAN]` line and the
 * `[现场]` block — and its tool call is put through the same `compilePlan` the daemon uses, with the keys that
 * situation really has. When the plan is refused, one more call is made with the refusal as the tool result (the
 * single-turn self-correction a live run gets), and only its result is reported separately.
 *
 * Usage: bun run scripts/dag-gen-benchmark.ts [--only=s01,s05] [--verbose]
 * Output: a summary on stdout and the full detail in `logs/dag-benchmark-result.json` (git-ignored).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, RUNTIME_ROOT } from "../src/config";
import { SUBMIT_PLAN_DESCRIPTION, SUBMIT_PLAN_PARAMETERS } from "../src/l2-tools";
import { compilePlan, type PlanView } from "../src/plan-dag";
import { planView } from "../src/plan-dag";
import { SYSTEM_PROMPT } from "../src/prompt";
import { keysOf, renderSituation, SCENARIOS } from "./dag-bench-scenarios";

const config = loadConfig();
const token = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);
const only = token ? token.split(",").map((id) => id.trim()).filter(Boolean) : null;
const verbose = process.argv.includes("--verbose");
const scenarios = only ? SCENARIOS.filter((scenario) => only.some((prefix) => scenario.id === prefix || scenario.id.startsWith(prefix + "-"))) : SCENARIOS;

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  total: number;
}

interface Attempt {
  ok: boolean;
  ms: number;
  usage: Usage;
  error?: string;
  /** What compilePlan said, when it refused. */
  issues?: string[];
  hint?: string;
  /** The compiled plan as the screen would show it. */
  view?: PlanView;
  /** The raw arguments the model wrote (kept for the failure analysis). */
  raw?: unknown;
  nodeCount?: number;
  askBranches?: number;
}

interface ScenarioResult {
  id: string;
  name: string;
  firstPass: boolean;
  selfCorrected: boolean;
  attempts: Attempt[];
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}

const PLAN_TOOL = {
  type: "function" as const,
  function: { name: "submit_plan", description: SUBMIT_PLAN_DESCRIPTION, parameters: SUBMIT_PLAN_PARAMETERS },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function postChat(messages: ChatMessage[]): Promise<{ message: ChatMessage; usage: Usage }> {
  const body = {
    model: config.llm.model,
    messages,
    tools: [PLAN_TOOL],
    tool_choice: "auto",
    max_tokens: Math.min(4_000, config.llm.maxOutputTokens),
    stream: false,
  };
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${config.llm.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.llm.apiKey}`,
          [config.llm.sessionHeader]: "pz-agent-dag-benchmark",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const payload = (await response.json()) as {
        choices?: Array<{ message?: ChatMessage }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; total_tokens?: number };
      };
      const message = payload.choices?.[0]?.message;
      if (!message) throw new Error("no message in the reply");
      return {
        message,
        usage: {
          input: payload.usage?.prompt_tokens ?? 0,
          output: payload.usage?.completion_tokens ?? 0,
          cacheRead: payload.usage?.prompt_tokens_details?.cached_tokens ?? 0,
          total: payload.usage?.total_tokens ?? 0,
        },
      };
    } catch (error) {
      lastError = (error as Error).message;
      await sleep(800 * (attempt + 1));
    }
  }
  throw new Error(`endpoint failed after retries: ${lastError}`);
}

const countAskBranches = (raw: unknown): number => {
  const text = JSON.stringify(raw);
  return (text.match(/ask_l2:/g) ?? []).length;
};

async function runScenario(scenario: (typeof SCENARIOS)[number], index: number): Promise<ScenarioResult> {
  const situation = renderSituation(scenario.facts);
  const knownKeys = keysOf(scenario.facts);
  const baseMessages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `[EVENTS stateSeq=${index + 1}]\n[PLAN] ${scenario.trigger}\n\n[现场]\n${situation}` },
  ];
  const attempts: Attempt[] = [];
  const result: ScenarioResult = { id: scenario.id, name: scenario.name, firstPass: false, selfCorrected: false, attempts };
  let messages = baseMessages;

  for (let round = 0; round < 2; round++) {
    const started = Date.now();
    let reply: { message: ChatMessage; usage: Usage };
    try {
      reply = await postChat(messages);
    } catch (error) {
      attempts.push({ ok: false, ms: Date.now() - started, usage: { input: 0, output: 0, cacheRead: 0, total: 0 }, error: (error as Error).message });
      break;
    }
    const ms = Date.now() - started;
    const call = reply.message.tool_calls?.find((entry) => entry.function.name === "submit_plan") ?? reply.message.tool_calls?.[0];
    if (!call) {
      attempts.push({ ok: false, ms, usage: reply.usage, error: "the model answered without calling submit_plan", raw: reply.message.content ?? "" });
      messages = [...messages, { role: "assistant", content: reply.message.content ?? "" }, { role: "user", content: "别解释，直接调用 submit_plan 交一张图" }];
      continue;
    }
    let raw: unknown;
    let parseError: string | null = null;
    try {
      raw = JSON.parse(call.function.arguments);
    } catch (error) {
      parseError = `submit_plan 的参数不是合法 JSON：${(error as Error).message}`;
    }
    const compiled = parseError ? { ok: false as const, error: "bad_json", issues: [parseError], hint: "把参数写成合法 JSON" } : compilePlan(raw, { knownKeys });
    if (compiled.ok) {
      attempts.push({
        ok: true,
        ms,
        usage: reply.usage,
        raw,
        nodeCount: compiled.plan.nodes.length,
        askBranches: countAskBranches(raw),
        view: planView(compiled.plan, {}),
      });
      if (round === 0) result.firstPass = true;
      else result.selfCorrected = true;
      break;
    }
    attempts.push({ ok: false, ms, usage: reply.usage, error: compiled.error, issues: compiled.issues, hint: compiled.hint, raw });
    if (verbose) console.log(`  ! ${scenario.id} attempt ${round + 1} refused: ${compiled.error} :: ${compiled.issues.join(" / ")}`);
    messages = [
      ...messages,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }],
        ...(reply.message.reasoning_content ? { reasoning_content: reply.message.reasoning_content } : {}),
      },
      { role: "tool", tool_call_id: call.id, content: JSON.stringify(compiled) },
      { role: "user", content: "上面这张图被拒了。按 issues 逐条改（只用现场给出的 key 和编号），重新调用 submit_plan 交一张完整的图。" },
    ];
  }
  return result;
}

const startedAt = new Date().toISOString();
console.log(`dag benchmark: model=${config.llm.model} endpoint=${config.llm.baseUrl} scenarios=${scenarios.length}`);
const results: ScenarioResult[] = [];
for (const [index, scenario] of scenarios.entries()) {
  const result = await runScenario(scenario, index);
  results.push(result);
  const first = result.attempts[0];
  const last = result.attempts.at(-1)!;
  console.log(
    `${String(index + 1).padStart(2, "0")} ${scenario.id.padEnd(26)} first=${result.firstPass ? "PASS" : "FAIL"} retired=${result.selfCorrected ? "PASS" : "-"} ` +
      `ms=${result.attempts.map((entry) => entry.ms).join("+")} tokens=${result.attempts.reduce((sum, entry) => sum + entry.usage.total, 0)} ` +
      `cache=${result.attempts.reduce((sum, entry) => sum + entry.usage.cacheRead, 0)}${first.ok ? ` nodes=${first.nodeCount} ask=${first.askBranches}` : ` why=${(last.issues ?? [last.error]).slice(0, 1).join("")?.slice(0, 120)}`}`,
  );
}

const sum = (pick: (attempt: Attempt) => number): number => results.reduce((total, result) => total + result.attempts.reduce((inner, attempt) => inner + pick(attempt), 0), 0);
const firstPass = results.filter((result) => result.firstPass).length;
const selfCorrected = results.filter((result) => !result.firstPass && result.selfCorrected).length;
const failed = results.length - firstPass - selfCorrected;
const attemptsTotal = results.reduce((total, result) => total + result.attempts.length, 0);
const totalMs = sum((attempt) => attempt.ms);
const usage = {
  input: sum((attempt) => attempt.usage.input),
  output: sum((attempt) => attempt.usage.output),
  cacheRead: sum((attempt) => attempt.usage.cacheRead),
  totalTokens: sum((attempt) => attempt.usage.total),
};
const firstAttempts = results.map((result) => result.attempts[0]).filter((attempt): attempt is Attempt => !!attempt);
const firstAttemptMs = firstAttempts.reduce((total, attempt) => total + attempt.ms, 0);
const cacheRate = usage.input > 0 ? usage.cacheRead / usage.input : 0;
const summary = {
  startedAt,
  finishedAt: new Date().toISOString(),
  model: config.llm.model,
  endpoint: config.llm.baseUrl,
  scenarios: results.length,
  firstPass,
  firstPassRate: results.length > 0 ? firstPass / results.length : 0,
  selfCorrected,
  afterRetryPass: firstPass + selfCorrected,
  afterRetryRate: results.length > 0 ? (firstPass + selfCorrected) / results.length : 0,
  failed,
  averageLatencyMs: attemptsTotal > 0 ? Math.round(totalMs / attemptsTotal) : 0,
  averageFirstCallLatencyMs: firstAttempts.length > 0 ? Math.round(firstAttemptMs / firstAttempts.length) : 0,
  usage,
  cacheHitRate: Math.round(cacheRate * 10_000) / 10_000,
  averageNodes: Math.round((firstAttempts.reduce((total, attempt) => total + (attempt.nodeCount ?? 0), 0) / Math.max(1, firstAttempts.length)) * 10) / 10,
};

const resultFile = resolve(RUNTIME_ROOT, "..", "logs", "dag-benchmark-result.json");
mkdirSync(join(resultFile, ".."), { recursive: true });
writeFileSync(resultFile, JSON.stringify({ summary, results }, null, 2), "utf8");

console.log("");
console.log(`first-pass   ${firstPass}/${results.length} (${(summary.firstPassRate * 100).toFixed(1)}%)`);
console.log(`self-correct ${selfCorrected}/${results.length}; after retry ${firstPass + selfCorrected}/${results.length} (${(summary.afterRetryRate * 100).toFixed(1)}%)`);
console.log(`latency      avg ${summary.averageLatencyMs} ms per call, ${summary.averageFirstCallLatencyMs} ms first calls`);
console.log(`tokens       input ${usage.input}, output ${usage.output}, cacheRead ${usage.cacheRead}, total ${usage.totalTokens}, cache hit ${(cacheRate * 100).toFixed(1)}%`);
console.log(`detail       ${resultFile}`);
const samples = results.filter((result) => result.firstPass).slice(0, 3);
for (const sample of samples) {
  const scenario = SCENARIOS.find((entry) => entry.id === sample.id)!;
  console.log(`\n--- sample ${sample.id} ${scenario.name} ---`);
  console.log(JSON.stringify(sample.attempts[0]!.raw, null, 1));
}
const failures = results.filter((result) => !result.firstPass && !result.selfCorrected);
if (failures.length > 0) {
  console.log(`\nfailed: ${failures.map((result) => result.id).join(", ")}`);
}
