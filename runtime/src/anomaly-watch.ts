import { silentLog, type LogFn } from "./infra";

/**
 * Unattended self-check of one life (bridge 0.7.3 / runtime 0.8.4): nobody watches the stream, so a body that bleeds out
 * on a shard nobody sees, a treatment that keeps failing, or a plan that keeps dying on its first step would otherwise run
 * for the whole generation. This module only reads numbers and plan results — it never stops the stream, never pauses the
 * 4 Hz evolution and never touches the game. A hit rings the maintainer doorbell once (see `maintainer-ping.ts`) with a
 * numeric report and then stays quiet for its own 30 minutes.
 *
 * Three rules, each with its own cooldown:
 *
 *   mystery_health_drop — alive, no unbandaged bleeding, no new wound, no zombie in bite reach, not overweight, not hungry
 *     and not thirsty, and the body lost 12 points of health or more over at least 60 s. That is the face of glass left in a
 *     part, a dressing that has gone bad, an illness: nothing bit the character.
 *   medical_loop — three medical actions in a row reported "nothing came of it" inside 5 minutes while the body still bleeds,
 *     still carries glass or keeps losing health. The treatment is spinning without effect.
 *   plan_stall_loop — eight plans inside 10 minutes each ended on their FIRST step as blocked / bleeding / health_drop, and
 *     not one step of any of them finished (`ok`). The thinking layer is writing plans the body cannot start.
 *
 * Pure: the clock is injected and every input is a plain number, so `bun test` covers it without a game.
 */

export type AnomalyKind = "mystery_health_drop" | "medical_loop" | "plan_stall_loop";

export const HEALTH_DROP_WINDOW_MS = 60_000;
export const HEALTH_DROP_POINTS = 12;
export const MEDICAL_WINDOW_MS = 5 * 60_000;
export const MEDICAL_FAILURES = 3;
export const STALL_WINDOW_MS = 10 * 60_000;
export const STALL_PLANS = 8;
/** One cooldown per rule, so a second rule can still ring while the first is quiet. */
export const ANOMALY_COOLDOWN_MS = 30 * 60_000;
/** Hunger / thirst this high is a known, ordinary cause of health going down: not a mystery. */
export const NEEDS_HIGH = 0.85;
/** The events a plan can die on at its first step and still count as a stall. */
export const STALL_EVENTS: ReadonlySet<string> = new Set(["blocked", "bleeding", "health_drop"]);

export interface BodySample {
  at?: number;
  /** Not dead. */
  alive: boolean;
  /** `bodyHealth`, 0-100. */
  health: number;
  /** Bleeding parts no bandage covers. */
  unbandagedBleeding: number;
  /** Unbandaged wounds of any kind (a new one restarts the window). */
  wounds: number;
  /** Parts with a shard still in them. */
  glass: number;
  /** Unstitched deep wounds (walking on a bandaged deep wound still drains health: a known cause, not a mystery). */
  deepWounds?: number;
  /** Standing zombies inside bite reach. */
  huntersNear: number;
  /** `inventoryWeight / maxWeight`. */
  weightRatio: number;
  hunger: number;
  thirst: number;
}

export interface MedicalActionResult {
  at?: number;
  /** The action really changed the body (a shard out, a dressing swapped, a wound dressed). */
  effective: boolean;
  note?: string;
  /** The body as it stands after the action. */
  body?: { bleeding: number; glass: number; health: number };
}

export interface PlanEnd {
  at?: number;
  /** Which step of its plan this was (1 = the first). */
  step: number;
  event: string;
  ok: boolean;
  plan?: string;
}

export interface AnomalyAlert {
  kind: AnomalyKind;
  reasons: string[];
  summary: string;
  /** What the maintainer doorbell carries: numbers only, in plain Chinese. */
  pingText: string;
  numbers: Record<string, number | string | null>;
}

/** What `/control/status` shows: the watch's own memory, never the whole sample history. */
export interface AnomalyWatchStatus {
  lastAlertKind: AnomalyKind | null;
  lastAlertAt: string | null;
  lastAlertSummary: string | null;
  alerts: number;
  cooldownSec: number;
  /** The current no-wound health decline, in seconds (0 when there is none). */
  healthDropSec: number;
  /** Health lost inside that decline. */
  healthDropPoints: number;
  medicalFailures: number;
  /** First-step stalls inside the last 10 minutes, and steps that finished in the same window. */
  stalledPlans: number;
  finishedSteps: number;
}

const KIND_TEXT: Record<AnomalyKind, string> = {
  mystery_health_drop: "无流血神秘掉血",
  medical_loop: "医疗处置死循环",
  plan_stall_loop: "计划密集阻断空转",
};

export class RuntimeAnomalyWatch {
  private readonly log: LogFn;
  private readonly now: () => number;
  private last: BodySample | null = null;
  private decline: { since: number; peak: number } | null = null;
  private readonly medical: Array<{ at: number; effective: boolean; note: string; health: number }> = [];
  private readonly plans: Array<{ at: number; first: boolean; event: string; ok: boolean }> = [];
  private readonly lastFired = new Map<AnomalyKind, number>();
  private lastAlert: { at: number; alert: AnomalyAlert } | null = null;
  private alerts = 0;

  constructor(deps: { now?: () => number; log?: LogFn } = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? silentLog;
  }

  /** The body state poll (the daemon reads `/state` on its own tick). */
  sample(input: BodySample): AnomalyAlert | null {
    const s: BodySample = { ...input, at: input.at ?? this.now() };
    const at = s.at!;
    // a new wound (or fresh bleeding) is a reason of its own, never a mystery: the window starts over
    if (this.last && (s.wounds > this.last.wounds || s.unbandagedBleeding > this.last.unbandagedBleeding)) {
      this.decline = null;
    }
    // anything that explains the loss is not a mystery: a bite-range zombie, load, hunger, thirst, bleeding, unstitched deep wound
    const clean =
      s.alive &&
      s.unbandagedBleeding === 0 &&
      (s.deepWounds ?? 0) === 0 &&
      s.huntersNear === 0 &&
      s.weightRatio <= 1 &&
      s.hunger < NEEDS_HIGH &&
      s.thirst < NEEDS_HIGH;
    if (!clean) {
      this.decline = null;
    } else if (!this.decline) {
      this.decline = { since: at, peak: s.health };
    } else {
      if (s.health > this.decline.peak) {
        // the body recovered (ate, slept, a wound healed): the decline begins again from here
        this.decline = { since: at, peak: s.health };
      }
      const points = this.decline.peak - s.health;
      const span = at - this.decline.since;
      if (points >= HEALTH_DROP_POINTS && span >= HEALTH_DROP_WINDOW_MS) {
        const fired = this.fire("mystery_health_drop", at, {
          reasons: [
            `${Math.round(span / 1000)} 秒里血量从 ${Math.round(this.decline.peak)} 掉到 ${Math.round(s.health)}（${Math.round(points)} 点）`,
            "没有未包扎的流血伤、没有新伤、身边没有贴脸的僵尸，也不超重、不饿不渴",
          ],
          numbers: {
            healthFrom: Math.round(this.decline.peak),
            healthTo: Math.round(s.health),
            seconds: Math.round(span / 1000),
            glassParts: s.glass,
            unbandagedBleeding: s.unbandagedBleeding,
            weightRatio: Math.round(s.weightRatio * 100) / 100,
            hunger: Math.round(s.hunger * 100) / 100,
            thirst: Math.round(s.thirst * 100) / 100,
          },
        });
        this.decline = null;
        this.last = s;
        return fired;
      }
    }
    this.last = s;
    return null;
  }

  /** Every medical action's verdict (the executor's `bandage` step and the 4 Hz dressing). */
  medicalAction(input: MedicalActionResult): AnomalyAlert | null {
    const at = input.at ?? this.now();
    const body = input.body ?? (this.last ? { bleeding: this.last.unbandagedBleeding, glass: this.last.glass, health: this.last.health } : null);
    this.medical.push({ at, effective: input.effective, note: input.note ?? "", health: body?.health ?? 0 });
    while (this.medical.length > 0 && at - this.medical[0]!.at > MEDICAL_WINDOW_MS) this.medical.shift();
    if (input.effective) return null;
    // consecutive ineffective ones from the newest back
    let failed = 0;
    for (let i = this.medical.length - 1; i >= 0; i--) {
      if (this.medical[i]!.effective) break;
      failed += 1;
    }
    if (failed < MEDICAL_FAILURES || !body) return null;
    const first = this.medical[this.medical.length - failed]!;
    const stillHurt = body.bleeding > 0 || body.glass > 0 || body.health < first.health - 1;
    if (!stillHurt) return null;
    return this.fire("medical_loop", at, {
      reasons: [
        `${Math.round(MEDICAL_WINDOW_MS / 60_000)} 分钟内连续 ${failed} 次医疗动作没有效果（${this.medical[this.medical.length - 1]!.note || "没有说明"}）`,
        `身上仍有伤情：流血 ${body.bleeding} 处、碎玻璃 ${body.glass} 处、血量 ${Math.round(body.health)}（开始时 ${Math.round(first.health)}）`,
      ],
      numbers: { failures: failed, bleeding: body.bleeding, glass: body.glass, health: Math.round(body.health), healthStart: Math.round(first.health) },
    });
  }

  /** Every finished plan step (the executor's `onPlanNode`). */
  planEnded(input: PlanEnd): AnomalyAlert | null {
    const at = input.at ?? this.now();
    this.plans.push({ at, first: input.step <= 1, event: input.event, ok: input.ok });
    while (this.plans.length > 0 && at - this.plans[0]!.at > STALL_WINDOW_MS) this.plans.shift();
    const stalled = this.plans.filter((entry) => !entry.ok && entry.first && STALL_EVENTS.has(entry.event));
    const finished = this.plans.filter((entry) => entry.ok);
    if (stalled.length < STALL_PLANS || finished.length > 0) return null;
    const minutes = Math.round(STALL_WINDOW_MS / 60_000);
    const kinds = [...new Set(stalled.map((entry) => entry.event))].join("、");
    return this.fire("plan_stall_loop", at, {
      reasons: [`${minutes} 分钟内 ${stalled.length} 张计划都在第一步就结束（${kinds}），期间没有一步做成`],
      numbers: { stalledPlans: stalled.length, finishedSteps: finished.length, minutes },
    });
  }

  /** A new generation: the counts start clean, the cooldowns stay (a new life is no reason to ring again at once). */
  reset(): void {
    this.last = null;
    this.decline = null;
    this.medical.length = 0;
    this.plans.length = 0;
  }

  status(): AnomalyWatchStatus {
    // the newest moment the watch itself has seen (its own clock in production), so the status and the samples agree
    const at = this.last?.at ?? this.now();
    const stalled = this.plans.filter((entry) => at - entry.at <= STALL_WINDOW_MS && !entry.ok && entry.first && STALL_EVENTS.has(entry.event)).length;
    const finished = this.plans.filter((entry) => at - entry.at <= STALL_WINDOW_MS && entry.ok).length;
    let failed = 0;
    for (let i = this.medical.length - 1; i >= 0; i--) {
      if (this.medical[i]!.effective) break;
      failed += 1;
    }
    return {
      lastAlertKind: this.lastAlert?.alert.kind ?? null,
      lastAlertAt: this.lastAlert ? new Date(this.lastAlert.at).toISOString() : null,
      lastAlertSummary: this.lastAlert?.alert.summary ?? null,
      alerts: this.alerts,
      cooldownSec: Math.round(ANOMALY_COOLDOWN_MS / 1000),
      healthDropSec: this.decline ? Math.round((at - this.decline.since) / 1000) : 0,
      healthDropPoints: this.decline && this.last ? Math.round((this.decline.peak - this.last.health) * 10) / 10 : 0,
      medicalFailures: failed,
      stalledPlans: stalled,
      finishedSteps: finished,
    };
  }

  private fire(kind: AnomalyKind, at: number, body: { reasons: string[]; numbers: Record<string, number | string | null> }): AnomalyAlert | null {
    const lastFired = this.lastFired.get(kind);
    if (lastFired !== undefined && at - lastFired < ANOMALY_COOLDOWN_MS) return null;
    const numbers = Object.entries(body.numbers)
      .filter(([, value]) => value !== null)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ");
    const summary = `${KIND_TEXT[kind]}：${body.reasons[0] ?? ""}`;
    const alert: AnomalyAlert = {
      kind,
      reasons: body.reasons,
      summary: summary.slice(0, 120),
      pingText: [`【${KIND_TEXT[kind]}】`, body.reasons.join("；"), numbers].join("\n").slice(0, 400),
      numbers: body.numbers,
    };
    this.lastFired.set(kind, at);
    this.lastAlert = { at, alert };
    this.alerts += 1;
    this.log("runtime_anomaly", { kind, reasons: body.reasons, numbers: body.numbers });
    return alert;
  }
}
