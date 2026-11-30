import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RESPAWN_DELAY_MS,
  EvolutionError,
  EvolutionLedger,
  GenerationCycle,
  isUnconditionalBan,
  MAX_CHAMPIONS,
  parseAutopsy,
  readAutopsy,
  EXPERIMENT_UNANSWERED,
  saveNameOf,
  validatePitfall,
  type AutopsyReport,
  type ChampionRecord,
  type DeathSnapshot,
  type RespawnPort,
} from "../src/generations";

const champion = (generation: number, survivedMs: number, storedItems = 0): ChampionRecord => ({
  generation,
  saveName: `pz-agent-gen-${generation}`,
  survivedMs,
  gameDays: 2,
  zombieKills: 3,
  clearedHouses: 1,
  storedItems,
  playbook: "",
  endedAt: "2026-11-28T00:00:00.000Z",
});

const death = (generation: number): DeathSnapshot => ({
  generation,
  saveName: saveNameOf(generation),
  aliveMs: 4_200_000,
  gameDays: 3,
  zombieKills: 7,
  clearedHouses: 2,
  storedItems: 19,
  cause: "倒下时 3 只僵尸在 4 格内，生命 6%",
  telemetry: [{ at: 1_000, x: 10, y: 12, z: 0, health: 6, bodyHealth: 14, zombies: 3, task: "fight" }],
  actions: ["迎战贴身的僵尸已完成"],
});

const autopsy: AutopsyReport = {
  cause: "被三只僵尸围在厨房",
  detail: "门没关，退路被自己关上的后门挡住",
  condition: "厨房里出现第三只僵尸时",
  instead: "先退到走廊再回身挥击",
  bottleneck: null,
  experimentResult: "两只落单僵尸可以正面打，第三只一定先撤",
  playbook: "白天搜两栋就回，晚上锁后门",
};

function fakePort() {
  const steps: string[] = [];
  const port: RespawnPort & { steps: string[] } = {
    steps,
    standby: (label) => {
      steps.push(`standby:${label}`);
    },
    safeLogout: async (reason) => {
      steps.push(`safeLogout:${reason}`);
      return { ok: true, finalState: "MainScreenState" };
    },
    newSingleplayer: async (request) => {
      steps.push(`newSingleplayer:${request.saveName}`);
      return { ok: true };
    },
    waitForLoading: async () => {
      steps.push("waitForLoading");
      return true;
    },
    clickToStart: async () => {
      steps.push("clickToStart");
      return { ok: true };
    },
    waitForInGame: async () => {
      steps.push("waitForInGame");
      return true;
    },
    onGenerationStart: async (state) => {
      steps.push(`onGenerationStart:${state.generation}`);
    },
  };
  return port;
}

describe("the four-column evolution ledger", () => {
  test("champions keep the top two by how long they lived, then by what they stored", () => {
    const ledger = new EvolutionLedger(null);
    ledger.addChampion(champion(1, 1_000, 50));
    ledger.addChampion(champion(2, 9_000, 10));
    ledger.addChampion(champion(3, 9_000, 99));
    expect(ledger.state.champions.map((entry) => entry.generation)).toEqual([3, 2]);
    expect(ledger.state.champions).toHaveLength(MAX_CHAMPIONS);
    // the same generation replaces its own entry instead of appearing twice; with less loot left it drops behind gen 2
    ledger.addChampion(champion(3, 9_000, 1));
    expect(ledger.state.champions.map((entry) => entry.generation)).toEqual([2, 3]);
    expect(new Set(ledger.state.champions.map((entry) => entry.generation)).size).toBe(2);
  });

  test("pitfalls keep the three most recent generations, one record each", () => {
    const ledger = new EvolutionLedger(null);
    for (let generation = 1; generation <= 5; generation++) ledger.addPitfall(generation, { cause: `第 ${generation} 代的死因` });
    expect(ledger.state.pitfalls.map((entry) => entry.generation)).toEqual([5, 4, 3]);
    ledger.addPitfall(5, { cause: "改写过的死因" });
    expect(ledger.state.pitfalls.find((entry) => entry.generation === 5)!.cause).toBe("改写过的死因");
  });

  test("the validator refuses unconditional bans and keeps conditions with their alternative", () => {
    for (const ban of ["绝不出门", "不再搜刮任何房子", "绝不战斗", "绝不翻窗", "never leave the house", "never fight again"]) {
      expect(isUnconditionalBan(ban)).toBe(true);
      const check = validatePitfall({ cause: "被咬了", condition: "任何时候", instead: ban });
      expect(check.ok).toBe(false);
      expect(() => new EvolutionLedger(null).addPitfall(1, { cause: "被咬了", condition: "任何时候", instead: ban })).toThrow(EvolutionError);
    }
    const ok = validatePitfall({ cause: "被三只围住", condition: "厨房里出现第三只僵尸时", instead: "先退到走廊再回身挥击", detail: "" });
    expect(ok.ok).toBe(true);
    // an alternative without a condition is not conditional either
    expect(validatePitfall({ cause: "被围", instead: "先退到走廊" }).ok).toBe(false);
    // a fact without any alternative is allowed: the ledger must be able to record a death it cannot explain
    expect(validatePitfall({ cause: "死因不明" }).ok).toBe(true);
  });

  test("bottlenecks need more than one generation to become a bottleneck", () => {
    const ledger = new EvolutionLedger(null);
    ledger.addBottleneck("后门总被自己锁上", 3);
    // remembered as a candidate, but not yet a bottleneck: one generation can be an accident
    expect(ledger.state.bottlenecks).toHaveLength(1);
    expect(ledger.summary().bottlenecks).toHaveLength(0);
    ledger.addBottleneck("后门总被自己锁上", 4);
    expect(ledger.summary().bottlenecks).toEqual(["后门总被自己锁上（第 3/4 代）"]);
    // a wall nobody hit in the last two generations drops off
    ledger.addBottleneck("另一件事", 7);
    ledger.addBottleneck("另一件事", 8);
    expect(ledger.summary().bottlenecks).toEqual(["另一件事（第 7/8 代）"]);
    expect(ledger.state.bottlenecks.map((entry) => entry.text)).toEqual(["另一件事"]);
  });

  test("each generation gets one untried experiment and has to answer it before the next is proposed", () => {
    const ledger = new EvolutionLedger(null);
    const first = ledger.assignExperiment(1);
    expect(first.result).toBeNull();
    expect(ledger.state.tried).toContain(first.id);
    expect(() => ledger.reconcileExperiment("")).toThrow(EvolutionError);
    ledger.reconcileExperiment("两只可以打，第三只先撤");
    const next = ledger.proposeNext(2);
    expect(next.id).not.toBe(first.id);
    const carried = ledger.advanceGeneration(2);
    expect(carried.id).toBe(next.id);
    expect(carried.generation).toBe(2);
    // every generation after that also gets a question of its own
    for (let generation = 3; generation < 30; generation++) {
      ledger.reconcileExperiment("done");
      ledger.proposeNext(generation);
      ledger.advanceGeneration(generation);
    }
    expect(ledger.state.currentExperiment!.generation).toBe(29);
  });

  test("the ledger file survives a restart and a damaged file starts empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-gen-"));
    const file = join(dir, "generations.json");
    try {
      const ledger = new EvolutionLedger(file);
      ledger.assignExperiment(1);
      ledger.reconcileExperiment("结论一");
      ledger.addPitfall(1, { cause: "被围", condition: "第三只出现时", instead: "先撤" });
      const reopened = new EvolutionLedger(file);
      expect(reopened.state.currentExperiment!.result).toBe("结论一");
      expect(reopened.state.pitfalls[0]!.cause).toBe("被围");
      expect(readFileSync(file, "utf8")).toContain("\"version\": 1");

      const broken = join(dir, "broken.json");
      writeFileSync(broken, "{ not json", "utf8");
      expect(new EvolutionLedger(broken).state.generation).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the autopsy reader takes one JSON object; with no cause there is nothing to record", () => {
    const good = JSON.stringify(autopsy);
    expect(parseAutopsy(good)).toEqual(autopsy);
    expect(readAutopsy(good).issues).toEqual([]);
    expect(parseAutopsy(`好的：\n\`\`\`json\n${good}\n\`\`\``)).toEqual(autopsy);
    expect(parseAutopsy("没有 JSON")).toBeNull();
    expect(readAutopsy("没有 JSON").issues).toContain("no json");
    expect(parseAutopsy(JSON.stringify({ ...autopsy, cause: "" }))).toBeNull();
  });

  test("a bad lesson or an unanswered experiment no longer throws the whole autopsy away (soak r3 lost a life to autopsy_rejected)", () => {
    // a blanket ban in `instead`: the cause, detail and experiment are kept, the unusable rule is dropped
    const banned = readAutopsy(JSON.stringify({ ...autopsy, instead: "绝不出门" }));
    expect(banned.report).not.toBeNull();
    expect(banned.report!.cause).toBe(autopsy.cause);
    expect(banned.report!.experimentResult).toBe(autopsy.experimentResult);
    expect(banned.report!.instead).toBeNull();
    expect(banned.report!.condition).toBeNull();
    expect(banned.issues.join(" ")).toContain("unconditional ban");
    // an `instead` that names no condition is dropped the same way
    expect(parseAutopsy(JSON.stringify({ ...autopsy, condition: null }))!.instead).toBeNull();
    // no experiment answer: closed as unanswered, not rejected
    const unanswered = readAutopsy(JSON.stringify({ ...autopsy, experimentResult: "" }));
    expect(unanswered.report!.experimentResult).toBe(EXPERIMENT_UNANSWERED);
    expect(unanswered.issues).toContain("experimentResult is empty");
  });

  test("an answer cut off mid-object, or wrapped in prose with stray braces, still yields the fields that arrived whole", () => {
    const whole = JSON.stringify(autopsy);
    const cut = whole.slice(0, whole.indexOf("\"bottleneck\"") - 1); // ends after `instead`, never closed
    const read = readAutopsy(`尸检结果 {${cut.slice(1)}`);
    expect(read.report).not.toBeNull();
    expect(read.report!.cause).toBe(autopsy.cause);
    expect(read.report!.instead).toBe(autopsy.instead);
    expect(read.report!.experimentResult).toBe(EXPERIMENT_UNANSWERED);
    expect(read.issues).toContain("json is cut off");
    const halfString = `{"cause":"被围死","detail":"门口三只","experimentResult":"没写完`;
    expect(parseAutopsy(halfString)!.cause).toBe("被围死");
    expect(parseAutopsy(`{"cause": "流血致死", "oops": {`)!.cause).toBe("流血致死");
    expect(parseAutopsy(`{"detail": "只有细节"}`)).toBeNull();
  });
});

describe("death → 30 second countdown → a brand-new world", () => {
  test("the countdown is 30 s; the logout starts with it and only then comes new world → loading → click → in game", async () => {
    let clock = 1_000_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, log: () => undefined });

    const status = await cycle.onDeath(death(1), autopsy);
    expect(status.dead).toBe(true);
    expect(status.countdownEndsAt).toBe(clock + DEFAULT_RESPAWN_DELAY_MS);
    expect(status.countdownRemainingSec).toBe(30);
    expect(port.steps.filter((step) => step.startsWith("standby"))).toHaveLength(1);
    // the stream is on standby and the game is already on its way to the main menu; nothing of the new world has run yet
    expect(port.steps.filter((step) => step.startsWith("safeLogout"))).toEqual(["safeLogout:generation 1 is dead"]);
    expect(port.steps.some((step) => step.startsWith("newSingleplayer"))).toBe(false);
    expect(status.evolution.champions).toHaveLength(1);
    expect(status.evolution.pitfalls[0]).toContain("第 1 代");

    clock += DEFAULT_RESPAWN_DELAY_MS - 1;
    await cycle.tick();
    expect(port.steps.some((step) => step.startsWith("newSingleplayer"))).toBe(false);
    expect(cycle.status().countdownRemainingSec).toBe(1);

    clock += 1;
    await cycle.tick();
    // one logout only (the early one); the new world starts the moment the countdown is over
    expect(port.steps.filter((step) => !step.startsWith("standby"))).toEqual([
      "safeLogout:generation 1 is dead",
      "newSingleplayer:pz-agent-gen-2",
      "waitForLoading",
      "clickToStart",
      "waitForInGame",
      "onGenerationStart:2",
    ]);
    const after = cycle.status();
    expect(after.generation).toBe(2);
    expect(after.dead).toBe(false);
    expect(after.countdownEndsAt).toBeNull();
    expect(ledger.state.currentExperiment!.generation).toBe(2);
    expect(ledger.state.nextExperiment).toBeNull();
    // the second generation's question is one the first did not answer
    expect(ledger.state.currentExperiment!.result).toBeNull();
  });

  test("the default countdown is 30 s (PZ_RESPAWN_DELAY_MS overrides it); a test run may shorten it", async () => {
    let clock = 7_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, respawnDelayMs: 20_000 });
    const status = await cycle.onDeath(death(1), autopsy);
    expect(status.countdownRemainingSec).toBe(20);
    expect(status.countdownEndsAt).toBe(clock + 20_000);
    // the module default is untouched by the override
    expect(DEFAULT_RESPAWN_DELAY_MS).toBe(30_000);
  });

  test("the logout that started with the countdown is waited for, not repeated; a slow one holds the new world back", async () => {
    let clock = 3_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    let finishLogout!: () => void;
    port.safeLogout = (reason) => {
      port.steps.push(`safeLogout:${reason}`);
      return new Promise((resolve) => {
        finishLogout = () => resolve({ ok: true, finalState: "MainScreenState" });
      });
    };
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, respawnDelayMs: 10_000 });
    await cycle.onDeath(death(1), autopsy); // returns at once: the logout runs on
    clock += 10_000;
    const ticking = cycle.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(port.steps.some((step) => step.startsWith("newSingleplayer"))).toBe(false); // still at the death screen / logging out
    finishLogout();
    await ticking;
    expect(port.steps.filter((step) => step.startsWith("safeLogout"))).toHaveLength(1);
    expect(port.steps).toContain("newSingleplayer:pz-agent-gen-2");
    expect(cycle.status().generation).toBe(2);
  });

  test("an early logout that did not reach the main menu is tried once more when the countdown is over", async () => {
    let clock = 4_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    let calls = 0;
    port.safeLogout = async (reason) => {
      port.steps.push(`safeLogout:${reason}`);
      calls += 1;
      if (calls === 1) throw new Error("bridge hiccup");
      return { ok: true, finalState: "MainScreenState" };
    };
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, respawnDelayMs: 10_000 });
    await cycle.onDeath(death(1), autopsy);
    clock += 10_000;
    await cycle.tick();
    expect(calls).toBe(2);
    expect(cycle.status().generation).toBe(2);
  });

  test("the loading-screen click is retried while the world is still generating", async () => {
    let clock = 9_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    let refusals = 2;
    port.clickToStart = async () => {
      port.steps.push("clickToStart");
      if (refusals-- > 0) throw new Error("/debug/click_to_start: the game is still loading; the click is only accepted once loading is done");
      return { ok: true };
    };
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, respawnDelayMs: 20_000, clickRetryDelayMs: 0 });
    await cycle.onDeath(death(1), autopsy);
    clock += 20_000;
    await cycle.tick();
    expect(port.steps.filter((step) => step === "clickToStart")).toHaveLength(3);
    expect(port.steps).toContain("onGenerationStart:2");
    expect(cycle.status().generation).toBe(2);
    expect(cycle.status().dead).toBe(false);
  });

  test("a click the game never accepts gives up after its attempts instead of spinning", async () => {
    let clock = 11_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    port.clickToStart = async () => {
      port.steps.push("clickToStart");
      throw new Error("/debug/click_to_start: the game is still loading; the click is only accepted once loading is done");
    };
    port.waitForInGame = async () => {
      port.steps.push("waitForInGame");
      return false;
    };
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock, respawnDelayMs: 20_000, clickAttempts: 3, clickRetryDelayMs: 0 });
    await cycle.onDeath(death(1), autopsy);
    clock += 20_000;
    await cycle.tick();
    expect(port.steps.filter((step) => step === "clickToStart")).toHaveLength(3);
    expect(cycle.status().dead).toBe(true);
    expect(cycle.status().countdownRemainingSec).toBe(60);
  });

  test("a second death event while the countdown runs does not restart it", async () => {
    let clock = 5_000;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock });
    const first = await cycle.onDeath(death(1), autopsy);
    clock += 60_000;
    const second = await cycle.onDeath(death(1), autopsy);
    expect(second.countdownEndsAt).toBe(first.countdownEndsAt);
    expect(ledger.state.champions).toHaveLength(1);
  });

  test("a death with no usable autopsy still records the fact, without inventing a rule", async () => {
    let clock = 0;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const cycle = new GenerationCycle({ ledger, respawn: fakePort(), now: () => clock });
    await cycle.onDeath(death(1), null);
    const pitfall = ledger.state.pitfalls[0]!;
    expect(pitfall.cause).toBe("倒下时 3 只僵尸在 4 格内，生命 6%");
    expect(pitfall.instead).toBeNull();
    expect(cycle.status().evolution.pitfalls[0]).not.toContain("改成");
  });

  test("a respawn whose new character never arrives backs off instead of spinning", async () => {
    let clock = 0;
    const ledger = new EvolutionLedger(null);
    ledger.advanceGeneration(1);
    const port = fakePort();
    port.waitForInGame = async () => false;
    const cycle = new GenerationCycle({ ledger, respawn: port, now: () => clock });
    await cycle.onDeath(death(1), autopsy);
    clock += DEFAULT_RESPAWN_DELAY_MS;
    await cycle.tick();
    expect(cycle.status().generation).toBe(1);
    expect(cycle.status().dead).toBe(true);
    expect(cycle.status().countdownRemainingSec).toBe(60);
  });
});
