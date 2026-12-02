import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SCRIPT_V0 } from "../src/reflex-script/default-script";
import { EVOLVER_SYSTEM, ReflexEvolver, parseReply, type ReflexLlm, type ReflexLlmRequest } from "../src/reflex-script/evolver";
import type { GateReport } from "../src/reflex-script/gate";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { MAX_FUNCTIONS, MAX_LINE_CHARS, checkScriptStatic } from "../src/reflex-script/sandbox";
import { ReflexStore } from "../src/reflex-script/store";

const tmp = (): string => mkdtempSync(join(tmpdir(), "reflex-batch-"));
const toy = (body = "return null;") => `function reflex(snap, mem) {\n  ${body}\n  return null;\n}\nfunction dmn(snap, mem) {\n  return null;\n}\n`;
const gateOk = (): GateReport => ({ ok: true, static: { ok: true, problems: [] }, public: [], holdout: [], publicPassed: 8, publicTotal: 8, holdoutPassed: 4, holdoutTotal: 4, faults: 0, slowTicks: 0, maxTickUs: 100 });
const cause = (n: number, text: string) => ({ generation: n, aliveMs: n * 60_000, cause: text, deathText: `T-3.0s ${text}` });

function fakeLlm(replies: string[]) {
  const requests: ReflexLlmRequest[] = [];
  const llm: ReflexLlm = async (request) => {
    requests.push(JSON.parse(JSON.stringify(request)) as ReflexLlmRequest);
    return { text: replies[Math.min(requests.length - 1, replies.length - 1)]!, usage: { input: 1_000, output: 500, cacheRead: 0 }, ms: 1 };
  };
  return { llm, requests };
}

describe("the static gate refuses compressed scripts", () => {
  test("the factory script and small hand-written scripts pass", () => {
    expect(checkScriptStatic(DEFAULT_SCRIPT_V0)).toEqual({ ok: true, problems: [] });
    expect(checkScriptStatic(toy()).ok).toBe(true);
    expect(checkScriptStatic(toy('if (snap.hp < 30 && snap.hasBandage) return { type: "bandage" };')).ok).toBe(true);
    expect(checkScriptStatic(`function reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return null; }\n`).ok).toBe(true);
  });

  test("a line over the limit is refused with the line number", () => {
    const long = `var padding = "${"x".repeat(MAX_LINE_CHARS)}";\n${toy()}`;
    const check = checkScriptStatic(long);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain(`上限 ${MAX_LINE_CHARS}`);
    expect(check.problems.join("\n")).toContain("第 1 行");
  });

  test("more than six statements on one line is refused", () => {
    const dense = `${toy()}\nfunction pad() { var a = 1; var b = 2; var c = 3; var d = 4; var e = 5; var f = 6; var g = 7; return a + b + c + d + e + f + g; }\n`;
    const check = checkScriptStatic(dense);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain("个分号（上限 6）");
  });

  test("two-letter function names are refused and named", () => {
    const check = checkScriptStatic(`${toy()}function H(snap) { return null; }\nfunction CP(snap) { return null; }\n`);
    expect(check.ok).toBe(false);
    const text = check.problems.join("\n");
    expect(text).toContain("函数名太短：H, CP");
  });

  test("mass-renamed one- and two-letter variables are refused", () => {
    const soup = `var ab = 1;\nvar cd = 2;\nvar ef = 3;\nvar gh = 4;\nvar ij = 5;\nvar kl = 6;\nvar mn = 7;\nvar op = 8;\n${toy()}`;
    const check = checkScriptStatic(soup);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain("变量名被压缩混淆");
    // the ordinary short names the factory script uses do not trip it
    expect(checkScriptStatic(`var x = 1, y = 2, i = 0, dt = 5;\n${toy()}`).ok).toBe(true);
  });

  test(`more than ${MAX_FUNCTIONS} functions is refused`, () => {
    const many = Array.from({ length: MAX_FUNCTIONS + 1 }, (_, i) => `function scan${String(i).padStart(2, "0")}() {\n  return null;\n}`).join("\n");
    const check = checkScriptStatic(`${many}\n${toy()}`);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain("函数（上限 28）");
  });

  test("a v31-style compressed script (inline sample) is refused on every count", () => {
    const squeezed = `function H(s,m){var H=0,CP=0,NV=0;if(s.hp<30){H=1;CP=2;NV=3;}var BG=H+CP+NV;var SA=BG*2;var DS=SA*3;var LC=DS*4;var CA=LC*5;var PX=CA*6;var BT=PX*7;var SW=BT*8;var EZ=SW*9;var uT=EZ*10;var fL=uT*11;var lW=fL*12;var oP=lW*13;var nQ=oP*14;var rR=nQ*15;var tS=rR*16;var vU=tS*17;var wW=vU*18;return 0;}\nfunction CP(s,m){return null;}\nfunction reflex(s,m){return null;}\nfunction dmn(s,m){return null;}\n`;
    const check = checkScriptStatic(squeezed);
    expect(check.ok).toBe(false);
    const text = check.problems.join("\n");
    expect(text).toContain(`上限 ${MAX_LINE_CHARS}`);
    expect(text).toContain("函数名太短");
    expect(text).toContain("变量名被压缩混淆");
  });
});

describe("the store keeps the deaths waiting for the next evolution", () => {
  const legacyMeta = (): string => JSON.stringify({
    version: 1,
    activeVersion: 0,
    lastGoodVersion: 0,
    versions: [{ version: 0, createdAt: "t", source: "builtin", summary: "出厂", parent: null, generation: null, status: "active", activatedAt: null, earlyDeaths: 0, gate: null }],
    evolutions: [],
    updatedAt: "t",
  });

  test("an old meta.json without pendingDeaths loads with an empty queue", () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "meta.json"), legacyMeta(), "utf8");
      const store = ReflexStore.open(dir);
      expect(store.pendingDeaths()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queued deaths are persisted, kept for the live version only, and capped at ten", () => {
    const dir = tmp();
    try {
      const store = ReflexStore.open(dir);
      for (let i = 1; i <= 12; i++) store.recordPendingDeath({ generation: i, at: "t", aliveMs: 1_000 * i, version: 0, cause: `c${i}`, deathText: "x" });
      expect(store.pendingDeaths()).toHaveLength(10);
      expect(store.pendingDeaths()[0]!.generation).toBe(3);
      const reopened = ReflexStore.open(dir);
      expect(reopened.pendingDeaths()).toHaveLength(10);
      expect(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).pendingDeaths).toHaveLength(10);
      // a death counted against another version is not queued
      reopened.recordPendingDeath({ generation: 13, at: "t", aliveMs: 1, version: 7, cause: "old", deathText: "x" });
      expect(reopened.pendingDeaths()).toHaveLength(10);
      // nor does an entry of another version stay once the live version queues one
      reopened.recordPendingDeath({ generation: 14, at: "t", aliveMs: 1, version: 0, cause: "new", deathText: "x" });
      expect(reopened.pendingDeaths().every((entry) => entry.version === 0)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a new version and a rollback both drop the queue of the old one", () => {
    const store = ReflexStore.open(null);
    store.recordPendingDeath({ generation: 1, at: "t", aliveMs: 1, version: 0, cause: "c", deathText: "x" });
    store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v1\n`, { summary: "v1", generation: 1, gate: null });
    expect(store.pendingDeaths()).toEqual([]);
    store.recordPendingDeath({ generation: 2, at: "t", aliveMs: 1, version: 1, cause: "c", deathText: "x" });
    store.rollback("manual");
    expect(store.pendingDeaths()).toEqual([]);
  });

  test("resetToBuiltin puts v0 back, keeps every archived version, and the next evolution continues from the highest number", () => {
    const dir = tmp();
    try {
      const store = ReflexStore.open(dir);
      store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v1\n`, { summary: "v1", generation: 1, gate: null });
      store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v2\n`, { summary: "v2", generation: 2, gate: null });
      store.recordPendingDeath({ generation: 3, at: "t", aliveMs: 1, version: 2, cause: "c", deathText: "x" });
      const reset = store.resetToBuiltin("重置：回到干净基线");
      expect(reset).toEqual({ from: 2, to: 0, reverted: true });
      expect(store.activeVersion).toBe(0);
      expect(store.lastGoodVersion).toBe(0);
      expect(store.activeSource()).toBe(DEFAULT_SCRIPT_V0);
      expect(readFileSync(join(dir, "active.js"), "utf8")).toBe(DEFAULT_SCRIPT_V0);
      expect(store.record(2)).toMatchObject({ status: "reverted", revertReason: "重置：回到干净基线" });
      expect(existsSync(join(dir, "history", "v1.js"))).toBe(true);
      expect(existsSync(join(dir, "history", "v2.js"))).toBe(true);
      expect(store.pendingDeaths()).toEqual([]);
      expect(store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v3\n`, { summary: "v3", generation: 4, gate: null }).version).toBe(3);
      // nothing to redo when the factory version is already live
      expect(ReflexStore.open(null).resetToBuiltin("again")).toEqual({ from: 0, to: 0, reverted: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the evolver waits for a shared cause instead of rewriting on every death", () => {
  test("the first two deaths are queued without a model call; the third sends all three and the recent history, and a 结论：无需修改 is a noop", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    // one reverted version and one live evolved version, so the history has both an adopted and a reverted line
    store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v1\n`, { summary: "先拉开再包扎", generation: 1, gate: null });
    store.rollback("连续 2 代在上线后 10 分钟内阵亡");
    store.commitEvolved(`${DEFAULT_SCRIPT_V0}\n// v2\n`, { summary: "遇怪先退到门口", generation: 2, gate: null });
    store.recordDeath({ aliveMs: 60_000, at: store.active.activatedAt! + 60_000 });
    const model = fakeLlm(["结论：无需修改\n摘要：这几代死因不同，改脚本没有用"]);
    const evolver = new ReflexEvolver({ store, runtime, llm: model.llm, gate: gateOk });
    const first = await evolver.evolveAfterDeath(cause(5, "被 3 只僵尸围在柜子边"));
    expect(first).toMatchObject({ outcome: "queued" });
    const second = await evolver.evolveAfterDeath(cause(6, "开门时被咬"));
    expect(second).toMatchObject({ outcome: "queued" });
    expect(model.requests).toHaveLength(0);
    expect(store.pendingDeaths()).toHaveLength(2);
    const third = await evolver.evolveAfterDeath(cause(7, "走廊里退路被堵"));
    expect(third).toMatchObject({ outcome: "noop", summary: "这几代死因不同，改脚本没有用" });
    expect(model.requests).toHaveLength(1);
    const prompt = model.requests[0]!.messages[0]!.content;
    expect(prompt).toContain("第 5 代（存活 300 秒");
    expect(prompt).toContain("被 3 只僵尸围在柜子边");
    expect(prompt).toContain("开门时被咬");
    expect(prompt).toContain("走廊里退路被堵");
    expect(prompt).toContain("最近 5 条版本变更历史");
    expect(prompt).toContain("已回滚（连续 2 代在上线后 10 分钟内阵亡）");
    expect(prompt).toContain("先拉开再包扎");
    expect(prompt).toContain("遇怪先退到门口");
    expect(store.pendingDeaths()).toEqual([]);
    expect(store.activeVersion).toBe(2); // no script written
    expect(model.requests[0]!.system).toBe(EVOLVER_SYSTEM);
    expect(EVOLVER_SYSTEM).toContain("结论：无需修改");
  });

  test("a death that just triggered a rollback is skipped and not queued", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const model = fakeLlm([`摘要：x\n\`\`\`js\n${DEFAULT_SCRIPT_V0}\n\`\`\``]);
    const evolver = new ReflexEvolver({ store, runtime, llm: model.llm, minDeaths: 1, gate: gateOk });
    expect(await evolver.evolveAfterDeath({ ...cause(3, "刚回滚"), rolledBack: true })).toMatchObject({ outcome: "skipped" });
    expect(model.requests).toHaveLength(0);
    expect(store.pendingDeaths()).toEqual([]);
  });

  test("a full batch with a good candidate is adopted and clears the queue", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const model = fakeLlm([`摘要：遇到成群的怪更早拉开距离\n\`\`\`js\n${DEFAULT_SCRIPT_V0}\n// evolved\n\`\`\``]);
    const evolver = new ReflexEvolver({ store, runtime, llm: model.llm, minDeaths: 2, gate: gateOk });
    expect(await evolver.evolveAfterDeath(cause(1, "a"))).toMatchObject({ outcome: "queued" });
    expect(await evolver.evolveAfterDeath(cause(2, "a"))).toMatchObject({ outcome: "adopted" });
    expect(store.pendingDeaths()).toEqual([]);
    expect(store.activeVersion).toBe(1);
  });

  test("a network error keeps the queue for the next death", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const broken: ReflexLlm = async () => {
      throw new Error("HTTP 502");
    };
    const evolver = new ReflexEvolver({ store, runtime, llm: broken, minDeaths: 2, gate: gateOk });
    await evolver.evolveAfterDeath(cause(1, "a"));
    expect(await evolver.evolveAfterDeath(cause(2, "a"))).toMatchObject({ outcome: "error" });
    expect(store.pendingDeaths()).toHaveLength(2);
  });

  test("a batch that never passes the gate is discarded and clears the queue", async () => {
    const store = ReflexStore.open(null);
    const runtime = new ReflexRuntime({ store });
    const prose = fakeLlm(["我觉得脚本很好，不用改。"]);
    const evolver = new ReflexEvolver({ store, runtime, llm: prose.llm, minDeaths: 2, gate: () => ({ ...gateOk(), ok: false, static: { ok: true, problems: [] } }) });
    await evolver.evolveAfterDeath(cause(1, "a"));
    // the reply has no code block and no 「结论：无需修改」: the model is asked again, then the batch is dropped
    expect(await evolver.evolveAfterDeath(cause(2, "a"))).toBeDefined();
    expect(store.pendingDeaths()).toEqual([]);
  });

  test("parseReply recognises 结论：无需修改 with and without a code block", () => {
    expect(parseReply("结论：无需修改\n摘要：根因在战略").noop).toBe(true);
    expect(parseReply("摘要：这几代死因各异，无需修改脚本").noop).toBe(true);
    expect(parseReply("摘要：改好了\n```js\nfunction reflex(){}\n```").noop).toBe(false);
  });
});
