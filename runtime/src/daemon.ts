import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AlertLog } from "./alerts";
import { RuntimeAnomalyWatch, type AnomalyAlert } from "./anomaly-watch";
import { BilibiliDanmaku, DanmakuInbox, danmakuWakeAllowed } from "./bilibili-danmaku";
import { MaintainerPing } from "./maintainer-ping";
import { BridgeClient } from "./bridge-client";
import { loadChangelog } from "./changelog";
import { ChatOutbox } from "./chat";
import type { RuntimeConfig } from "./config";
import { startControlServer } from "./control-server";
import { EventQueue } from "./events";
import { evaluateEvolutionHealth, evolutionMonitorStatus } from "./evolution-monitor";
import { ExploredBuildings } from "./explored";
import {
  EvolutionLedger,
  GenerationCycle,
  GENERATIONS_FILE,
  readAutopsy,
  saveNameOf,
  type DeathSnapshot,
  type GenerationStatus,
  type RespawnPort,
} from "./generations";
import { createLogger } from "./infra";
import { loadLandmarks } from "./landmarks";
import type { MacroGoal, MacroGoalPort } from "./macro-goal";
import { L1Engine, type DeathFacts } from "./l1-engine";
import { MapLedger } from "./map-ledger";
import { L2Brain } from "./l2-brain";
import { createStreamLink, LivehimeIpc } from "./livehime-ipc";
import { ObsController } from "./obs-controller";
import { createGameTools } from "./l2-tools";
import { createPiBrainSession } from "./pi-session";
import { describePolicyChange, PolicyStore } from "./policy";
import { createReflexLlm, ReflexEvolver } from "./reflex-script/evolver";
import { ReflexRuntime } from "./reflex-script/runtime";
import { ReflexStore } from "./reflex-script/store";
import { ReflexSurface } from "./reflex-script/surface";
import { systemPromptFor } from "./prompt";
import { TokenCostLedger } from "./token-cost";
import { isShutOut, medicalWork, weightRatio, zombiesWithin } from "./world";
import type { PlanNodeEnd } from "./dag-executor";

/** A stable id per install: sent as the configured session header so the endpoint keeps prompt-cache affinity. */
function stableSessionId(dataDir: string): string {
  const file = join(dataDir, "session-id.txt");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const id = `pz-agent-${randomUUID().slice(0, 8)}`;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, `${id}\n`, "utf8");
  return id;
}

/**
 * The death report as the autopsy reads it: numbers, then what the last seconds really looked like.
 *
 * The autopsy used to get `health` printed with a percent sign (the game's own 0-1 reading, 1 for a healthy character),
 * a minute rounded to the nearest whole one and a uniform sample of the telemetry, and wrote "早就掉到 1% 却没包扎" for a
 * character that died 40 seconds after a full-health start (soak-052-final). It now gets the real hit points
 * (`bodyHealth`, 0-100), the seconds between the samples, the distance of the nearest zombie in each, and a computed
 * summary of how the window began and ended, so the cause it writes is the one the numbers show.
 */
export function deathFactsText(death: DeathSnapshot): string {
  const alive = Math.round(death.aliveMs / 1000);
  const aliveText = alive >= 60 ? `${Math.floor(alive / 60)} 分 ${alive % 60} 秒` : `${alive} 秒`;
  const samples = death.telemetry;
  const last = samples.at(-1);
  const sec = (sample: { at: number }): string => (last ? `T-${((last.at - sample.at) / 1000).toFixed(1)}s` : "T-?");
  const row = (sample: DeathSnapshot["telemetry"][number]): string =>
    `${sec(sample)} 身体 ${Math.round(sample.bodyHealth)}% 流血 ${sample.bleeding ?? "?"} 处 最近僵尸 ${sample.nearest ?? "无"} 米 4 格内 ${sample.zombies} 只 动作 ${sample.step ?? sample.task ?? "空闲"}`;
  const summary: string[] = [];
  if (last && samples.length > 1) {
    const first = samples[0]!;
    const windowSec = Math.round((last.at - first.at) / 1000);
    const maxBleeding = Math.max(...samples.map((sample) => sample.bleeding ?? 0));
    const firstClose = samples.find((sample) => sample.zombies > 0);
    const lowest = Math.min(...samples.map((sample) => sample.bodyHealth));
    summary.push(`窗口：死前最后 ${windowSec} 秒（遥测只覆盖这一段，再往前发生了什么这里看不到）`);
    summary.push(`身体血量（0-100，100=满血）：窗口开始 ${Math.round(first.bodyHealth)}% → 倒下时 ${Math.round(last.bodyHealth)}%（窗口内最低 ${Math.round(lowest)}%）`);
    summary.push(`流血：窗口开始 ${first.bleeding ?? "?"} 处，倒下时 ${last.bleeding ?? "?"} 处，窗口内最多 ${maxBleeding} 处`);
    summary.push(`最近的僵尸：窗口开始 ${first.nearest ?? "无"} 米 → 倒下时 ${last.nearest ?? "无"} 米；${firstClose ? `4 格内第一次出现在倒下前 ${((last.at - firstClose.at) / 1000).toFixed(1)} 秒` : "窗口里 4 格内一直没有僵尸"}`);
  }
  const tail = samples.slice(-10).map(row);
  const spread = samples.filter((_, index, all) => index % Math.max(1, Math.floor(all.length / 12)) === 0).map(row);
  return [
    `代：第 ${death.generation} 代`,
    `存活：${aliveText}，${death.gameDays} 个游戏日`,
    `击杀：${death.zombieKills}，搜空栋数：${death.clearedHouses}，入库：${death.storedItems} 件`,
    `死因（引擎记录的事实）：${death.cause}`,
    "写死因时只引用下面数字能证明的事实：窗口之外的过程写“看不到”，不要编出遥测里没有的血量变化或没做过的动作。",
    "",
    ...(summary.length > 0 ? ["遥测摘要：", ...summary, ""] : []),
    "最后 10 条遥测（旧→新，T-秒 = 距倒下还有多少秒）：",
    ...(tail.length > 0 ? tail : ["（没有遥测）"]),
    "",
    "整个窗口的抽样（约每 6 秒一条）：",
    ...(spread.length > 0 ? spread : ["（没有遥测）"]),
    "",
    "最近的动作：",
    ...(death.actions.length > 0 ? death.actions.map((line) => `- ${line}`) : ["（没有记录）"]),
  ].join("\n");
}

export async function startDaemon(config: RuntimeConfig) {
  mkdirSync(join(config.dataDir, "logs"), { recursive: true });
  const log = createLogger(join(config.dataDir, "logs", "runtime.jsonl"));
  const sessionId = stableSessionId(config.dataDir);

  const policy = new PolicyStore(join(config.dataDir, "policy.json"));
  policy.watchFile((error) => log("policy_file_rejected", { error: error.message }));
  const events = new EventQueue();
  const alerts = new AlertLog();
  const explored = new ExploredBuildings(join(config.dataDir, "explored-buildings.json"));
  const bridge = new BridgeClient({ baseUrl: config.bridgeUrl });
  const tokenCost = new TokenCostLedger({ file: join(config.dataDir, "token-usage.jsonl"), price: config.price, currencyRate: config.currencyRate, currencySymbol: config.currencySymbol });
  const ledger = new EvolutionLedger(join(config.dataDir, GENERATIONS_FILE));
  // generation 0 means a fresh install: the first life is generation 1 and gets the first experiment
  ledger.advanceGeneration(Math.max(1, ledger.generation));
  // the main objective of this life lives in generations.json (`macro-goal.ts`); the engine reads and writes it through this port
  const macro: MacroGoalPort = {
    get: () => ledger.macroGoal(),
    set: (goal: MacroGoal | null) => ledger.setMacroGoal(goal),
    completed: () => ledger.completedGoals(),
    complete: (id: string) => ledger.completeMacroGoal(id),
  };
  // the town around the safehouse, read once from the map's zone list; a file that is not there is an empty list, never a failed start
  const landmarks = loadLandmarks();
  log("landmarks_loaded", { count: landmarks.length, kinds: new Set(landmarks.map((landmark) => landmark.kind)).size });

  // the 4 Hz script layer: the live version is whatever `reflex/active.js` holds (the factory v0 on the first start). It is hot-swapped when the
  // evolver (below) commits a new version after a death, and rolled back when two lives in a row end early on it or the sandbox fuse blows.
  const reflexStore = ReflexStore.open(join(config.dataDir, "reflex"));
  const reflexRuntime = new ReflexRuntime({
    store: reflexStore,
    log,
    onChange: (event) => {
      if (event.kind !== "rolled_back") return;
      const why = event.reason?.startsWith("沙盒熔断") ? "脚本接连出错，已自动退回" : (event.reason ?? "已自动退回");
      const summary = `v${event.from ?? "?"} → v${event.version}：${why}`;
      ledger.addReflexEvent({ generation: Math.max(1, ledger.generation), kind: "rolled_back", version: event.version, summary });
      engine.feed.push("assistant", `应急反应已退回旧版（${summary}）`, { tag: "system" });
    },
  });
  const reflexEvolver = new ReflexEvolver({
    store: reflexStore,
    runtime: reflexRuntime,
    llm: config.reflexEvolve ? createReflexLlm(config.llm, sessionId) : null,
    enabled: config.reflexEvolve,
    log,
    onUsage: (usage) => tokenCost.record(config.llm.model, { input: Math.max(0, usage.input - usage.cacheRead), output: usage.output, cacheRead: usage.cacheRead }),
    onAdopted: ({ version, summary, generation }) => {
      ledger.addReflexEvent({ generation, kind: "adopted", version, summary });
      engine.feed.push("assistant", `应急反应更新到 v${version}：${summary}`, { tag: "system" });
    },
  });
  const reflexSurface = new ReflexSurface(reflexRuntime, reflexEvolver);

  log("model_config", { baseUrl: config.llm.baseUrl, model: config.llm.model, contextWindow: config.llm.contextWindow, maxOutputTokens: config.llm.maxOutputTokens, sessionId });
  log("token_cost_loaded", { calls: tokenCost.size, window: tokenCost.window24h() });

  // one brain per generation: its system prompt carries that generation's four-column brief, unchanged for the whole life
  let brain: L2Brain;
  let brainGeneration = -1;
  const startBrain = async (generation: number): Promise<L2Brain> => {
    const prompt = systemPromptFor(ledger.summary());
    const session = await createPiBrainSession({
      llm: config.llm,
      sessionId,
      dataDir: config.dataDir,
      thinkingLevel: config.thinkingLevel,
      keepRecentTokens: config.compactKeepRecentTokens,
      tools,
      systemPrompt: prompt,
    });
    const created = new L2Brain({
      session,
      engine,
      events,
      policy,
      log,
      feed: engine.feed,
      options: { compactSoftRatio: config.compactSoftRatio, compactSoftTokens: config.compactSoftTokens, compactKeepRecentTurns: config.compactKeepRecentTurns, heartbeatMs: config.heartbeatMs },
      model: config.llm.model,
      onUsage: (model, usage) => tokenCost.record(model, usage),
      situation: () => engine.situationText(),
      danmaku: () => inbox.take(),
    });
    brainGeneration = generation;
    log("system_prompt_fingerprint", { generation, chars: session.systemPrompt.length, sha256: new Bun.CryptoHasher("sha256").update(session.systemPrompt).digest("hex") });
    return created;
  };

  // what this life has learned of the map (entered, searched out, locked, clues, what home holds): thrown away with the life
  const mapLedger = new MapLedger({ file: join(config.dataDir, "map-ledger.json"), generation: () => ledger.generation });

  // Unattended self-check of one life (bridge 0.7.3 / changelog 0.8.4): glass nobody pulled, a treatment that keeps coming
  // back empty, or plans that keep dying on their first step rings the maintainer doorbell with numbers. It never stops the
  // stream, never pauses the 4 Hz evolution and never touches the game.
  const anomalyWatch = new RuntimeAnomalyWatch({ log });
  /** A standing zombie this close can hit the character (about a bite reach). */
  const BITE_REACH = 2.4;
  /** The body as the watch reads it, or null when there is no picture (a menu, a restart). */
  const bodySample = () => {
    const state = engine.latestState();
    if (!state) return null;
    const work = medicalWork(state);
    const close = zombiesWithin(state, BITE_REACH).filter((zombie) => zombie.knockedDown !== true && !isShutOut(state, zombie) && zombie.targetsPlayer !== false);
    return {
      alive: state.playerDead !== true,
      health: state.bodyHealth,
      unbandagedBleeding: state.injuries.filter((injury) => injury.bleeding === true && injury.bandaged !== true).length,
      wounds: work.wounds,
      glass: work.glass.length,
      deepWounds: state.injuries.filter((injury) => (injury.deepWounded === true || (injury.deepWoundTime ?? 0) > 0) && injury.stitched !== true).length,
      huntersNear: close.length,
      weightRatio: weightRatio(state),
      hunger: state.hunger,
      thirst: state.thirst,
    };
  };
  const fireAnomaly = (alert: AnomalyAlert) => {
    log("runtime_anomaly_alert", { generation: Math.max(1, ledger.generation), kind: alert.kind, summary: alert.summary, reasons: alert.reasons, numbers: alert.numbers });
    engine.feed.push("assistant", `现场异常自检：${alert.summary}`, { tag: "system" });
    maintainerPing.trigger({ senderId: "pz-anomaly", senderName: "PZ 现场异常监控", text: alert.pingText, bypassCooldown: true });
  };
  /** Every finished plan step: the stall rule, and the verdict on a `bandage` step. */
  const observePlanNode = (end: PlanNodeEnd) => {
    const stalled = anomalyWatch.planEnded({ step: end.step, event: end.event, ok: end.ok, plan: end.plan });
    if (stalled) fireAnomaly(stalled);
    if (end.action !== "bandage") return;
    const sample = bodySample();
    const failed = anomalyWatch.medicalAction({
      // a step that found nothing to do, or finished without changing the body, is the loop this rule is for
      effective: end.ok && !/没有要包的伤|没有好转/.test(end.note),
      note: end.note,
      ...(sample ? { body: { bleeding: sample.unbandagedBleeding, glass: sample.glass, health: sample.health } } : {}),
    });
    if (failed) fireAnomaly(failed);
  };

  const engine = new L1Engine({
    bridge,
    policy,
    events,
    log,
    explored,
    ledger: mapLedger,
    reflex: reflexRuntime,
    macro,
    landmarks,
    options: { tickMs: config.tickMs },
    onDeath: (facts) => void handleDeath(facts),
    onPlanNode: (end) => observePlanNode(end),
  });
  const outbox = new ChatOutbox(bridge, () => engine.actionBlock());

  // live-room danmaku: the inbox is the trust boundary (host orders vs host chatter vs audience), the client only delivers lines to it
  const inbox = new DanmakuInbox({
    hostUid: config.bilibili.hostUid,
    events,
    stateSeq: () => engine.stateSeq,
    canWake: () => danmakuWakeAllowed(engine.status(), engine.latestState(), { brainBusy: brain.isBusy, queued: events.size }),
    log,
  });
  const danmaku = new BilibiliDanmaku({ config: config.bilibili, onMessage: (message) => inbox.ingest(message), log });
  // "come and take a look" doorbell: a content-free, throttled signal L2 can press through submit_plan
  const maintainerPing = new MaintainerPing({ config: config.ping, roomId: () => config.bilibili.roomId, log });

  // L2 is told about policy changes as an event at the end of its next batch; its own edits need no echo
  policy.onChange((change) => {
    log("policy_changed", { version: change.next.version, changedKeys: change.changedKeys, source: change.source });
    if (change.source !== "l2") events.push({ kind: "POLICY_UPDATE", text: describePolicyChange(change), stateSeq: engine.stateSeq, at: Date.now() });
  });

  const tools = createGameTools({
    engine,
    bridge,
    policy,
    outbox,
    alerts,
    feed: engine.feed,
    viewSeq: () => brain.viewSeq,
    chatAllowed: () => brain.chatAllowedForRun,
    onDanmakuReply: (raw) => inbox.recordReply(raw),
    onPingMaintainer: () => void maintainerPing.trigger(),
  });

  brain = await startBrain(ledger.generation);

  /** What the control server reads from the brain; the instance behind it is replaced on every new generation. */
  const brainSurface = {
    status: () => brain.status(),
    kick: () => brain.kick(),
    requestCompactWhenSafe: (reason: string) => brain.requestCompactWhenSafe(reason),
  };

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("shutdown_begin");
    server.stop(true);
    clearInterval(obsTimer);
    clearInterval(anomalyTimer);
    clearInterval(cycleTimer);
    clearInterval(danmakuTimer);
    danmaku.stop();
    livehimeIpc.stop();
    obs.stop();
    await engine.stop();
    await brain.stop();
    policy.close();
    log("shutdown_done");
    process.exit(0);
  };

  // OBS follows the game state; unconfigured or unreachable OBS only ever costs a log line, never a tick
  const obs = new ObsController({ config: config.obs, log });
  const pushScene = () => {
    const status = engine.status();
    // the countdown after a death keeps the game in `IngameState` (`playerDead`): the stream stays on the standby screen all the way to the new character
    const dead = Boolean(status.dead || cycle.status().dead || status.playerDead);
    obs.update({ bridgeReachable: status.bridgeReachable, inGame: status.inGame, gameState: status.gameState, loggedOut: status.loggedOut, paused: status.paused, dead });
  };
  obs.update({ bridgeReachable: false, inGame: false, gameState: "unknown", loggedOut: false, paused: false });
  engine.onChange(pushScene);
  const obsTimer = setInterval(pushScene, 2_000); // backstop: a manual scene change in OBS is corrected within seconds
  // the anomaly watch reads the body on its own tick: a health decline needs a minute of samples, 5 s apart is plenty
  const anomalyTimer = setInterval(() => {
    const sample = bodySample();
    if (!sample) return;
    const alert = anomalyWatch.sample(sample);
    if (alert) fireAnomaly(alert);
  }, 5_000);
  obs.start();

  // Livehime hands its local RTMP relay over this channel, and tells us when to stop; the module is idle unless PZ_LIVEHIME_IPC=true
  const livehimeIpc = new LivehimeIpc({ enabled: config.livehime.enabled, pipe: config.livehime.pipe, log });
  const livehime = createStreamLink({ ipc: livehimeIpc, output: obs, log });
  livehimeIpc.start();

  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Polls /health until `done` holds; false on timeout. */
  const waitFor = async (timeoutMs: number, done: (health: Awaited<ReturnType<BridgeClient["health"]>>) => boolean): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const health = await bridge.health().catch(() => null);
      if (health && done(health)) return true;
      await pause(1_000);
    }
    return false;
  };

  const respawn: RespawnPort = {
    standby: async (label) => {
      engine.feed.push("assistant", label, { tag: "system" });
      await obs.manualSwitch("standby").catch((error: Error) => log("obs_standby_failed", { error: error.message }));
    },
    safeLogout: async (reason) => engine.safeLogout(reason),
    newSingleplayer: (request) => bridge.newSingleplayer({ saveName: request.saveName, preset: "Apocalypse" }),
    // the world is generated on the game's main thread: the loading screen appears when that is done
    waitForLoading: (timeoutMs) => waitFor(timeoutMs, (health) => health.gameState === "GameLoadingState" || (health.inGame && health.playerDead !== true)),
    clickToStart: () => bridge.clickToStart(),
    waitForInGame: (timeoutMs) => waitFor(timeoutMs, (health) => health.inGame && health.gameState === "IngameState" && health.playerDead !== true),
    onGenerationStart: async (state) => {
      // a new life starts from a clean conversation: the new brief is the only thing carried over
      await brain.stop();
      brain = await startBrain(state.generation);
      brain.start();
      engine.feed.push("assistant", `第 ${state.generation} 代开局：${state.currentExperiment?.text ?? "没有课题"}`, { tag: "system" });
      // the dead life's last decision (its autopsy line) belongs to that life, not to this one
      engine.beginSession();
      // the new life starts on whatever version is live now (an evolution that finished meanwhile is already in), with a clean `mem`
      reflexRuntime.newLife();
      // a new life starts the anomaly counts from zero (the cooldowns stay: a fresh body is no reason to ring again)
      anomalyWatch.reset();
      log("generation_brain_started", { generation: state.generation });
    },
  };

  const cycle = new GenerationCycle({ ledger, respawn, log, preset: "Apocalypse", respawnDelayMs: config.respawnDelayMs });

  async function handleDeath(facts: DeathFacts): Promise<void> {
    if (facts.multiplayer) {
      log("death_multiplayer", { cause: facts.cause, kills: facts.zombieKills });
      return;
    }
    const generation = Math.max(1, ledger.generation);
    const death: DeathSnapshot = {
      generation,
      saveName: saveNameOf(generation),
      aliveMs: facts.aliveMs,
      gameDays: facts.gameDays,
      zombieKills: facts.zombieKills,
      clearedHouses: facts.clearedHouses,
      storedItems: facts.storedItems,
      cause: facts.cause,
      telemetry: facts.telemetry,
      actions: facts.actions,
    };
    const answer = await brain.autopsy(deathFactsText(death)).catch(() => "");
    const read = answer ? readAutopsy(answer) : { report: null, issues: [] as string[] };
    const report = read.report;
    // what was wrong with the answer is on record either way: a repaired one is still stored, a rejected one says why
    if (answer && !report) log("autopsy_rejected", { chars: answer.length, issues: read.issues, head: answer.slice(0, 200), tail: answer.slice(-200) });
    else if (report && read.issues.length > 0) log("autopsy_repaired", { chars: answer.length, issues: read.issues });
    const status = await cycle.onDeath(death, report);
    log("generation_after_death", { generation: status.generation, dead: status.dead, endsAt: status.countdownEndsAt, remainingSec: status.countdownRemainingSec });
    // the script layer: the death is counted against the live version (two early deaths in a row roll it back, the engine switches at once), then the
    // script is rewritten in the background once a few generations share a cause — the 30-second respawn does not wait for any of it
    const counted = reflexRuntime.recordDeath({ aliveMs: death.aliveMs });
    log("reflex_death_counted", { version: counted.version, early: counted.early, earlyDeaths: counted.earlyDeaths, rolledBack: counted.rolledBack });
    ledger.recordRun({
      generation,
      endedAt: new Date().toISOString(),
      aliveMs: death.aliveMs,
      gameDays: death.gameDays,
      zombieKills: death.zombieKills,
      clearedHouses: death.clearedHouses,
      storedItems: death.storedItems,
      reflexVersion: counted.version,
      earlyDeath: counted.early,
    });
    void reflexEvolver
      .evolveAfterDeath({ generation, aliveMs: death.aliveMs, cause: death.cause, deathText: deathFactsText(death), rolledBack: Boolean(counted.rolledBack) })
      .then((outcome) => log("reflex_evolve_done", { outcome: outcome.outcome, version: outcome.version, attempts: outcome.attempts, reason: outcome.reason }))
      .catch((error: Error) => log("reflex_evolve_crashed", { error: error.message }));
    // the monitor only rings the doorbell: the 4 Hz evolution started above runs on, whatever it finds
    const monitorAlert = evaluateEvolutionHealth({ runs: ledger.runs(), versions: reflexStore.versions(), evolutions: reflexStore.evolutions(), monitor: ledger.monitorState() });
    if (monitorAlert) {
      log("evolution_monitor_alert", { generation, kind: monitorAlert.kind, reasons: monitorAlert.reasons, summary: monitorAlert.summary, metrics: monitorAlert.metrics });
      ledger.recordMonitorAlert({ generation, at: new Date().toISOString(), kind: monitorAlert.kind, summary: monitorAlert.summary });
      maintainerPing.trigger({ senderId: "pz-monitor", senderName: "PZ 进化监控", text: monitorAlert.pingText, bypassCooldown: true });
    }
  }

  const server = startControlServer({
    host: config.controlHost,
    port: config.controlPort,
    token: config.controlToken,
    engine,
    brain: brainSurface,
    policy,
    events,
    alerts,
    bridge,
    feed: engine.feed,
    explored,
    shift: engine.shift,
    obs,
    livehime,
    danmaku: { status: () => danmaku.status(), reply: () => inbox.currentReply() },
    maintainerPing: () => maintainerPing.status(),
    evolutionMonitor: () => evolutionMonitorStatus(ledger.runs(), ledger.monitorState()),
    anomalyWatch: () => anomalyWatch.status(),
    reflex: reflexSurface,
    changelog: loadChangelog(undefined, Date.now(), log),
    log,
    cost24h: () => tokenCost.window24h(),
    generation: () => cycle.status() as GenerationStatus,
    shutdown: () => void shutdown(),
  });
  const cycleTimer = setInterval(() => void cycle.tick(), 1_000);
  // a safe, idle moment with danmaku waiting may wake L2 on its own (throttled inside the inbox); a room-less config opens nothing
  const danmakuTimer = setInterval(() => inbox.tick(), 2_000);
  danmaku.start();
  engine.start();
  brain.start();
  log("daemon_started", { control: `${config.controlHost}:${config.controlPort}`, bridge: config.bridgeUrl, model: config.llm.model, tickMs: config.tickMs, generation: brainGeneration });
  return { engine, brain, policy, events, alerts, server, obs, cycle, tokenCost, ledger, shutdown, sessionId, reflex: reflexSurface, reflexRuntime, reflexEvolver };
}
