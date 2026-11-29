import type { SkillResult, TaskKind } from "./skills/context";

/** Plain-Chinese names for what the engine is doing; these lines end up in the owner's action feed. */
export const TASK_NAMES: Record<TaskKind, string> = {
  shelter_and_lock: "回安全屋并锁好门窗",
  scavenge_nearby: "搜刮安全屋周边的箱柜",
  scavenge_neighborhood: "出门逐栋搜刮附近民宅",
  unload_to_base: "把东西整理进基地仓库",
  maintain_needs: "吃喝和包扎",
  read_book: "读书",
  watch_tv: "看电视《生活与居住》",
  opportunistic_grab: "顺手拿心愿单上的东西",
  sleep: "回安全屋睡一觉",
  fight: "迎战贴身的僵尸",
};

/** Reasons the skills attach as `detail.reason`, in words. */
const REASONS: Record<string, string> = {
  no_safehouse: "还没设置安全屋",
  safehouse_too_far: "安全屋离得太远",
  unreachable: "走不到那里",
  openings_left: "还有门窗没关上",
  unload_blocked: "仓库放不下或被锁住",
  source_missing: "找不到要卸货的容器",
  exception: "出了意外",
  no_tv: "安全屋里没有电视",
  no_power: "电视没有电",
  tv_failed: "电视没能调到节目",
  nothing_to_search: "附近没有可搜的民宅",
  vehicle_locked: "车辆上锁了",
};

/** Why a task was stopped, from the engine's English abort reasons. */
export function describeAbort(reason: string | undefined): string {
  if (!reason) return "有紧急情况";
  if (/curfew/i.test(reason)) return "到宵禁时间了";
  if (/zombie/i.test(reason)) return "附近有僵尸靠近";
  if (/paused/i.test(reason)) return "已暂停代管";
  if (/safe_logout/i.test(reason)) return "安全退服";
  if (/left the game|session/i.test(reason)) return "游戏断开了";
  const preempted = /preempted by (\w+)/.exec(reason);
  if (preempted) return `先去${TASK_NAMES[preempted[1] as TaskKind] ?? "处理更要紧的事"}`;
  if (/stopping/i.test(reason)) return "程序在关闭";
  return "有紧急情况";
}

export function briefTaskStart(kind: TaskKind, origin: "l0" | "l2" | "control"): string {
  return `${origin === "l0" ? "自动" : "开始"}：${TASK_NAMES[kind]}`;
}

const count = (value: unknown): number => (Array.isArray(value) ? value.length : typeof value === "number" ? value : 0);

/** One-line brief of how a task ended. `abortReason` is the engine's reason for an aborted task. */
export function briefTaskEnd(kind: TaskKind, result: Pick<SkillResult, "status" | "detail">, abortReason?: string): string {
  const name = TASK_NAMES[kind];
  const detail = (result.detail ?? {}) as Record<string, unknown>;
  switch (result.status) {
    case "done": {
      if (kind === "scavenge_nearby" || kind === "scavenge_neighborhood") {
        const taken = count(detail.taken);
        const buildings = kind === "scavenge_neighborhood" ? `搜完${count(detail.cleared)}栋，` : "";
        return `${name}完成：${buildings}拿到${taken}件`;
      }
      if (kind === "unload_to_base") return `${name}完成：入库${count(detail.moved)}件`;
      return `${name}完成`;
    }
    case "aborted":
      return `${name}被打断：${describeAbort(abortReason)}`;
    case "escalate":
    case "failed": {
      const why = typeof detail.reason === "string" ? REASONS[detail.reason] : undefined;
      return `${name}没做成${why ? `：${why}` : ""}`;
    }
  }
}
