// /standby: the opaque report screen. Plain module, no build step.
// Two states: a generation died (orange countdown to the next one) or the character is just away (no countdown).
import { TOKEN_KEY, clockOfIso, connectLive, countdownText, el, formatDuration, gameClockText, millionsText, moneyText, realClock, tokenFromLocation } from "./live.js";

/** The report says "drugs / tools / other" where the shift ledger says "medical / tool-weapon / misc". */
const CLASS_WORDS = { 医疗: "药品", 工具武器: "工具", 杂物: "其他" };

/** `游戏内 5 天 19 小时` from the game minutes the shift covered. */
export function gameSpanText(minutes) {
  const total = Math.max(0, Math.floor(Number.isFinite(minutes) ? minutes : 0));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  if (days > 0) return hours > 0 ? `游戏内 ${days} 天 ${hours} 小时` : `游戏内 ${days} 天`;
  return hours > 0 ? `游戏内 ${hours} 小时` : "游戏内不到 1 小时";
}

/**
 * What went into the boxes, joined with 、 on one line (the card never wraps it): up to four classes as they are, and
 * with more than four the three biggest plus `另有 Z`, so the line always adds up to the card's total.
 */
export function storedClassesText(stored) {
  const shown = stored.byClass.length <= 4 ? stored.byClass : stored.byClass.slice(0, 3);
  const parts = shown.map((entry) => `${CLASS_WORDS[entry.label] ?? entry.label} ${entry.count}`);
  if (shown.length < stored.byClass.length) parts.push(`另有 ${stored.total - shown.reduce((sum, entry) => sum + entry.count, 0)}`);
  return parts.join("、");
}

/** Whole seconds left on the respawn countdown, `receivedAt` being when the server said `remainingSec`. Null outside the dead state. */
export function countdownLeft(broadcast, now = new Date(), receivedAt = now) {
  const generation = broadcast.generation;
  if (broadcast.standby.kind !== "dead" || !generation || !Number.isFinite(generation.countdownRemainingSec)) return null;
  const endsLocal = Number(receivedAt) + generation.countdownRemainingSec * 1000;
  return Math.max(0, Math.ceil((endsLocal - Number(now)) / 1000));
}

/** Same numbers, same words on every card. */
export function standbyFacts(broadcast, now = new Date(), receivedAt = now) {
  const shift = broadcast.shift;
  const dead = broadcast.standby.kind === "dead";
  const evolution = broadcast.evolution ?? null;
  const cost = broadcast.cost24h ?? null;
  const generation = evolution?.generation ?? broadcast.generation?.generation ?? null;
  const first = !dead && (generation === null || generation <= 1);
  const kills = shift.kills;
  const other = Math.max(0, kills.total - kills.solo - kills.crowded);
  const left = countdownLeft(broadcast, now, receivedAt);
  const next = evolution?.nextGeneration ?? (generation === null ? null : generation + 1);
  const when = dead ? broadcast.death?.at : broadcast.shift.logout?.at;

  return {
    dead,
    title: broadcast.standby.title,
    name: broadcast.header.name || shift.lastKnown.name || "角色",
    real: when ? `${clockOfIso(when)} ${dead ? "阵亡" : "退服"}` : `现实 ${realClock(now)}`,
    game: gameClockText(shift.lastKnown.gameDay, shift.lastKnown.clock),
    countdown: left === null ? null : { seconds: left, text: countdownText(left), label: left > 0 ? `后自动开启第 ${next} 代` : `正在开启第 ${next} 代` },
    alive: { value: shift.startedAt ? formatDuration(shift.aliveMs) : "还没有开始", sub: shift.startedAt ? gameSpanText(shift.gameMinutesElapsed) : "角色还没有进入游戏" },
    kills: { value: String(kills.total), sub: [`击杀落单僵尸 ${kills.solo} 只`, `被围住时击杀 ${kills.crowded} 只${other > 0 ? `，其余 ${other} 只` : ""}`] },
    houses: { value: `搜空 ${shift.clearedHouses}` },
    stored: { value: `入库 ${shift.stored.total}`, sub: shift.stored.total > 0 ? storedClassesText(shift.stored) : "本代还没有入库" },
    cost: cost
      ? { value: moneyText(cost.symbol, cost.local), lines: [[`输入 ${millionsText(cost.inputM)}`, `输出 ${millionsText(cost.outputM)}`], [`缓存读 ${millionsText(cost.cacheReadM)}`, `缓存写 ${millionsText(cost.cacheWriteM)}`]] }
      : { value: "暂无统计", lines: null },
    evolutionTitle: generation === null ? "跨代进化" : dead && next !== null ? { head: `跨代进化 · 第 ${generation} 代`, tail: `第 ${next} 代` } : `跨代进化 · 第 ${generation} 代`,
    blocks: {
      champion: { title: "历代纪录（跑通打法）", text: evolution?.champion ?? null, empty: first ? "首代尚未产生纪录" : "暂无跑通的打法记录" },
      cause: { title: dead ? "本代死因与瓶颈" : "上代死因与瓶颈", text: evolution?.cause ?? null, empty: first ? "首代尚无死因与瓶颈记录" : "暂无死因与瓶颈记录" },
      adjust: { title: "条件调整", text: evolution?.adjustment ?? null, empty: first ? "首代尚未形成条件调整" : "暂无需要调整的条件" },
      next: dead
        ? { title: `第 ${next} 代新课题（未试打法）`, text: evolution?.nextExperiment ?? null, empty: "新课题还在筹备中" }
        : { title: `第 ${generation ?? 1} 代课题（进行中）`, text: evolution?.currentExperiment ?? null, empty: "本代暂未设定课题" },
    },
    recentTitle: dead ? "阵亡前行动摘要（最新在前）" : "退服前行动摘要（最新在前）",
    recent: newestFirst(broadcast.standby.recent).map((entry) => ({ time: clockOfIso(entry.at), text: entry.text })),
  };
}

/** The summary reads newest first by real time; lines with the same time keep the order the server gave them (stable sort). */
function newestFirst(lines) {
  const ms = (iso) => (Number.isNaN(Date.parse(iso)) ? 0 : Date.parse(iso));
  return [...lines].sort((a, b) => ms(b.at) - ms(a.at));
}

/** Only the countdown capsule; runs every second. */
export function tickCountdown(doc, broadcast, now = new Date(), receivedAt = now) {
  const left = countdownLeft(broadcast, now, receivedAt);
  const box = doc.getElementById("sb-count");
  box.hidden = left === null;
  if (left === null) return null;
  const next = (broadcast.evolution?.nextGeneration ?? broadcast.generation.generation + 1);
  doc.getElementById("sb-count-t").textContent = countdownText(left);
  doc.getElementById("sb-count-l").textContent = left > 0 ? `后自动开启第 ${next} 代` : `正在开启第 ${next} 代`;
  return left;
}

function renderBlock(doc, id, block) {
  const box = doc.getElementById(id);
  box.classList.toggle("empty", !block.text);
  box.querySelector(".bt").textContent = block.title;
  box.querySelector(".tx").textContent = block.text ?? block.empty;
}

export function renderStandby(doc, broadcast, now = new Date(), receivedAt = now) {
  const facts = standbyFacts(broadcast, now, receivedAt);
  const $ = (id) => doc.getElementById(id);
  $("standby-root").dataset.state = facts.dead ? "dead" : "away";
  $("sb-title").textContent = facts.title;
  $("sb-name").textContent = facts.name;
  $("sb-real").textContent = facts.real;
  $("sb-game").textContent = facts.game;
  tickCountdown(doc, broadcast, now, receivedAt);

  $("st-alive").textContent = facts.alive.value;
  $("st-alive-sub").textContent = facts.alive.sub;
  const unit = (id, value, word) => {
    const node = $(id);
    node.textContent = "";
    node.append(doc.createTextNode(value), el(doc, "small", "", word));
  };
  unit("st-kills", facts.kills.value, "只");
  unit("st-houses", facts.houses.value, "栋");
  unit("st-stored", facts.stored.value, "件");
  const lines = (id, rows) => {
    const node = $(id);
    node.textContent = "";
    for (const row of rows) node.append(el(doc, "span", "", row));
  };
  lines("st-kills-sub", facts.kills.sub);
  $("st-stored-sub").textContent = facts.stored.sub;
  $("st-cny").textContent = facts.cost.value;
  const costSub = $("st-cost-sub");
  costSub.textContent = "";
  if (facts.cost.lines) {
    for (const [first, second] of facts.cost.lines) {
      const row = el(doc, "span");
      const strong = first.startsWith("缓存读") ? "b" : "span";
      row.append(el(doc, strong, "", first), doc.createTextNode("　"), el(doc, "span", "", second));
      costSub.append(row);
    }
  } else {
    costSub.append(el(doc, "span", "", "还没有模型用量记录"));
  }

  const title = $("evo-title");
  title.textContent = "";
  if (typeof facts.evolutionTitle === "string") title.append(doc.createTextNode(facts.evolutionTitle));
  else title.append(doc.createTextNode(facts.evolutionTitle.head), el(doc, "span", "arrow", "→"), doc.createTextNode(facts.evolutionTitle.tail));
  renderBlock(doc, "evo-champion", facts.blocks.champion);
  renderBlock(doc, "evo-cause", facts.blocks.cause);
  renderBlock(doc, "evo-adjust", facts.blocks.adjust);
  renderBlock(doc, "evo-next", facts.blocks.next);

  $("recent-title").textContent = facts.recentTitle;
  const recent = $("recent-list");
  recent.textContent = "";
  if (facts.recent.length === 0) recent.append(el(doc, "li", "empty", "暂无行动记录"));
  facts.recent.forEach((row, index) => {
    const item = el(doc, "li", index === 0 ? "last" : "");
    item.append(el(doc, "time", "", row.time), el(doc, "span", "what", row.text));
    recent.append(item);
  });
  return facts;
}

function start() {
  const note = document.getElementById("sb-note");
  const token = tokenFromLocation(location.search, localStorage.getItem(TOKEN_KEY) || "");
  let last = null;
  let receivedAt = 0;
  const paint = () => {
    if (last) renderStandby(document, last, new Date(), receivedAt);
  };
  connectLive({
    token,
    onStatus: (data) => {
      note.hidden = true;
      last = data.broadcast;
      receivedAt = Date.now(); // every news item re-calibrates the countdown against the server's own remaining seconds
      paint();
    },
    onProblem: (text) => {
      note.textContent = text;
      note.hidden = false;
    },
  });
  setInterval(() => {
    if (last) tickCountdown(document, last, new Date(), receivedAt);
  }, 1000); // the countdown moves on its own between two server messages
  setInterval(paint, 20000); // so does the real-time clock
}

if (typeof document !== "undefined" && document.getElementById("standby-root") && typeof location !== "undefined") start();
