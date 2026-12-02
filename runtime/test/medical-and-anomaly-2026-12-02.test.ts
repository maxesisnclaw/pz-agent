/**
 * Bridge 0.7.3 / runtime 0.8.4 (2026-12-02): the full medical treatment — glass pulled out, a dirty or dead dressing
 * swapped, a healed part's bandage taken off — the perceived state behind it (`haveGlass`, `fractured`, `splint`,
 * `bandageDirty`), the `health_drop` navigation reason that is not a fresh bleed, and the unattended anomaly watch.
 */
import { describe, expect, test } from "bun:test";
import { ANOMALY_COOLDOWN_MS, RuntimeAnomalyWatch, type BodySample } from "../src/anomaly-watch";
import type { InjuryEntry } from "../src/bridge-types";
import { DagExecutor, describeMedical, type PlanNodeEnd, type PlanWake } from "../src/dag-executor";
import { compilePlan } from "../src/plan-dag";
import { readSituation } from "../src/situation";
import { injuryLines } from "../src/view";
import { medicalWork } from "../src/world";
import { FakeBridge, item } from "./fake-bridge";
import { until } from "./harness";
import { scriptedReflex } from "./reflex-helpers";

const planOf = (raw: unknown) => {
  const result = compilePlan(raw);
  if (!result.ok) throw new Error(`${result.error}: ${result.issues.join(" / ")}`);
  return result.plan;
};

const bandageItem = (id = 70) => item(id, "Bandage", "绷带", "FirstAid", 0.1, { medical: { canBandage: true, bandagePower: 2 } });

function rig(reflex?: ReturnType<typeof scriptedReflex>) {
  const bridge = new FakeBridge({ multiplayer: false });
  const wakes: PlanWake[] = [];
  const nodes: PlanNodeEnd[] = [];
  const exec = new DagExecutor({
    bridge,
    pollMs: 5,
    onAskL2: (wake) => wakes.push(wake),
    onPlanNode: (end) => nodes.push(end),
    log: () => undefined,
    ...(reflex ? { reflex } : {}),
  });
  return { bridge, exec, wakes, nodes };
}

const twoSteps = (action: unknown) => planOf({ nodes: [{ id: "n1", action }, { id: "n2", action: { type: "wait", seconds: 0.2 } }] });

describe("bridge 0.7.3: the body reports a shard, a fracture, a splint and a dirty dressing", () => {
  test("a shard still in a part is shown with what to do about it (L2 read)", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [{ part: "Foot_L", haveGlass: true, bandaged: false }];
    const text = (await readSituation(bridge, { radius: 6 })).text;
    expect(text).toContain("Foot_L（嵌有碎玻璃，需用 bandage 拆布拔玻璃重包，未包扎）");
  });

  test("a fracture says whether it is splinted, and a dressed part that keeps losing health is named", async () => {
    const bridge = new FakeBridge();
    bridge.player.injuries = [
      { part: "LowerLeg_R", fractured: true, splint: false },
      { part: "Foot_L", bandaged: true, bandageLife: 8, health: 72 },
      { part: "UpperArm_L", bandaged: true, bandageDirty: true, bandageLife: 0, scratched: true, health: 91 },
    ];
    const text = (await readSituation(bridge, { radius: 6 })).text;
    const wounds = text.split("\n").find((line) => line.startsWith("伤势：")) ?? "";
    expect(wounds).toContain("LowerLeg_R（骨折（未打夹板））");
    expect(wounds).toContain("Foot_L（包着绷带，这一处只有 72%，在持续掉血）");
    expect(wounds).toContain("UpperArm_L(已包扎，绷带脏了，建议换干净布/绷带)");
  });

  test("the viewer line names them in plain Chinese, no internal part names", () => {
    const lines = injuryLines([
      { part: "Foot_L", haveGlass: true },
      { part: "Neck", fractured: true, splint: true },
      { part: "Hand_R", bandaged: true, bandageDirty: true, scratched: true },
    ]);
    expect(lines[0]).toBe("左脚嵌着碎玻璃（未包扎）");
    expect(lines[1]).toContain("骨折（已打夹板）");
    expect(lines[2]).toContain("绷带该换了");
    expect(lines.join("|")).not.toMatch(/[A-Za-z_]/);
  });
});

describe("bridge 0.7.3: the bandage step counts a shard, a dressing and a healed part as done", () => {
  test("a shard is pulled, the part is dressed again, and the step is a success (old: 「伤口没有好转」)", async () => {
    const { bridge, exec, nodes } = rig();
    bridge.player.injuries = [{ part: "Foot_L", haveGlass: true, scratched: true, bandaged: false }];
    bridge.inventoryItems = [bandageItem()];
    exec.load(twoSteps({ type: "bandage" }));
    await until(() => nodes.length > 0, 4_000, "the bandage step");
    expect(nodes[0]!.ok).toBe(true);
    expect(nodes[0]!.note).toContain("拔除了左脚的碎玻璃");
    expect(nodes[0]!.note).toContain("换好了干净绷带");
    expect(nodes[0]!.note).not.toContain("没有好转");
    expect(bridge.player.injuries.find((injury) => injury.part === "Foot_L")?.haveGlass).toBe(false);
    expect((bridge.called("bandage")[0]!.args as { emergency?: boolean }).emergency).toBe(false);
  });

  test("a dirty dressing on a wounded part is swapped for a clean bandage", async () => {
    const { bridge, exec, nodes } = rig();
    bridge.player.injuries = [{ part: "UpperArm_R", bandaged: true, bandageDirty: true, bandageLife: 0, scratched: true, health: 70 }];
    bridge.inventoryItems = [bandageItem()];
    exec.load(twoSteps({ type: "bandage" }));
    await until(() => nodes.length > 0, 4_000, "the bandage step");
    expect(nodes[0]!.ok).toBe(true);
    expect(nodes[0]!.note).toContain("换掉了右上臂的脏绷带");
    expect(bridge.player.injuries[0]!.bandageDirty).toBe(false);
  });

  test("a bandage left over a healed part is taken off, and that counts too", async () => {
    const { bridge, exec, nodes } = rig();
    bridge.player.injuries = [{ part: "Hand_L", bandaged: true, bandageLife: 12, health: 100 }];
    bridge.inventoryItems = [];
    exec.load(twoSteps({ type: "bandage" }));
    await until(() => nodes.length > 0, 4_000, "the bandage step");
    expect(nodes[0]!.ok).toBe(true);
    expect(nodes[0]!.note).toContain("拆掉了左手已经长好的旧绷带");
    expect(bridge.player.injuries[0]!.bandaged).toBe(false);
  });

  test("without a clean bandage a wounded part is never stripped bare (no bleeding out for a neat dressing)", async () => {
    const { bridge, exec, nodes } = rig();
    bridge.player.injuries = [{ part: "Neck", bandaged: true, bandageDirty: true, bandageLife: 0, bleeding: true, health: 60 }];
    bridge.inventoryItems = [];
    bridge.actionMs = 30;
    exec.load(twoSteps({ type: "bandage" }));
    await until(() => nodes.length > 0, 8_000, "the failed bandage step");
    expect(nodes[0]!.ok).toBe(false);
    expect(bridge.player.injuries[0]!.bandaged).toBe(true);
    expect(bridge.player.injuries[0]!.bleeding).toBe(true);
  });

  test("the 4 Hz reflex asks for the emergency dressing (wounds only), the plan step for the full one", async () => {
    const reflex = scriptedReflex("function reflex(snap, mem) { return snap.bleeding > 0 ? { type: 'bandage' } : null; }\nfunction dmn(snap, mem) { return null; }\n");
    const { bridge, exec } = rig(reflex);
    bridge.player.injuries = [{ part: "UpperArm_R", bleeding: true }];
    bridge.inventoryItems = [bandageItem()];
    bridge.cerebellum.navMs = 3_000;
    exec.load(twoSteps({ type: "head", direction: "N", distance: 30 }));
    await until(() => bridge.called("bandage").length > 0, 3_000, "the reflex dressing");
    expect((bridge.called("bandage")[0]!.args as { emergency?: boolean }).emergency).toBe(true);
  });

  test("describeMedical says nothing when nothing changed, so a step that did nothing is still a failure", () => {
    const before = medicalWork({ injuries: [{ part: "Neck", bleeding: true }] as InjuryEntry[] });
    expect(describeMedical(before, before)).toBeNull();
  });
});

describe("bridge 0.7.3: health_drop is not a fresh bleed", () => {
  test("a walk that ends on a falling health bar is told so, and nobody is told the character was bitten", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "health_drop" });
    exec.load(planOf({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 10 }, on: { blocked: "ask_l2:stand_still" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]!.event).toBe("blocked");
    expect(wakes[0]!.note).toContain("血量一直在下降");
    expect(wakes[0]!.note).toContain("碎玻璃");
    expect(wakes[0]!.note).not.toContain("新添了伤");
    expect(wakes[0]!.note).not.toContain("开始流血");
  });

  test("a fresh wound still ends the walk as bleeding", async () => {
    const { bridge, exec, wakes } = rig();
    bridge.cerebellum.navPlan = () => ({ status: "failed", reason: "bleed_new" });
    exec.load(planOf({ nodes: [{ id: "n1", action: { type: "head", direction: "N", distance: 10 }, on: { bleeding: "ask_l2:bandage_now" } }] }));
    await until(() => wakes.length > 0, 4_000, "the wake");
    expect(wakes[0]!.event).toBe("bleeding");
    expect(wakes[0]!.note).toContain("新添了伤");
  });
});

describe("runtime 0.8.4: the unattended anomaly watch", () => {
  const body = (over: Partial<BodySample> = {}): Omit<BodySample, "at"> => ({
    alive: true,
    health: 100,
    unbandagedBleeding: 0,
    wounds: 0,
    glass: 0,
    huntersNear: 0,
    weightRatio: 0.3,
    hunger: 0.2,
    thirst: 0.2,
    ...over,
  });

  /** Eight samples 10 s apart, `from` → `to`: 70-80 s of decline. */
  const decline = (watch: RuntimeAnomalyWatch, start: number, over: Partial<BodySample> = {}, from = 100, to = 80, stepMs = 10_000) => {
    let alert = null;
    for (let i = 0; i <= 8; i++) {
      const health = from - ((from - to) * i) / 8;
      alert = watch.sample({ at: start + i * stepMs, ...body({ health, ...over }) }) ?? alert;
    }
    return alert;
  };

  test("mystery_health_drop: no bleeding, no wound, no zombie in reach, 12+ points over a minute", () => {
    const watch = new RuntimeAnomalyWatch();
    const alert = decline(watch, 1_000_000);
    expect(alert?.kind).toBe("mystery_health_drop");
    expect(alert?.reasons.join("")).toContain("没有未包扎的流血伤");
    expect(alert?.pingText).toContain("无流血神秘掉血");
    expect(watch.status().lastAlertKind).toBe("mystery_health_drop");
  });

  test("the known reasons for a loss are not a mystery: overweight, hunger, thirst, unbandaged bleeding, a zombie in reach", () => {
    for (const over of [{ weightRatio: 1.2 }, { hunger: 0.9 }, { thirst: 0.9 }, { unbandagedBleeding: 1 }, { huntersNear: 1 }, { alive: false }]) {
      const watch = new RuntimeAnomalyWatch();
      expect(decline(watch, 1_000_000, over)).toBeNull();
    }
  });

  test("a new wound restarts the window instead of counting as a mystery", () => {
    const watch = new RuntimeAnomalyWatch();
    expect(watch.sample({ at: 1_000_000, ...body({ health: 100 }) })).toBeNull();
    expect(watch.sample({ at: 1_020_000, ...body({ health: 90 }) })).toBeNull();
    // a scratch appears: its own reason, the decline starts over from here
    expect(watch.sample({ at: 1_040_000, ...body({ health: 88, wounds: 1 }) })).toBeNull();
    expect(watch.sample({ at: 1_060_000, ...body({ health: 86, wounds: 1 }) })).toBeNull();
    expect(watch.status().healthDropSec).toBeLessThan(60);
  });

  test("medical_loop: three ineffective treatments in five minutes while the body is still hurt", () => {
    const watch = new RuntimeAnomalyWatch();
    const hurt = { bleeding: 2, glass: 1, health: 70 };
    expect(watch.medicalAction({ at: 1_000_000, effective: false, note: "身上没有要包的伤", body: hurt })).toBeNull();
    expect(watch.medicalAction({ at: 1_030_000, effective: false, note: "伤口没有好转", body: hurt })).toBeNull();
    const alert = watch.medicalAction({ at: 1_060_000, effective: false, note: "伤口没有好转", body: hurt });
    expect(alert?.kind).toBe("medical_loop");
    expect(alert?.reasons.join("")).toContain("连续 3 次医疗动作没有效果");
  });

  test("medical_loop stays quiet when a treatment did work, or when nothing is left to treat", () => {
    const watch = new RuntimeAnomalyWatch();
    const hurt = { bleeding: 0, glass: 0, health: 90 };
    watch.medicalAction({ at: 1_000_000, effective: false, body: hurt });
    watch.medicalAction({ at: 1_010_000, effective: true, body: hurt });
    watch.medicalAction({ at: 1_020_000, effective: false, body: hurt });
    expect(watch.medicalAction({ at: 1_030_000, effective: false, body: hurt })).toBeNull(); // the success breaks the run
    const quiet = new RuntimeAnomalyWatch();
    for (let i = 0; i < 3; i++) quiet.medicalAction({ at: 2_000_000 + i * 1_000, effective: false, body: { bleeding: 0, glass: 0, health: 95 } });
    expect(quiet.status().medicalFailures).toBe(3);
  });

  test("plan_stall_loop: eight first-step failures in ten minutes with nothing finished", () => {
    const watch = new RuntimeAnomalyWatch();
    let alert = null;
    for (let i = 0; i < 8; i++) {
      alert = watch.planEnded({ at: 3_000_000 + i * 30_000, step: 1, event: i % 2 === 0 ? "blocked" : "bleeding", ok: false }) ?? alert;
    }
    expect(alert?.kind).toBe("plan_stall_loop");
    expect(alert?.reasons.join("")).toContain("8 张计划都在第一步就结束");
  });

  test("one finished step, a stall on a later step, or failures spread over more than ten minutes is no loop", () => {
    const withSuccess = new RuntimeAnomalyWatch();
    withSuccess.planEnded({ at: 3_000_000, step: 1, event: "ok", ok: true });
    let alert = null;
    for (let i = 0; i < 8; i++) alert = withSuccess.planEnded({ at: 3_000_100 + i * 30_000, step: 1, event: "blocked", ok: false }) ?? alert;
    expect(alert).toBeNull();

    const laterStep = new RuntimeAnomalyWatch();
    for (let i = 0; i < 8; i++) expect(laterStep.planEnded({ at: 3_000_000 + i * 30_000, step: 2, event: "blocked", ok: false })).toBeNull();

    const spread = new RuntimeAnomalyWatch();
    for (let i = 0; i < 8; i++) alert = spread.planEnded({ at: 3_000_000 + i * 100_000, step: 1, event: "blocked", ok: false }) ?? alert;
    expect(alert).toBeNull();
  });

  test("each rule cools down for 30 minutes, and a new generation keeps the cooldown (no ringing every life)", () => {
    const watch = new RuntimeAnomalyWatch();
    expect(decline(watch, 1_000_000)?.kind).toBe("mystery_health_drop");
    // the same decline right away: nothing new to say
    expect(decline(watch, 1_200_000)).toBeNull();
    // a new life starts its counts over but must not ring again for the same thing
    watch.reset();
    expect(decline(watch, 1_300_000)).toBeNull();
    expect(watch.status().alerts).toBe(1);
    // past the cooldown it may speak again
    expect(decline(watch, 1_000_000 + ANOMALY_COOLDOWN_MS + 60_000)?.kind).toBe("mystery_health_drop");
    // the other rules are not silenced by it
    const stalled = watch.planEnded({ at: 1_000_000 + ANOMALY_COOLDOWN_MS + 90_000, step: 1, event: "blocked", ok: false });
    expect(stalled).toBeNull(); // only the first stall, not eight
  });

  test("an unstitched deep wound draining health is a known cause, not a mystery", () => {
    const watch = new RuntimeAnomalyWatch();
    expect(decline(watch, 1_000_000, { deepWounds: 2 })).toBeNull();
  });

  test("status carries the numbers the control page shows", () => {
    const watch = new RuntimeAnomalyWatch();
    decline(watch, 1_000_000);
    const status = watch.status();
    expect(status.lastAlertAt).not.toBeNull();
    expect(status.cooldownSec).toBe(30 * 60);
    expect(status.alerts).toBe(1);
  });
});
