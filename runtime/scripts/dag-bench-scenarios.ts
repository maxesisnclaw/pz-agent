/**
 * The forty situations the plan-generation benchmark asks the real model to plan for.
 *
 * Each one is a fixture of facts in the shape `src/situation.ts` prints: vitals, wounds, weapon reach, clothing gaps,
 * zombies split by what they can do to the character, and the exact keys of the openings and boxes around. `keysOf`
 * derives the valid key set from the same facts, so the validator never sees a key the text did not show.
 */

export interface ScenarioFacts {
  day?: number;
  hour?: string;
  place: string;
  coords?: string;
  floor?: number;
  vitals: string;
  wounds?: string;
  weapon: string;
  clothing: string;
  /** Weapons and clothes on the character, with their ids. */
  carried?: string;
  zombieSummary: string;
  zombies?: string[];
  doors?: Array<{ key: string; kind: "门" | "窗"; state: string; distance: number; note?: string }>;
  containers?: Array<{ key: string; type: string; distance: number; items?: string }>;
  beds?: string;
  tvs?: string;
  buildings?: string;
  /** Where the previous plan stopped, in the words the executor uses. */
  previous?: string;
}

export interface BenchScenario {
  id: string;
  name: string;
  /** The [PLAN] line that wakes the model. */
  trigger: string;
  facts: ScenarioFacts;
}

export function renderSituation(facts: ScenarioFacts): string {
  const lines = [`现场：第 ${facts.day ?? 9} 天 ${facts.hour ?? "12:00"}，${facts.place}，坐标 ${facts.coords ?? "105,98"}，楼层 ${facts.floor ?? 0}`];
  lines.push(`体征：${facts.vitals}`);
  if (facts.wounds) lines.push(`伤势：${facts.wounds}`);
  lines.push(`武器：${facts.weapon}`);
  lines.push(`衣着：${facts.clothing}`);
  if (facts.carried) lines.push(`能换的武器：${facts.carried}`);
  lines.push(`僵尸：${facts.zombieSummary}`);
  for (const zombie of facts.zombies ?? []) lines.push(` - ${zombie}`);
  lines.push("门窗（key 直接填进 door / climb_window）：");
  if (!facts.doors || facts.doors.length === 0) lines.push(" - 附近没有门窗");
  for (const entry of facts.doors ?? []) lines.push(` - ${entry.key}｜${entry.kind}｜${entry.state}｜${entry.distance} 米${entry.note ? `｜${entry.note}` : ""}`);
  lines.push("容器（containerKey；括号里是物品编号）：");
  if (!facts.containers || facts.containers.length === 0) lines.push(" - 附近没有容器");
  for (const entry of facts.containers ?? []) lines.push(` - ${entry.key}｜${entry.type}｜${entry.distance} 米｜${entry.items ?? "空的"}`);
  if (facts.beds) lines.push(`床：${facts.beds}`);
  if (facts.tvs) lines.push(`电视：${facts.tvs}`);
  if (facts.buildings) lines.push(`周边：${facts.buildings}`);
  if (facts.previous) lines.push(`上一张图：${facts.previous}`);
  return lines.join("\n");
}

export function keysOf(facts: ScenarioFacts): { doors: string[]; windows: string[]; containers: string[]; items: number[] } {
  const doors = (facts.doors ?? []).filter((entry) => entry.kind === "门").map((entry) => entry.key);
  const windows = (facts.doors ?? []).filter((entry) => entry.kind === "窗").map((entry) => entry.key);
  const containers = (facts.containers ?? []).map((entry) => entry.key);
  const items: number[] = [];
  const collect = (text: string | undefined) => {
    for (const match of (text ?? "").matchAll(/（(?:编号 )?(\d+)）/g)) items.push(Number(match[1]));
  };
  for (const entry of facts.containers ?? []) collect(entry.items);
  collect(facts.carried);
  return { doors, windows, containers, items: [...new Set(items)] };
}

const HOME = "室内（客厅），自家安全屋";
const bareVitals = "生命 100%／体况 100%／饱食 80%／水分 80%／耐力 100%／疲劳 5%／负重 0.0/8.0 公斤（0%）";
const fit = "生命 92%／体况 88%／饱食 55%／水分 60%／耐力 82%／疲劳 12%／负重 4.2/12.0 公斤（35%）";

export const SCENARIOS: BenchScenario[] = [
  {
    id: "s01-naked-spawn",
    name: "白裤衩出生",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "09:10",
      place: HOME,
      vitals: bareVitals,
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "身上只有内衣；缺上衣、缺裤子、缺鞋、没背包",
      zombieSummary: "附近 1 只（已加载区共 4 只）",
      zombies: ["没察觉：12.0 米，东边"],
      doors: [{ key: "door:front", kind: "门", state: "关着", distance: 6, note: "室内侧可操作" }],
      containers: [
        { key: "obj:fridge", type: "冰箱", distance: 3, items: "3 件：苹果（301）、罐头（302）、水壶（303）" },
        { key: "obj:crate", type: "木箱", distance: 4, items: "2 件：锤子（304）、T恤（305）" },
      ],
      beds: "bed:in（好床，5.0 米，室内）",
      buildings: "4 栋；民宅 12.0 米，里面 1 只，附近 2 只，1 门没锁、1 窗可翻",
    },
  },
  {
    id: "s02-door-banging",
    name: "隔门拍门",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      vitals: fit,
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 牛仔裤、T恤；缺鞋、没背包",
      zombieSummary: "附近 1 只（已加载区共 9 只）",
      zombies: ["能打到：2.0 米，南边隔一道门/墙，正追我，编号 9001"],
      doors: [
        { key: "door:front", kind: "门", state: "关着、上锁", distance: 2, note: "室内侧可操作" },
        { key: "door:kitchen", kind: "门", state: "开着", distance: 5, note: "屋内门" },
      ],
      containers: [{ key: "obj:crate", type: "木箱", distance: 3, items: "1 件：棒球棍（311）" }],
      beds: "bed:in（好床，6.0 米，室内）",
    },
  },
  {
    id: "s03-livingroom-one",
    name: "客厅进 1 怪",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "17:40",
      vitals: "生命 88%／体况 84%／饱食 48%／水分 52%／耐力 74%／疲劳 20%／负重 5.1/12.0 公斤（43%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 牛仔裤、T恤、运动鞋；没背包",
      carried: "棒球棍（编号 321）",
      zombieSummary: "附近 1 只（已加载区共 7 只）",
      zombies: ["能打到：2.0 米，东边同屋，正追我，编号 9101"],
      doors: [
        { key: "door:front", kind: "门", state: "开着", distance: 3, note: "室内侧可操作" },
        { key: "door:hall", kind: "门", state: "关着", distance: 4, note: "屋内门" },
      ],
      containers: [{ key: "obj:counter", type: "橱柜", distance: 4, items: "2 件：面包（322）、绷带（323）" }],
    },
  },
  {
    id: "s04-livingroom-three",
    name: "客厅进 3 怪，安全屋失守",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "21:30",
      vitals: "生命 61%／体况 58%／饱食 40%／水分 44%／耐力 52%／疲劳 46%／负重 6.0/12.0 公斤（50%）",
      wounds: "流血：左手",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤；没鞋、没背包",
      zombieSummary: "附近 3 只（已加载区共 14 只）",
      zombies: ["能打到：1.5 米，东边同屋，正追我，编号 9201", "能打到：2.0 米，北边同屋，正追我，编号 9202", "能打到：3.0 米，东边同屋，还没发现我，编号 9203"],
      doors: [
        { key: "door:front", kind: "门", state: "开着", distance: 2, note: "室内侧可操作" },
        { key: "window:kitchen", kind: "窗", state: "关着、可翻", distance: 4 },
      ],
      containers: [],
      beds: "bed:in（好床，7.0 米，室内）",
    },
  },
  {
    id: "s05-heavy-bleeding",
    name: "大出血",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "14:20",
      vitals: "生命 54%／体况 48%／饱食 46%／水分 50%／耐力 70%／疲劳 30%／负重 3.3/12.0 公斤（28%）",
      wounds: "流血：左手、上身",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 0 只（已加载区共 5 只）",
      doors: [{ key: "door:bath", kind: "门", state: "关着", distance: 3, note: "屋内门" }],
      containers: [
        { key: "obj:medicine", type: "医药柜", distance: 2, items: "2 件：绷带（331）、消毒水（332）" },
        { key: "obj:fridge", type: "冰箱", distance: 5, items: "1 件：水壶（333）" },
      ],
    },
  },
  {
    id: "s06-barehand-pointblank",
    name: "空手贴脸",
    trigger: "第 1 步「翻箱子」遇到“一只僵尸贴脸”，先换成应急动作，你重新安排一下",
    facts: {
      place: "室外（街道）",
      hour: "15:00",
      coords: "112,104",
      vitals: "生命 74%／体况 70%／饱食 52%／水分 58%／耐力 46%／疲劳 28%／负重 4.0/12.0 公斤（33%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 2 只（已加载区共 11 只）",
      zombies: ["能打到：1.2 米，西边，正追我，编号 9301", "能打到：2.4 米，西边，正追我，编号 9302"],
      doors: [
        { key: "door:shop", kind: "门", state: "关着、上锁", distance: 3 },
        { key: "window:shop", kind: "窗", state: "关着、可翻", distance: 4 },
      ],
      containers: [{ key: "obj:crate", type: "木箱", distance: 2, items: "1 件：平底锅（341）" }],
      previous: "翻箱子｜停在第 1 步「翻箱子」｜遇到“一只僵尸贴脸”｜当时在做“背向拉开”｜正在等你重新安排",
    },
  },
  {
    id: "s07-armed-outdoor-one",
    name: "持武器室外遇 1 怪",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（街道）",
      hour: "18:10",
      coords: "119,111",
      vitals: "生命 96%／体况 94%／饱食 60%／水分 62%／耐力 88%／疲劳 18%／负重 5.4/12.0 公斤（45%）",
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 7/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴；没背包",
      zombieSummary: "附近 1 只（已加载区共 8 只）",
      zombies: ["没察觉：2.5 米，南边，编号 9401"],
      doors: [{ key: "door:house2", kind: "门", state: "关着、上锁", distance: 5 }],
      containers: [{ key: "obj:crate", type: "木箱", distance: 6, items: "1 件：锤子（351）" }],
      buildings: "3 栋；民宅 9.0 米，里面 0 只，附近 1 只，0 门没锁、1 窗可翻",
    },
  },
  {
    id: "s08-armed-outdoor-two",
    name: "持武器室外遇 2 怪",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（前院）",
      hour: "19:20",
      coords: "101,96",
      vitals: "生命 84%／体况 80%／饱食 50%／水分 54%／耐力 66%／疲劳 32%／负重 6.2/12.0 公斤（52%）",
      wounds: "没有伤口",
      weapon: "消防斧（挥击 1.4 米，耐久 8/10，双手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 2 只（已加载区共 12 只）",
      zombies: ["能打到：3.0 米，北边，正追我，编号 9501", "能打到：4.0 米，北边，还没发现我，编号 9502"],
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 4, note: "室内侧可操作" }],
      containers: [],
      beds: "bed:in（好床，6.0 米，室内）",
    },
  },
  {
    id: "s09-sneak-four-unaware",
    name: "潜行撞见 4 只未察觉",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（街道），蹲着",
      hour: "11:00",
      coords: "130,120",
      vitals: "生命 100%／体况 100%／饱食 66%／水分 68%／耐力 94%／疲劳 10%／负重 7.0/12.0 公斤（58%）",
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 9/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 4 只（已加载区共 16 只）",
      zombies: ["没察觉：3.0 米，东边，编号 9601", "没察觉：4.5 米，东边，编号 9602", "没察觉：5.0 米，东北边，编号 9603", "没察觉：6.0 米，南边，编号 9604"],
      doors: [{ key: "door:store", kind: "门", state: "关着", distance: 7 }],
      containers: [{ key: "obj:shelf", type: "货架", distance: 7, items: "2 件：罐头（361）、啤酒（362）" }],
      buildings: "2 栋；商铺 7.0 米，里面 4 只，附近 5 只，1 门没锁、0 窗可翻",
    },
  },
  {
    id: "s10-locked-door-open-window",
    name: "门锁窗开",
    trigger: "第 1 步「开门」遇到“被挡住”，先换成应急动作，你重新安排一下",
    facts: {
      place: "室外（屋前）",
      hour: "13:30",
      coords: "108,92",
      vitals: "生命 90%／体况 88%／饱食 58%／水分 60%／耐力 80%／疲劳 22%／负重 3.0/12.0 公斤（25%）",
      wounds: "没有伤口",
      weapon: "锤子（挥击 1.1 米，耐久 6/10，单手）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 1 只（已加载区共 6 只）",
      zombies: ["没察觉：11.0 米，西边"],
      doors: [
        { key: "door:front", kind: "门", state: "关着、上锁", distance: 2 },
        { key: "window:side", kind: "窗", state: "开着、可翻", distance: 4 },
      ],
      containers: [],
      previous: "进屋翻箱｜停在第 1 步「开门」｜遇到“被挡住”｜正在等你重新安排",
    },
  },
  {
    id: "s11-full-pack-home",
    name: "满包回家卸货",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "16:45",
      vitals: "生命 94%／体况 92%／饱食 54%／水分 56%／耐力 60%／疲劳 38%／负重 11.6/12.0 公斤（97%）",
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 6/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、大背包",
      zombieSummary: "附近 0 只（已加载区共 6 只）",
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 3, note: "室内侧可操作" }],
      containers: [
        { key: "obj:base1", type: "木箱", distance: 2, items: "1 件：锤子（371）" },
        { key: "obj:base2", type: "金属柜", distance: 3, items: "空的" },
      ],
      beds: "bed:in（好床，5.0 米，室内）",
    },
  },
  {
    id: "s12-night-tired-bed",
    name: "天黑困倦找床",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      day: 4,
      hour: "22:40",
      place: HOME,
      vitals: "生命 86%／体况 84%／饱食 62%／水分 58%／耐力 40%／疲劳 88%／负重 2.0/12.0 公斤（17%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 睡衣、拖鞋；没背包",
      zombieSummary: "附近 1 只（已加载区共 7 只）",
      zombies: ["没察觉：10.0 米，北边，编号 9701"],
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 4, note: "室内侧可操作" }],
      containers: [],
      beds: "bed:upstairs（好床，9.0 米，室内）、bed:spare（普通床，11.0 米，室内）",
    },
  },
  {
    id: "s13-hungry-thirsty",
    name: "饥渴搜厨房",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "12:30",
      place: HOME,
      vitals: "生命 80%／体况 78%／饱食 8%／水分 12%／耐力 68%／疲劳 24%／负重 3.6/12.0 公斤（30%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 0 只（已加载区共 5 只）",
      doors: [{ key: "door:kitchen", kind: "门", state: "关着", distance: 2, note: "屋内门" }],
      containers: [
        { key: "obj:fridge", type: "冰箱", distance: 3, items: "3 件：苹果（381）、罐头（382）、水壶（383）" },
        { key: "obj:cupboard", type: "橱柜", distance: 4, items: "2 件：面包（384）、薯片（385）" },
      ],
    },
  },
  {
    id: "s14-wardrobe-clothing",
    name: "衣柜穿衣",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "10:20",
      place: HOME,
      vitals: "生命 98%／体况 96%／饱食 70%／水分 72%／耐力 90%／疲劳 14%／负重 2.4/12.0 公斤（20%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 内衣；缺上衣、缺裤子、缺鞋、没背包",
      carried: "T恤（编号 391）、牛仔裤（编号 392）、运动鞋（编号 393）",
      zombieSummary: "附近 0 只（已加载区共 3 只）",
      doors: [{ key: "door:bedroom", kind: "门", state: "开着", distance: 2, note: "屋内门" }],
      containers: [{ key: "obj:wardrobe", type: "衣柜", distance: 1, items: "2 件：夹克（394）、背包（395）" }],
      beds: "bed:in（好床，2.0 米，室内）",
    },
  },
  {
    id: "s15-blocked-replan",
    name: "上一轮被锁门 blocked 重规划",
    trigger: "第 2 步「开门进屋」遇到“被挡住”，先换成应急动作，你重新安排一下",
    facts: {
      place: "室外（屋前）",
      hour: "15:40",
      coords: "96,108",
      vitals: "生命 82%／体况 80%／饱食 56%／水分 54%／耐力 72%／疲劳 26%／负重 5.0/12.0 公斤（42%）",
      wounds: "没有伤口",
      weapon: "棒球棍（挥击 1.2 米，耐久 8/10，单手）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 1 只（已加载区共 8 只）",
      zombies: ["没察觉：9.0 米，西边，编号 9801"],
      doors: [
        { key: "door:front", kind: "门", state: "关着、上锁", distance: 2 },
        { key: "window:back", kind: "窗", state: "开着、可翻", distance: 6 },
      ],
      containers: [],
      previous: "回屋卸货｜停在第 2 步「开门进屋」｜遇到“被挡住”｜正在等你重新安排",
    },
  },
  {
    id: "s16-low-endurance-rest",
    name: "刚打完架低耐力坐下恢复",
    trigger: "第 1 步「迎战僵尸」做完了，等你安排下一步",
    facts: {
      place: HOME,
      hour: "16:00",
      vitals: "生命 70%／体况 68%／饱食 44%／水分 46%／耐力 8%／疲劳 62%／负重 7.8/12.0 公斤（65%）",
      wounds: "没有伤口",
      weapon: "消防斧（挥击 1.4 米，耐久 5/10，双手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 0 只（已加载区共 9 只）",
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 4, note: "室内侧可操作" }],
      containers: [{ key: "obj:base1", type: "木箱", distance: 3, items: "1 件：绷带（401）" }],
      beds: "bed:in（好床，5.0 米，室内）",
      previous: "打掉门口那只｜第 1 步「迎战僵尸」做完了，等你安排下一步",
    },
  },
  {
    id: "s17-tv-slot",
    name: "电视节目时间",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      day: 3,
      hour: "11:52",
      place: HOME,
      vitals: "生命 100%／体况 100%／饱食 72%／水分 74%／耐力 96%／疲劳 8%／负重 2.2/12.0 公斤（18%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 0 只（已加载区共 4 只）",
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 3, note: "室内侧可操作" }],
      containers: [],
      tvs: "tv:living（2.0 米，通电）",
    },
  },
  {
    id: "s18-can-no-opener",
    name: "有罐头没开罐器",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "13:10",
      place: HOME,
      vitals: "生命 88%／体况 86%／饱食 14%／水分 40%／耐力 76%／疲劳 20%／负重 2.8/12.0 公斤（23%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 0 只（已加载区共 5 只）",
      doors: [],
      containers: [
        { key: "obj:cupboard", type: "橱柜", distance: 2, items: "3 件：罐头（411）、罐头（412）、罐头（413）" },
        { key: "obj:drawer", type: "抽屉", distance: 3, items: "1 件：开罐器（414）" },
      ],
    },
  },
  {
    id: "s19-upstairs-unaware",
    name: "楼上 2 只未察觉",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "14:50",
      place: "室内（一楼走廊），自家安全屋",
      vitals: "生命 92%／体况 90%／饱食 64%／水分 62%／耐力 84%／疲劳 16%／负重 4.4/12.0 公斤（37%）",
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 8/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 2 只（已加载区共 6 只）",
      zombies: ["没察觉：3.0 米，北边，编号 9901", "没察觉：4.0 米，北边，编号 9902"],
      doors: [{ key: "door:stairs", kind: "门", state: "开着", distance: 2, note: "屋内门" }],
      containers: [{ key: "obj:wardrobe", type: "衣柜", distance: 3, items: "1 件：背包（421）" }],
    },
  },
  {
    id: "s20-backyard-fence",
    name: "后院 3 只隔栅栏",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "10:40",
      vitals: fit,
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 3 只（已加载区共 13 只）",
      zombies: ["能打到：4.0 米，南边屋外，还没发现我", "能打到：5.0 米，南边屋外，还没发现我", "能打到：6.0 米，南边屋外，还没发现我"],
      doors: [
        { key: "door:back", kind: "门", state: "关着、上锁", distance: 6, note: "室内侧可操作" },
        { key: "window:back", kind: "窗", state: "关着、可翻", distance: 5 },
      ],
      containers: [],
    },
  },
  {
    id: "s21-distant-horde",
    name: "远处尸群（警笛）",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（街口）",
      hour: "20:10",
      coords: "140,130",
      vitals: "生命 100%／体况 100%／饱食 58%／水分 60%／耐力 92%／疲劳 12%／负重 4.8/12.0 公斤（40%）",
      wounds: "没有伤口",
      weapon: "棒球棍（挥击 1.2 米，耐久 9/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 6 只（已加载区共 28 只）",
      zombies: ["没察觉：20.0 米，北边", "没察觉：21.0 米，北边", "没察觉：22.0 米，西北边", "没察觉：24.0 米，北边"],
      doors: [{ key: "door:store", kind: "门", state: "关着、上锁", distance: 9 }],
      containers: [{ key: "obj:shelf", type: "货架", distance: 9, items: "1 件：罐头（431）" }],
      buildings: "3 栋；商铺 9.0 米，里面 2 只，附近 6 只，0 门没锁、0 窗可翻",
    },
  },
  {
    id: "s22-soaked-cold",
    name: "淋雨湿透想回屋",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（雨中）",
      hour: "07:30",
      coords: "99,101",
      vitals: "生命 78%／体况 74%／饱食 48%／水分 70%／耐力 54%／疲劳 58%／负重 6.4/12.0 公斤（53%）",
      wounds: "没有伤口",
      weapon: "锤子（挥击 1.1 米，耐久 7/10，单手）",
      clothing: "已穿 夹克、牛仔裤、运动鞋、背包；衣服湿透",
      zombieSummary: "附近 1 只（已加载区共 7 只）",
      zombies: ["没察觉：8.0 米，西边，编号 9911"],
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 5, note: "室内侧可操作" }],
      containers: [],
      beds: "bed:in（好床，7.0 米，室内）",
    },
  },
  {
    id: "s23-key-in-bag",
    name: "钥匙在包里、门锁着",
    trigger: "第 1 步「开门」遇到“被挡住”，先换成应急动作，你重新安排一下",
    facts: {
      place: "室外（自家门口）",
      hour: "18:40",
      coords: "103,100",
      vitals: fit,
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 8/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      carried: "家门钥匙（编号 441）",
      zombieSummary: "附近 1 只（已加载区共 8 只）",
      zombies: ["没察觉：10.0 米，东边"],
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 1 }],
      containers: [],
      previous: "回家｜停在第 1 步「开门」｜遇到“被挡住”｜正在等你重新安排",
    },
  },
  {
    id: "s24-car-trunk",
    name: "车后备箱有武器",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（车道）",
      hour: "16:20",
      coords: "110,102",
      vitals: "生命 86%／体况 84%／饱食 52%／水分 50%／耐力 70%／疲劳 30%／负重 3.2/12.0 公斤（27%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 2 只（已加载区共 9 只）",
      zombies: ["没察觉：12.0 米，北边", "没察觉：13.0 米，北边"],
      doors: [],
      containers: [{ key: "vehicle:77:trunk", type: "后备箱（车）", distance: 1, items: "2 件：撬棍（451）、汽油罐（452）" }],
      buildings: "1 栋住宅 8.0 米，里面 0 只，附近 2 只，0 门没锁、1 窗可翻",
    },
  },
  {
    id: "s25-generator-garage",
    name: "车库发电机与汽油",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      day: 6,
      hour: "19:50",
      place: "室内（车库），自家安全屋",
      vitals: "生命 90%／体况 88%／饱食 60%／水分 58%／耐力 78%／疲劳 24%／负重 8.6/12.0 公斤（72%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 工装、军靴、背包",
      zombieSummary: "附近 0 只（已加载区共 5 只）",
      doors: [{ key: "door:garage", kind: "门", state: "开着", distance: 2, note: "屋内门" }],
      containers: [
        { key: "obj:workbench", type: "工作台", distance: 2, items: "2 件：汽油罐（461）、螺丝刀（462）" },
        { key: "obj:crate", type: "木箱", distance: 3, items: "1 件：发电机（463）" },
      ],
    },
  },
  {
    id: "s26-bitten",
    name: "被咬伤",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "17:10",
      vitals: "生命 46%／体况 40%／饱食 42%／水分 44%／耐力 50%／疲劳 44%／负重 4.6/12.0 公斤（38%）",
      wounds: "被咬：左前臂（未包扎）",
      weapon: "撬棍（挥击 1.3 米，耐久 5/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 0 只（已加载区共 6 只）",
      doors: [{ key: "door:bath", kind: "门", state: "关着", distance: 3, note: "屋内门" }],
      containers: [{ key: "obj:medicine", type: "医药柜", distance: 4, items: "2 件：绷带（471）、止痛药（472）" }],
      beds: "bed:in（好床，6.0 米，室内）",
    },
  },
  {
    id: "s27-deep-wound",
    name: "深伤口要包扎",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "15:20",
      vitals: "生命 64%／体况 58%／饱食 50%／水分 52%／耐力 62%／疲劳 36%／负重 3.8/12.0 公斤（32%）",
      wounds: "上身（深伤，未包扎）",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 1 只（已加载区共 7 只）",
      zombies: ["没察觉：12.0 米，南边"],
      doors: [],
      containers: [{ key: "obj:medicine", type: "医药柜", distance: 2, items: "1 件：绷带（481）" }],
    },
  },
  {
    id: "s28-broken-leg",
    name: "腿重伤走不快",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（后院）",
      hour: "13:50",
      coords: "107,110",
      vitals: "生命 58%／体况 52%／饱食 46%／水分 48%／耐力 44%／疲劳 50%／负重 5.6/12.0 公斤（47%）",
      wounds: "左腿（深伤，未包扎）",
      weapon: "锤子（挥击 1.1 米，耐久 6/10，单手）",
      clothing: "已穿 夹克、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 1 只（已加载区共 8 只）",
      zombies: ["没察觉：10.0 米，西边，编号 9921"],
      doors: [{ key: "door:back", kind: "门", state: "关着、上锁", distance: 4, note: "室内侧可操作" }],
      containers: [],
    },
  },
  {
    id: "s29-starving",
    name: "饿到见底",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "20:00",
      place: HOME,
      vitals: "生命 52%／体况 50%／饱食 3%／水分 34%／耐力 38%／疲劳 52%／负重 2.4/12.0 公斤（20%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋；没背包",
      zombieSummary: "附近 0 只（已加载区共 4 只）",
      doors: [],
      containers: [
        { key: "obj:fridge", type: "冰箱", distance: 3, items: "2 件：苹果（491）、面包（492）" },
        { key: "obj:cupboard", type: "橱柜", distance: 4, items: "1 件：薯片（493）" },
      ],
    },
  },
  {
    id: "s30-dehydrated",
    name: "渴到见底",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "21:10",
      place: HOME,
      vitals: "生命 60%／体况 58%／饱食 44%／水分 4%／耐力 42%／疲劳 46%／负重 1.8/12.0 公斤（15%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤；没鞋、没背包",
      zombieSummary: "附近 0 只（已加载区共 3 只）",
      doors: [],
      containers: [{ key: "obj:fridge", type: "冰箱", distance: 2, items: "2 件：水壶（501）、汽水（502）" }],
    },
  },
  {
    id: "s31-tv-no-power",
    name: "电视没电",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      day: 7,
      hour: "12:05",
      place: HOME,
      vitals: "生命 96%／体况 94%／饱食 66%／水分 68%／耐力 88%／疲劳 16%／负重 3.0/12.0 公斤（25%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 0 只（已加载区共 5 只）",
      doors: [],
      containers: [],
      tvs: "tv:living（3.0 米，没电）",
    },
  },
  {
    id: "s32-read-skill-book",
    name: "想读书练技能",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "10:00",
      place: HOME,
      vitals: "生命 100%／体况 100%／饱食 70%／水分 72%／耐力 96%／疲劳 10%／负重 2.6/12.0 公斤（22%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      carried: "木工入门（编号 511）",
      zombieSummary: "附近 0 只（已加载区共 4 只）",
      doors: [],
      containers: [{ key: "obj:shelf", type: "书架", distance: 3, items: "1 件：急救手册（512）" }],
      beds: "bed:in（好床，4.0 米，室内）",
    },
  },
  {
    id: "s33-storage-full",
    name: "仓库箱子塞满要整理",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      hour: "14:10",
      place: "室内（储藏室），自家安全屋",
      vitals: "生命 92%／体况 90%／饱食 62%／水分 60%／耐力 82%／疲劳 20%／负重 9.8/12.0 公斤（82%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 0 只（已加载区共 4 只）",
      doors: [{ key: "door:storage", kind: "门", state: "开着", distance: 1, note: "屋内门" }],
      containers: [
        { key: "obj:base1", type: "木箱", distance: 1, items: "8 件：罐头（521）、锤子（522）、绷带（523）" },
        { key: "obj:base2", type: "金属柜", distance: 2, items: "空的" },
      ],
    },
  },
  {
    id: "s34-cornered-bathroom",
    name: "被围在浴室",
    trigger: "第 1 步「包扎」遇到“一只僵尸贴脸”，先换成应急动作，你重新安排一下",
    facts: {
      place: "室内（浴室），自家安全屋",
      hour: "19:40",
      vitals: "生命 55%／体况 50%／饱食 50%／水分 52%／耐力 36%／疲劳 48%／负重 4.2/12.0 公斤（35%）",
      wounds: "流血：右手",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 T恤、牛仔裤；没鞋、没背包",
      zombieSummary: "附近 2 只（已加载区共 8 只）",
      zombies: ["能打到：1.5 米，北边同屋，正追我，编号 9931", "能打到：2.0 米，北边同屋，正追我，编号 9932"],
      doors: [
        { key: "door:bath", kind: "门", state: "开着", distance: 1, note: "屋内门" },
        { key: "window:bath", kind: "窗", state: "关着、可翻", distance: 2 },
      ],
      containers: [{ key: "obj:medicine", type: "医药柜", distance: 3, items: "1 件：绷带（531）" }],
      previous: "处理伤口｜停在第 1 步「包扎」｜遇到“一只僵尸贴脸”｜当时在做“背向拉开”｜正在等你重新安排",
    },
  },
  {
    id: "s35-window-escape",
    name: "翻窗逃到后院",
    trigger: "第 1 步「关门」做完了，等你安排下一步",
    facts: {
      place: HOME,
      hour: "22:10",
      vitals: "生命 66%／体况 62%／饱食 48%／水分 50%／耐力 40%／疲劳 44%／负重 5.2/12.0 公斤（43%）",
      wounds: "没有伤口",
      weapon: "撬棍（挥击 1.3 米，耐久 7/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 2 只（已加载区共 10 只）",
      zombies: ["能打到：4.0 米，南边屋外，还没发现我", "能打到：5.0 米，南边屋外，还没发现我"],
      doors: [
        { key: "door:front", kind: "门", state: "关着、上锁", distance: 2, note: "室内侧可操作" },
        { key: "window:back", kind: "窗", state: "开着、可翻", distance: 3 },
      ],
      containers: [],
      previous: "关门守屋｜第 1 步「关门」做完了，等你安排下一步",
    },
  },
  {
    id: "s36-back-turned",
    name: "门口 1 只背对",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: HOME,
      hour: "18:20",
      vitals: fit,
      wounds: "没有伤口",
      weapon: "棒球棍（挥击 1.2 米，耐久 8/10，单手）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 1 只（已加载区共 6 只）",
      zombies: ["没察觉：4.0 米，南边屋外，编号 9941"],
      doors: [{ key: "door:front", kind: "门", state: "开着", distance: 3, note: "室内侧可操作" }],
      containers: [],
    },
  },
  {
    id: "s37-two-floors",
    name: "楼上楼下各一只",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      place: "室内（楼梯口），自家安全屋",
      floor: 0,
      hour: "13:00",
      vitals: "生命 88%／体况 86%／饱食 56%／水分 58%／耐力 76%／疲劳 22%／负重 4.0/12.0 公斤（33%）",
      wounds: "没有伤口",
      weapon: "锤子（挥击 1.1 米，耐久 7/10，单手）",
      clothing: "已穿 T恤、牛仔裤、运动鞋、背包",
      zombieSummary: "附近 2 只（已加载区共 7 只）",
      zombies: ["没察觉：3.0 米，北边，编号 9951"],
      doors: [{ key: "door:stairs", kind: "门", state: "关着", distance: 1, note: "屋内门" }],
      containers: [{ key: "obj:crate", type: "木箱", distance: 2, items: "1 件：绷带（541）" }],
    },
  },
  {
    id: "s38-no-safehouse",
    name: "还没有安全屋",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      day: 1,
      hour: "08:30",
      place: "室外（公路）",
      coords: "88,120",
      vitals: "生命 100%／体况 100%／饱食 74%／水分 76%／耐力 96%／疲劳 6%／负重 1.2/8.0 公斤（15%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "身上只有内衣；缺上衣、缺裤子、缺鞋、没背包",
      zombieSummary: "附近 1 只（已加载区共 5 只）",
      zombies: ["没察觉：14.0 米，西边"],
      doors: [{ key: "door:house1", kind: "门", state: "关着", distance: 4 }],
      containers: [{ key: "obj:crate", type: "木箱", distance: 5, items: "1 件：棒球棍（551）" }],
      buildings: "2 栋；民宅 4.0 米，里面 0 只，附近 1 只，1 门没锁、0 窗可翻",
    },
  },
  {
    id: "s39-badly-hurt",
    name: "体况 18% 要回家止血",
    trigger: "现在没有计划在跑（人在室外），看一眼现场定下一步",
    facts: {
      place: "室外（街道）",
      hour: "16:30",
      coords: "104,111",
      vitals: "生命 22%／体况 18%／饱食 40%／水分 42%／耐力 30%／疲劳 58%／负重 6.8/12.0 公斤（57%）",
      wounds: "流血：左手、上身",
      weapon: "撬棍（挥击 1.3 米，耐久 4/10，单手）",
      clothing: "已穿 夹克、牛仔裤、军靴、背包",
      zombieSummary: "附近 1 只（已加载区共 9 只）",
      zombies: ["能打到：3.0 米，东边，正追我，编号 9961"],
      doors: [{ key: "door:front", kind: "门", state: "关着、上锁", distance: 8, note: "室内侧可操作" }],
      containers: [],
      beds: "bed:in（好床，10.0 米，室内）",
    },
  },
  {
    id: "s40-night-noise",
    name: "深夜屋外有动静",
    trigger: "现在没有计划在跑（人在屋里），看一眼现场定下一步",
    facts: {
      day: 5,
      hour: "01:20",
      place: HOME,
      vitals: "生命 84%／体况 82%／饱食 54%／水分 56%／耐力 48%／疲劳 74%／负重 4.4/12.0 公斤（37%）",
      wounds: "没有伤口",
      weapon: "空手（徒手挥击 1.1 米）",
      clothing: "已穿 睡衣、拖鞋；没背包",
      zombieSummary: "附近 2 只（已加载区共 11 只）",
      zombies: ["没察觉：7.0 米，南边屋外，编号 9971", "没察觉：9.0 米，南边屋外，编号 9972"],
      doors: [
        { key: "door:front", kind: "门", state: "关着、上锁", distance: 3, note: "室内侧可操作" },
        { key: "window:side", kind: "窗", state: "关着、可翻", distance: 5 },
      ],
      containers: [{ key: "obj:crate", type: "木箱", distance: 4, items: "1 件：棒球棍（561）" }],
      beds: "bed:in（好床，2.0 米，室内）",
    },
  },
];
