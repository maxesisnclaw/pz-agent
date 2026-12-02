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
import { BridgeError } from "./bridge-client";
import { listOptions, listRecipes } from "./interact-view";
import type { InteractTarget } from "./plan-dag";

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
  /** `submit_plan` carried a `danmaku_reply`: the live screen shows it (the callback cleans, stores and logs it). Returns what was stored. */
  onDanmakuReply?: (raw: unknown) => unknown;
  /** `submit_plan` carried `ping_maintainer: true`: press the content-free "come and take a look" doorbell (throttled and fire-and-forget inside). */
  onPingMaintainer?: () => void;
}

/**
 * The game tools. In a persistent single-player world the body is driven by one thing only — `submit_plan` — so the old
 * whole-task macros (scavenge, shelter, unload, bandage-run, read) are gone from the list; their place is the plan, built
 * out of player-level actions. The rest are read-only look-ups, owner-facing reports and strategy edits.
 */
export const GAME_TOOL_NAMES = [
  "submit_plan",
  "discover_interactions",
  "list_craft_recipes",
  "inspect_surroundings",
  "get_world_snapshot",
  "say_chat",
  "play_emote",
  "update_wishlist",
  "update_strategy",
  "safe_logout",
  "push_alert",
] as const;

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }], details: {} });

const numberish = Type.Union([Type.Number(), Type.String()]);
const boolish = Type.Union([Type.Boolean(), Type.String()]);

const ACTION_GRAMMAR = [
  "动作类型与必填字段（其它字段一律不写）：",
  "【身体有 60Hz 小脑：下保质期 30–60 秒的语义导航和战术姿态，别发几秒就过期的碎步指令】",
  "enter_building{buildingDefId,allowWindow?} 走进那栋屋子真正可达的未锁门（allowWindow 为 true 时门全锁了才翻未锁的窗）；buildingDefId 抄 [现场] 周边建筑里的“编号”；",
  "go_room{room,buildingDefId?} 走到当前（或指定）建筑里某个房间，room 是房间名（kitchen / bedroom / livingroom…，[现场] 的本栋拓扑里有，楼上楼下的房间也在里面）；房间在这栋楼别的楼层时小脑自己走楼梯上下，一步写完；",
  "go_home{} 直接走回安全屋；",
  "approach{target:{kind,key?,x?,y?}} 走到容器/门窗/设施/床真实可站的邻格，kind 是 container / door / fixture / bed / point，key 抄 [现场] 里的 key（设施和 point 写 x、y）；",
  "head{direction,distance?,run?} 沿罗盘方向（N/NE/E/SE/S/SW/W/NW）平滑推进探索，默认 6 米；",
  "move_to{x,y,z?,run?,sneak?,arrivalRadius?} 低级兜底：走到格子坐标（底层同样是 60Hz 边语义寻路，绕锁门、不翻护栏；z 是楼层，同一栋楼里不在这一层也会自己走楼梯）；",
  "combat{stance,fence?,doorKey?,direction?,maxZombies?,staminaFloor?,distance?} 交给小脑打架，stance 四选一：clear_pocket 空地举械边退边打还压倒地的尸（1–3 只）/ lure_to_fence 借矮护栏收割（不用写坐标，自动选离你最近的可用护栏）/ hold_doorway 守门口（doorKey 抄门的 key）/ peel_retreat 沿最开阔的安全扇区脱战（direction 可指方向，耐力低或尸群太大用）；耐力见底、新流血、围上来太多时小脑自己熔断并立刻叫你；",
  "door{key,op,preferSide?} op 只能是 open/close/lock/unlock/curtain_close/curtain_open；preferSide 用 inside 表示从屋里这侧操作；",
  "climb_window{key,into?} 翻一扇可翻的窗；想翻进屋填 into:\"inside\"，翻出屋填 into:\"outside\"（人已经在那一侧就不会再翻回去）；",
  "loot_nearby{containerKey?,take?,maxItems?} 翻箱子或地上那堆，take 是物品编号数组；",
  "store_loot{containerKey?} 把身上不用的东西放进箱子；",
  "bandage{} 只管止血：身上流血时用，没有绷带它会自己凑敷料（先撕备用布，再拿脚边两格内的现成敷料/尸体和箱子里的衣服，再没有就脱下身上最不要紧的棉布衣服撕了包）；吃喝、穿脱、拿武器、开关灯拉窗帘、开罐、灌水、看电视这些都走 interact；",
  "sleep{bedKey?} 上床睡觉；wait{seconds?,sit?} 原地等；sit=true 仅在耐力见底（<25%）喘不过气时短坐回气 10–20 秒，不要连写多个 wait 干等，室内空档用 loot_more / tidy_home 保持活跃。",
  "interact{ref,label?,placeAt?,inputText?,oven?} 做游戏右键菜单里的某一项：ref 直接抄 [现场] 里那件东西/设施后面的短编号（例如 \"#3\"，编号只在这一轮有效），label 写这一步的中文短句；[现场] 没有的才用 discover_interactions 查，再写 {target:{itemId}|{x,y,z?}, path, fn} 原样照抄；要鼠标放置的写 placeAt:{x,y,z?}（物品放到那一格地上），要打字的写 inputText，烤箱面板 oven:{toggle?,want?:\"on\"|\"off\",temp?,timer?}（不写就是点一下开关）；",
  "craft{recipe,keyItemId?,label?} 做一个 B42 制作配方：recipe 抄 [现场]“可做配方”里前面的名字（不够再用 list_craft_recipes 查），label 写游戏里的中文名。",
].join("\n");

/** The description the model reads for `submit_plan`; the benchmark sends the same text. */
export const SUBMIT_PLAN_DESCRIPTION = [
  "把你这一轮的决定整张交上去：1 到 6 步、按顺序执行的一张图。",
  "每一步是一个玩家级动作或一道交给 60Hz 小脑的指令（语义导航/战术姿态/开门/翻窗/翻箱/止血/睡觉/等），生活类的事（穿脱衣服、拿武器、吃喝、开罐、开灯、拉窗帘、灌水、做饭、看电视、读书、做手工）一律写 interact 抄 [现场] 里的 #编号，或 craft；可以给某一步挂分支：遇到什么情况就跳到后面的哪一步，或者 ask_l2:<空档动作> 交回给你、身体同时先做着应急动作。",
  "只能往后跳（不能指自己或更早的步骤）；不写的分支自动补：正常做完走下一步，突发默认交给 ask_l2。",
  "dmn 是图走完之后、你想下一张图的那几秒身体顺手做的事（loot_more / tidy_home / cautious_drift / sit_rest / stand_still），别让角色在原地干站着；sit_rest 只在耐力见底时用。",
  "只能引用现场清单里给出的门窗 key、容器 key、物品编号和 #编号；编出来的会被当场拒绝并列出可用的。",
  "macro_goal 是右上角的当前主线：换了阶段（备齐穿戴 → 出城远征 → 换下一个地标）或到了里程碑时写上 title（最多 18 字大白话，例如 去消防局拿消防斧），可带 landmark 和 target_x/target_y；当前主线已经做完就写 {done:true}，系统会自己推进下一条。平时不用写。",
  ACTION_GRAMMAR,
].join("\n");

/** `danmaku_reply` of `submit_plan`: one short spoken answer to one danmaku, shown big above the AI card. */
const DANMAKU_REPLY_SCHEMA = Type.Object(
  {
    user: Type.String({ description: "弹幕发送者的昵称，照抄弹幕行里的" }),
    question: Type.String({ description: "你回的那条弹幕原话，照抄，最多 80 字" }),
    reply: Type.String({ description: "你的回复：简短口语中文，最多 60 个字，像玩家说话，不要工程术语" }),
  },
  { description: "可选。这次叫醒附了 [DANMAKU] 或 [HOST_DANMAKU] 弹幕、而且有一条值得顺口回一句时才填；没有要回的弹幕就整个省略。一次最多回一条" },
);

/** The exact schema the model sees for `submit_plan`; the benchmark sends this same object verbatim. */
export const SUBMIT_PLAN_PARAMETERS = Type.Object({
  title: Type.String({ description: "这张图要做什么，一句中文，最多 12 个字（会显示在直播画面上）" }),
  reason: Type.Optional(Type.String({ description: "为什么现在做这件事，一句中文（会显示在直播画面上）" })),
  default_while_thinking: Type.Optional(
    Type.String({
      description: "所有没写明的突发情况先照这个做，然后等你的新图：kite_away 背向拉开 / kite_sprint 快步脱离 / shove_or_fight 迎战推击 / close_nearest_door 顺手关门 / climb_escape_window 翻逃生窗 / hold_and_finish 先做完手头的事 / stand_still 原地警戒。默认 kite_away",
    }),
  ),
  dmn: Type.Optional(
    Type.String({
      description:
        "这张图走完后、等你下一张图的那几秒，身体顺手做什么（不填=按所在位置自动：室内 tidy_home，室外 cautious_drift）：loot_more 在室内顺手继续翻身边没翻过的容器、把缺的衣鞋和更好的背包穿上 / tidy_home 在室内顺手关上敞开的门窗、在安全屋把多余战利品归箱 / cautious_drift 在室外贴边远离最近的僵尸慢步戒备（别在街心罚站）/ sit_rest 仅在耐力见底跑不动时短坐回气（平时室内空档选 tidy_home 或 loot_more 保持活跃）/ stand_still 原地警戒。新图一到立刻停手；僵尸贴身或流血会自动打断。",
    }),
  ),
  danmaku_reply: Type.Optional(DANMAKU_REPLY_SCHEMA),
  macro_goal: Type.Optional(
    Type.Object(
      {
        title: Type.String({ description: "新的主线，一句大白话，最多 18 个字，不要英文和内部词（会显示在直播画面右上角）" }),
        landmark: Type.Optional(Type.String({ description: "主线要去的地方，照抄 [现场] 周边城镇地标里的名字，例如 消防局" })),
        target_x: Type.Optional(numberish),
        target_y: Type.Optional(numberish),
        done: Type.Optional(Type.Boolean({ description: "true = 当前主线已经做完（到达并搜完、或拿到要的东西），交给系统推进下一条" })),
      },
      { description: "可选：换阶段或达成里程碑时更新右上角的主线目标；和这张图一起交，不需要就整个省略" },
    ),
  ),
  ping_maintainer: Type.Optional(
    Type.Boolean({
      description:
        "可选，按一下门铃叫维护者过来看日志，不用附带任何说明：仅当弹幕提到值得改进的框架/体验问题，或你连续遇到游戏内解不了的系统卡点时才设为 true；普通的游戏内阵亡、缺物资不要按。不需要就整个省略",
    }),
  ),
  nodes: Type.Array(
    Type.Object({
      id: Type.Optional(Type.String({ description: "这一步的 id，例如 n1；不写会自动按顺序补" })),
      label: Type.Optional(Type.String({ description: "这一步在干什么，纯中文短句，最多 12 个字" })),
      action: Type.Object(
        {
          type: Type.String({
            description:
              "动作类型：enter_building / go_room / go_home / approach / head / move_to / combat / door / climb_window / loot_nearby / store_loot / bandage / sleep / wait / interact / craft",
          }),
          x: Type.Optional(numberish),
          y: Type.Optional(numberish),
          z: Type.Optional(numberish),
          run: Type.Optional(boolish),
          sneak: Type.Optional(boolish),
          arrivalRadius: Type.Optional(numberish),
          key: Type.Optional(Type.String({ description: "门窗 key，直接用现场清单里给出的那串" })),
          op: Type.Optional(Type.String({ description: "open / close / lock / unlock / curtain_close / curtain_open" })),
          preferSide: Type.Optional(Type.String({ description: "inside 或 any" })),
          into: Type.Optional(Type.String({ description: "climb_window 用：inside 翻进屋，outside 翻出屋" })),
          distance: Type.Optional(numberish),
          buildingDefId: Type.Optional(Type.String({ description: "enter_building / go_room 用：建筑编号，抄 [现场] 周边建筑里的“编号”那串数字" })),
          allowWindow: Type.Optional(boolish),
          room: Type.Optional(Type.String({ description: "go_room 用：房间名，例如 kitchen / bedroom" })),
          direction: Type.Optional(Type.String({ description: "head / combat peel_retreat 用：N / NE / E / SE / S / SW / W / NW" })),
          stance: Type.Optional(Type.String({ description: "combat 用：clear_pocket / lure_to_fence / hold_doorway / peel_retreat" })),
          fence: Type.Optional(Type.Object({ x: numberish, y: numberish }, { description: "combat lure_to_fence 用：一般不用写（自动选最近的可用护栏）；写了偏几格也会吸附到最近的护栏" })),
          doorKey: Type.Optional(Type.String({ description: "combat hold_doorway 用：要守的门 key" })),
          maxZombies: Type.Optional(numberish),
          staminaFloor: Type.Optional(numberish),
          containerKey: Type.Optional(Type.String({ description: "容器 key，直接用现场清单里给出的那串" })),
          take: Type.Optional(Type.Array(Type.Union([Type.Number(), Type.String()]), { description: "要拿的物品编号" })),
          maxItems: Type.Optional(numberish),
          itemId: Type.Optional(numberish),
          bedKey: Type.Optional(Type.String()),
          seconds: Type.Optional(numberish),
          sit: Type.Optional(boolish),
          ref: Type.Optional(Type.String({ description: "interact 的短编号，照抄 [现场] 里的，例如 #3；有它就不用写 target、path、fn" })),
          placeAt: Type.Optional(Type.Object({ x: numberish, y: numberish, z: Type.Optional(numberish) }, { description: "interact 要把物品放到地上时：放在哪一格" })),
          inputText: Type.Optional(Type.String({ description: "interact 遇到文字输入框时要填的字" })),
          confirm: Type.Optional(boolish),
          oven: Type.Optional(Type.Object({ toggle: Type.Optional(boolish), want: Type.Optional(Type.String({ description: "on 或 off：要开着还是要关掉" })), temp: Type.Optional(numberish), timer: Type.Optional(numberish) }, { description: "interact 打开烤箱/炉灶面板时：点开关（默认）、温度 0-300、定时分钟 0-120" })),
          target: Type.Optional(Type.Object({ itemId: Type.Optional(numberish), kind: Type.Optional(Type.String({ description: "approach 用：container / door / fixture / bed / point" })), key: Type.Optional(Type.String({ description: "approach 用：[现场] 里的 key" })), x: Type.Optional(numberish), y: Type.Optional(numberish), z: Type.Optional(numberish) }, { description: "approach 的对象 {kind,key?,x?,y?}；interact 的对象（[现场]没有 # 编号时）：一件物品 {itemId}，或一格地面 {x,y,z?}" })),
          path: Type.Optional(Type.Array(numberish, { description: "interact 的菜单路径（没用 ref 时），照抄 discover_interactions 返回的 path" })),
          fn: Type.Optional(Type.String({ description: "interact 的 fn，照抄 discover_interactions 返回的那条" })),
          label: Type.Optional(Type.String({ description: "interact / craft 这一步在干什么，纯中文短句（直播画面会显示），写游戏里的中文名，不要写函数名、# 编号或配方 id" })),
          recipe: Type.Optional(Type.String({ description: "craft 的配方 name，照抄 [现场]“可做配方”前面的名字或 list_craft_recipes 返回的" })),
          keyItemId: Type.Optional(numberish),
        },
        { description: ACTION_GRAMMAR },
      ),
      on: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description:
            "这一步遇到情况时去哪：键是 ok / blocked / zombie_1 / zombie_2plus / zombie_unaware / spotted / bleeding / low_endurance；值是后面某一步的 id（不能是这一步自己，也不能指前面的步骤），或 ask_l2:<空档动作>。空档动作只有 kite_away / kite_sprint / shove_or_fight / close_nearest_door / climb_escape_window / hold_and_finish / stand_still 这几个词。不要指向这一步自己（例如打架那一步写 spotted: “n1”）、也不要指前面的步骤，那会被拒绝；后面的步骤想回到前面做过的事，把那种分歧写成 ask_l2:<空档动作>，让下一次交新图。只写你在意的几条，其它会自动补：ok 走下一步，突发默认交给 ask_l2；default_while_thinking 是 shove_or_fight 时，没写的 zombie_2plus / bleeding 也不会跟着硬刚，自动按 ask_l2:kite_sprint 处理（真想硬刚多只，显式写 ask_l2:shove_or_fight）",
        }),
      ),
    }),
    { description: "1 到 6 步，按顺序执行；分支只能指向后面的步骤，不能回头" },
  ),
});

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
      name: "submit_plan",
      label: "Submit a plan",
      description: SUBMIT_PLAN_DESCRIPTION,
      parameters: SUBMIT_PLAN_PARAMETERS,
      async execute(_id, params) {
        const result = await engine.submitPlan(params);
        // the danmaku answered in passing goes to the live screen only once the plan itself went through (a refused plan is re-sent whole)
        if (result.ok === true && params.danmaku_reply !== undefined) deps.onDanmakuReply?.(params.danmaku_reply);
        // the doorbell too only rings for an accepted plan; it adds no model round trip (the run still ends right here)
        if (result.ok === true && params.ping_maintainer === true) deps.onPingMaintainer?.();
        // An accepted plan is the whole answer of this run: the body is already walking it. Letting pi feed the tool
        // result back for a closing model call only buys one sentence of chatter, doubles the run's latency and cache
        // reads (measured live 2026-11-29: llmCalls=2 on every run). `terminate` ends the run after this batch; a
        // refused plan keeps the run going so the model can fix it.
        return { ...text(result), terminate: result.ok === true };
      },
    }),
    defineTool({
      name: "discover_interactions",
      label: "What can be done with this",
      description:
        "[现场] 没给 # 编号的东西（箱子里的物品、远处的格子、战斗中没预读的）才用它。点名一件东西或一格地面，看游戏自己的右键菜单现在能做什么：罐头/药品/书/手电/湿衣/水瓶/手表这类物品传 itemId（物品编号照现场和背包清单里的）；水槽、灶、电灯、窗帘、家具、车这类世界物体传它所在格的 x、y（z 不写就是脚下这一层）。只读，不动角色。返回精简后的可选项，每条有 path、label（游戏原文）、fn、available、reason（做不了的原因）；kind=panel 表示会弹出一个展示窗口，kind=destructive 表示会真的拆/砸/摘/倒掉。想用哪一条，就在计划里写一步 interact：target 照抄、path 和 fn 原样照抄、label 写中文短句。needs=placeAt 的要加 placeAt:{x,y,z?}，needs=inputText 的要加 inputText，needs=confirm（睡觉）会自动确认，needs=oven（烤箱面板）可带 oven。",
      parameters: Type.Object({
        itemId: Type.Optional(numberish),
        x: Type.Optional(numberish),
        y: Type.Optional(numberish),
        z: Type.Optional(numberish),
      }),
      async execute(_id, params) {
        const toNumber = (value: unknown): number | null => {
          if (value === undefined || value === null || value === "") return null;
          const parsed = Number(value);
          return Number.isFinite(parsed) ? parsed : null;
        };
        const itemId = toNumber(params.itemId);
        const x = toNumber(params.x);
        const y = toNumber(params.y);
        const z = toNumber(params.z);
        let target: InteractTarget;
        if (itemId !== null) target = { kind: "item", itemId: Math.round(itemId) };
        else if (x !== null && y !== null) target = z !== null ? { kind: "world", x: Math.floor(x), y: Math.floor(y), z: Math.round(z) } : { kind: "world", x: Math.floor(x), y: Math.floor(y) };
        else return text({ ok: false, error: "target_required", message: "要么给 itemId（一件物品），要么给 x 和 y（一格地面）" });
        try {
          const reply = await bridge.interactOptions({ target, maxDepth: 4, includeUnavailable: true });
          const view = listOptions(reply.options, { includeFed: true });
          return text({
            ok: true,
            target,
            count: view.options.length,
            options: view.options.map(({ leaf: _leaf, ...entry }) => entry),
            ...(view.skippedInteractive > 0 ? { skippedNeedingMouseOrKeyboard: view.skippedInteractive } : {}),
            ...(view.truncated ? { truncated: true } : {}),
            ...(view.options.length === 0 ? { note: "游戏菜单里没有能直接做的事" } : {}),
          });
        } catch (error) {
          if (error instanceof BridgeError && error.kind === "http") return text({ ok: false, error: error.code ?? "http_error", message: error.message.replace(/^\/[\w/]+: /, "") });
          throw error;
        }
      },
    }),
    defineTool({
      name: "list_craft_recipes",
      label: "What can be crafted",
      description:
        "查当前手头和身边材料够做的 B42 制作配方（已学会的）。只读，不动角色。每条有 name（交给计划用）、displayName（游戏里的中文名）、category、timeTicks（耗时，游戏刻）、needs（要什么材料/工具）、makes（做出什么）。想做哪个，就在计划里写一步 craft：recipe 填 name，label 填 displayName；材料有多种可选时可以用 keyItemId 指定先用哪件。scope 默认 canPerform（现在就能做的），available 会把差一点的也列出来。",
      parameters: Type.Object({
        scope: Type.Optional(Type.Union([Type.Literal("canPerform"), Type.Literal("available")])),
        limit: Type.Optional(numberish),
      }),
      async execute(_id, params) {
        const limit = Number(params.limit);
        try {
          const reply = await bridge.craftRecipes(params.scope ?? "canPerform", Number.isFinite(limit) && limit > 0 ? limit : 20);
          return text({ ok: true, scope: reply.scope, count: reply.count, canPerformNow: reply.canPerform, ...(reply.truncated ? { truncated: true } : {}), recipes: listRecipes(reply.recipes) });
        } catch (error) {
          if (error instanceof BridgeError && error.kind === "http") return text({ ok: false, error: error.code ?? "http_error", message: error.message.replace(/^\/[\w/]+: /, "") });
          throw error;
        }
      },
    }),
    defineTool({
      name: "inspect_surroundings",
      label: "Look around",
      description: "扩大半径再看一圈：周边民宅（里面几只僵尸、几扇门没锁、几扇窗可翻）、容器与里面的物品编号、门窗 key、床、电视。只读，不动角色。",
      parameters: Type.Object({ radius: Type.Optional(Type.Number({ description: "看多远（米），默认 18，最大 24" })) }),
      async execute(_id, params) {
        return text(await engine.inspectSurroundings(params.radius));
      },
    }),
    defineTool({
      name: "get_world_snapshot",
      label: "World snapshot",
      description: "读取此刻的现场：角色位置/状态/负重/受伤、背包物品、6格内的容器及内容、6格内的门窗、当前任务。凡是要说背包或容器里有什么，先调它。",
      parameters: Type.Object({}),
      async execute() {
        return text(await engine.worldSnapshot());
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
