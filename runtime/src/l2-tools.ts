import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AlertLog } from "./alerts";
import type { ChatOutbox } from "./chat";
import type { FeedLog } from "./feed";
import type { Intent } from "./guard";
import type { L1Engine } from "./l1-engine";
import { FieldLockedError, PolicyError, type PolicyChange, type PolicyStore, type WishlistEntry } from "./policy";
import type { BridgeApi } from "./bridge-types";
import { plainWords } from "./plain";

export interface ToolDeps {
  engine: L1Engine;
  bridge: BridgeApi;
  policy: PolicyStore;
  outbox: ChatOutbox;
  alerts: AlertLog;
  /** Action feed of the control surface; defaults to the engine's own. */
  feed?: FeedLog;
  /** stateSeq of the newest event batch L2 has seen; used to report how stale an order was. */
  viewSeq: () => number;
  /** True only while the batch that woke L2 carried a teammate's message or an owner directive (public chat stays silent otherwise). */
  chatAllowed?: () => boolean;
}

export const GAME_TOOL_NAMES = [
  "get_world_snapshot",
  "start_scavenge",
  "start_neighborhood_scavenge",
  "start_unload",
  "go_shelter",
  "maintain_needs",
  "read_book",
  "say_chat",
  "play_emote",
  "update_wishlist",
  "update_strategy",
  "safe_logout",
  "push_alert",
] as const;

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }], details: {} });

/** The game tools; pi's own coding tools are never enabled. */
export function createGameTools(deps: ToolDeps): ToolDefinition[] {
  const { engine, bridge, policy, outbox, alerts } = deps;
  const feed = deps.feed ?? engine.feed;
  const submit = async (intent: Intent) => text(await engine.submitIntent(intent, { origin: "l2", basedOnSeq: deps.viewSeq() }));

  /** Runs one assistant strategy edit: a locked item is a structured refusal, a bad value lists the issues, a success is briefed to the owner. */
  const strategyResult = (apply: () => PolicyChange, reason: string, view: () => unknown) => {
    try {
      const change = apply();
      const applied = change.changedKeys.filter((key) => key !== "version");
      if (applied.length > 0) feed.push("assistant", `调整了策略：${reason}`, { tag: "decision" });
      return text({ ok: true, applied, now: view() });
    } catch (error) {
      if (error instanceof FieldLockedError) return text({ ok: false, error: "field_locked", fields: error.fields, message: "这些项被主人锁定，只有主人能改；本次没有任何改动" });
      if (error instanceof PolicyError) return text({ ok: false, error: "invalid", issues: error.issues });
      throw error;
    }
  };

  const tools = [
    defineTool({
      name: "get_world_snapshot",
      label: "World snapshot",
      description: "读取此刻的现场：角色位置/状态/负重/受伤、背包物品、6格内的容器及内容、6格内的门窗、L1 当前任务。凡是要说背包或容器里有什么，先调它。",
      parameters: Type.Object({}),
      async execute() {
        return text(await engine.worldSnapshot());
      },
    }),
    defineTool({
      name: "start_scavenge",
      label: "Scavenge",
      description:
        "让 L1 在安全屋周围搜刮容器：每个箱子前验僵尸净空，负重超75%或搜完自动回家，默认回家后自动归类入库。宵禁、僵尸近、超出策略搜刮半径会被当场拒绝并返回现场。一次只能有一个任务。",
      parameters: Type.Object({
        radius: Type.Optional(Type.Number({ description: "搜刮半径（格），不能超过策略的 scavengeRadius；不填用策略值" })),
        thenUnload: Type.Optional(Type.Boolean({ description: "回家后自动归类入库，默认 true" })),
      }),
      async execute(_id, params) {
        return submit({ kind: "scavenge_nearby", radius: params.radius, thenUnload: params.thenUnload });
      },
    }),
    defineTool({
      name: "start_neighborhood_scavenge",
      label: "Scavenge the neighbourhood",
      description:
        "出门逐栋扫街：以安全屋为圆心、策略搜刮半径内，从最近的未搜民宅开始——先在门口侦察僵尸数（太多就记『危险』换下一栋），只走没上锁的门或没上锁没封板的窗（绝不砸玻璃，全锁就记『全锁』放弃），翻箱子并捡地上的散落物（心愿单/稀有物表照常生效），负重超75%就回家归类入库再回来接着翻同一栋，直到这栋搜空才算一栋。宵禁、僵尸近、重心不是 scavenge、超出搜刮半径会被当场拒绝并返回现场。一次只能有一个任务。",
      parameters: Type.Object({
        radius: Type.Optional(Type.Number({ description: "搜刮半径（格），不能超过策略的 scavengeRadius；不填用策略值" })),
        maxBuildings: Type.Optional(Type.Number({ description: "这趟最多处理几栋（只数搜空、因危险跳过、门窗全锁的栋；同一栋因背包满了分几趟搬完仍算一栋），默认 4" })),
        thenUnload: Type.Optional(Type.Boolean({ description: "最后回家后自动归类入库，默认 true" })),
      }),
      async execute(_id, params) {
        return submit({ kind: "scavenge_neighborhood", radius: params.radius, maxBuildings: params.maxBuildings, thenUnload: params.thenUnload });
      },
    }),
    defineTool({
      name: "start_unload",
      label: "Unload to base",
      description: "让 L1 把身上的东西（或指定源容器里的东西）按基地收纳表分批归类放进箱子；箱满顺延兜底箱，遇锁/满爆/异常会作为 [TASK_ESCALATION] 交回你。源容器可以是门口的车（containerKey 形如 vehicle:<车id>:<部件>，车上的工具包按保留名单不会动；车上锁会返回 vehicle_locked，绝不撬车）。",
      parameters: Type.Object({ sourceContainerKey: Type.Optional(Type.String({ description: "源容器 containerKey（箱柜或车辆部件）；不填=身上的东西" })) }),
      async execute(_id, params) {
        return submit({ kind: "unload_to_base", sourceContainerKey: params.sourceContainerKey });
      },
    }),
    defineTool({
      name: "go_shelter",
      label: "Shelter and lock",
      description: "让角色走回安全屋，关好门窗、锁门、拉窗帘。任何时候都允许。",
      parameters: Type.Object({}),
      async execute() {
        return submit({ kind: "shelter_and_lock" });
      },
    }),
    defineTool({
      name: "maintain_needs",
      label: "Maintain needs",
      description: "吃喝/包扎：优先用身上的，其次去基地容器找安全的食物和可饮用水。不传参数=按当前饥渴伤情自动判断。",
      parameters: Type.Object({ eat: Type.Optional(Type.Boolean()), drink: Type.Optional(Type.Boolean()), bandage: Type.Optional(Type.Boolean()) }),
      async execute(_id, params) {
        return submit({ kind: "maintain_needs", eat: params.eat, drink: params.drink, bandage: params.bandage });
      },
    }),
    defineTool({
      name: "read_book",
      label: "Read a book",
      description: "读身上的书（itemId 不填=第一本没读完的）。有僵尸或宵禁在外时会被拒绝。",
      parameters: Type.Object({ itemId: Type.Optional(Type.Number()) }),
      async execute(_id, params) {
        return submit({ kind: "read_book", itemId: params.itemId });
      },
    }),
    defineTool({
      name: "say_chat",
      label: "Say in chat",
      description: "在游戏公屏发一句话。公屏静默优先：只在队友点名提问、需要告知高价值目标或卸货完工、遇险求救或退服留说明、主人明确要求发公屏这四种情况下用；日常走动、卡门、绕路、回屋这类内部情况一律不要发。会按字数加自然的打字延迟再发出。保持玩家腔：短、口语。",
      parameters: Type.Object({
        text: Type.String({ description: "要发的话" }),
        channel: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("say"), Type.Literal("shout")], { description: "默认 all（公屏）" })),
      }),
      async execute(_id, params) {
        // Silent first: a task-completion report, a detour or a "went back home" line is never public. Only a teammate's
        // message or the owner talking to the character opens the public chat for this run.
        if (deps.chatAllowed && !deps.chatAllowed()) {
          return text({ ok: false, error: "chat_silent", message: "没人开口问：公屏保持安静，不主动报进度" });
        }
        return text(await outbox.say(params.text, params.channel ?? "all"));
      },
    }),
    defineTool({
      name: "play_emote",
      label: "Emote",
      description: "做一个表情动作，如 wavehi、thumbsup、yes、no。",
      parameters: Type.Object({ name: Type.String() }),
      async execute(_id, params) {
        const blocked = engine.actionBlock();
        if (blocked) return text({ ok: false, reason: blocked });
        await bridge.emote(params.name);
        return text({ ok: true });
      },
    }),
    defineTool({
      name: "update_wishlist",
      label: "Update wishlist",
      description: "增删常驻心愿单（属于可被主人锁定的策略项，锁定时返回 field_locked）。mode=auto_grab：L1 路过看到就顺手拿（不超过 maxCount 件、不超负重）；ask_l2：只通知你。",
      parameters: Type.Object({
        add: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String(),
              match: Type.String({ description: "匹配物品类型名或显示名的正则（不区分大小写）" }),
              maxCount: Type.Number(),
              mode: Type.Union([Type.Literal("auto_grab"), Type.Literal("ask_l2")]),
            }),
          ),
        ),
        removeIds: Type.Optional(Type.Array(Type.String())),
        reason: Type.Optional(Type.String({ description: "简短中文原因，主人会看到" })),
      }),
      async execute(_id, params) {
        const current = policy.get().wishlist;
        const removed = new Set(params.removeIds ?? []);
        const added = ((params.add ?? []) as Array<Omit<WishlistEntry, "addedBy">>).map((entry) => ({ ...entry, addedBy: "assistant" as const }));
        const addedIds = new Set(added.map((entry) => entry.id));
        const next = [...current.filter((entry) => !removed.has(entry.id) && !addedIds.has(entry.id)), ...added];
        const reason = plainWords(params.reason?.trim() || "整理心愿单");
        return strategyResult(() => policy.updateStrategy({ wishlist: next }, reason), reason, () => ({ wishlist: policy.get().wishlist }));
      },
    }),
    defineTool({
      name: "update_strategy",
      label: "Update strategy",
      description:
        "按局势自己调整共享策略黑板上【未被主人锁定】的项：重心 focus（scavenge 出门搜刮 / organize 只在基地整理 / rest 在家休息）、搜刮半径 scavengeRadius（以安全屋为圆心的格数）、心愿单增删、看电视开关 tvEnabled（第9天后关掉）、宵禁 curfew、禁止砸玻璃 noSmashGlass。必须附简短 reason（主人和直播观众会看到）：只写纯中文，不要夹带 scavenge、organize、rest、L1 这类英文代码名，也不要写工程术语。目标项被主人锁定时整次调用被拒绝并返回 field_locked，什么都不会改。",
      parameters: Type.Object({
        reason: Type.String({ description: "纯中文的简短原因，不要出现英文代码名，例如：南侧僵尸增多，先收窄搜刮范围" }),
        focus: Type.Optional(Type.Union([Type.Literal("scavenge"), Type.Literal("organize"), Type.Literal("rest")])),
        scavengeRadius: Type.Optional(Type.Number({ description: "以安全屋为圆心的搜刮半径（格）" })),
        wishlistAdd: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String(),
              match: Type.String({ description: "匹配物品类型名或显示名的正则（不区分大小写）" }),
              maxCount: Type.Number(),
              mode: Type.Union([Type.Literal("auto_grab"), Type.Literal("ask_l2")]),
            }),
          ),
        ),
        wishlistRemoveIds: Type.Optional(Type.Array(Type.String())),
        tvEnabled: Type.Optional(Type.Boolean()),
        curfew: Type.Optional(Type.Object({ enabled: Type.Optional(Type.Boolean()), startHour: Type.Optional(Type.Number()), endHour: Type.Optional(Type.Number()) })),
        noSmashGlass: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, params) {
        const reason = params.reason?.trim() ? plainWords(params.reason.trim()) : "";
        if (!reason) return text({ ok: false, error: "reason_required", message: "reason 不能为空" });
        const patch: Record<string, unknown> = {};
        if (params.focus !== undefined) patch.focus = params.focus;
        if (params.scavengeRadius !== undefined) patch.scavengeRadius = params.scavengeRadius;
        if (params.wishlistAdd !== undefined || params.wishlistRemoveIds !== undefined) {
          const removed = new Set(params.wishlistRemoveIds ?? []);
          const added = ((params.wishlistAdd ?? []) as Array<Omit<WishlistEntry, "addedBy">>).map((entry) => ({ ...entry, addedBy: "assistant" as const }));
          const addedIds = new Set(added.map((entry) => entry.id));
          patch.wishlist = [...policy.get().wishlist.filter((entry) => !removed.has(entry.id) && !addedIds.has(entry.id)), ...added];
        }
        if (params.tvEnabled !== undefined) patch.tvSchedule = { enabled: params.tvEnabled };
        if (params.curfew !== undefined) patch.curfew = params.curfew;
        if (params.noSmashGlass !== undefined) patch.noSmashGlass = params.noSmashGlass;
        if (Object.keys(patch).length === 0) return text({ ok: false, error: "nothing_to_change", message: "没有指定要改的项" });
        return strategyResult(() => policy.updateStrategy(patch, reason), reason, () => ({ focus: policy.get().focus, scavengeRadius: policy.get().scavengeRadius, tvSchedule: policy.get().tvSchedule, curfew: policy.get().curfew, noSmashGlass: policy.get().noSmashGlass, wishlist: policy.get().wishlist.map((entry) => entry.id) }));
      },
    }),
    defineTool({
      name: "safe_logout",
      label: "Safe logout",
      description: "立刻安全退服（走游戏自己的退出流程）。只在联机服绝境或主人要求时用；单人持久生存模式会被直接拒绝（singleplayer_no_logout），那里只能战斗、包扎或撤离。",
      parameters: Type.Object({ reason: Type.String() }),
      async execute(_id, params) {
        // Single-player persistence: logging out is not a way out of a bad fight — the character cannot come back later,
        // the world just sits at the main menu (found live 2026-11-29: L2 took it and left the stream on PZ-Standby).
        // The control plane and the death handover still call engine.safeLogout() directly.
        if (!engine.status().multiplayer) {
          return text({
            ok: false,
            reason: "singleplayer_no_logout",
            message: "单人持久生存模式禁止退服逃避，请战斗、包扎或撤离；阵亡会自动进入下一代",
          });
        }
        return text(await engine.safeLogout(`l2: ${params.reason}`));
      },
    }),
    defineTool({
      name: "push_alert",
      label: "Alert the owner",
      description: "给主人留一条告警/提醒（他下班后在控制面看到）。critical 只用于需要立刻处理的事。",
      parameters: Type.Object({ level: Type.Union([Type.Literal("info"), Type.Literal("warn"), Type.Literal("critical")]), text: Type.String() }),
      async execute(_id, params) {
        const alert = alerts.push(params.level, params.text, "l2");
        return text({ ok: true, alertId: alert.id });
      },
    }),
  ];
  return tools as unknown as ToolDefinition[];
}
