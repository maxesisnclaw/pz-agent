// /overlay: the transparent layer over the game picture. Plain module, no build step.
import { TOKEN_KEY, connectLive, el, gameClockText, millionsText, moneyText, percentText, tokenFromLocation } from "./live.js";

const STALE_MS = 9000;

/** The vitals row the viewer reads: hunger, thirst, stamina, load. Health only joins it once it is critical; pain once it blocks sleep. */
export function vitalRows(vitals) {
  const rows = [];
  for (const vital of vitals) {
    if (vital.key === "health") {
      if (vital.tone === "warn") rows.push({ label: "生命", value: percentText(vital.percent), warn: true, flag: vital.flag });
    } else if (vital.key === "satiety") rows.push({ label: "饥饿", value: percentText(vital.percent), warn: vital.tone === "warn", flag: vital.flag });
    else if (vital.key === "hydration") rows.push({ label: "口渴", value: percentText(vital.percent), warn: vital.tone === "warn", flag: vital.flag });
    else if (vital.key === "endurance") rows.push({ label: "耐力", value: percentText(vital.percent), warn: vital.tone === "warn", flag: vital.flag });
    else if (vital.key === "pain") {
      // only sent from the game's own sleep-blocking threshold up: `疼痛 剧痛 睡不着`, in the same orange as any critical value
      if (typeof vital.text === "string" && vital.text) rows.push({ label: "疼痛", value: vital.text, warn: true, flag: vital.flag });
    } else if (vital.key === "weight") {
      const known = Number.isFinite(vital.value) && Number.isFinite(vital.max);
      rows.push({ label: "负重", value: known ? `${vital.value} / 上限 ${vital.max}` : percentText(vital.percent), warn: vital.tone === "warn", flag: vital.flag });
    }
  }
  return rows;
}

function renderVitals(doc, box, vitals) {
  box.textContent = "";
  for (const row of vitalRows(vitals)) {
    const item = el(doc, "span", `vital${row.warn ? " warn" : ""}`);
    item.append(el(doc, "span", "", row.label), el(doc, "b", "num", row.value));
    if (row.flag) item.append(el(doc, "em", "", row.flag));
    box.append(item);
  }
}

function renderSteps(doc, list, action) {
  list.textContent = "";
  if (action.steps.length === 0) {
    list.append(el(doc, "li", "steps-idle", "暂时空闲，正在观察周边"));
    return;
  }
  action.steps.forEach((step, index) => {
    if (index > 0) list.append(el(doc, "li", "arr", "→"));
    list.append(el(doc, "li", step.state, scrubKeys(step.label)));
  });
}

/** The current route's title, or the goal when the character is walking nothing in particular. */
export function goalLine(broadcast) {
  const plan = broadcast.plan;
  return plan && plan.nodes.length > 0 ? `行动路线：${scrubKeys(plan.title)}` : `目标：${broadcast.goal.label}`;
}

/**
 * The wake note as the viewers read it: the engine's own English (`failed (pathfinding ended 2.8 tiles short of the target)`)
 * is cut out and the plain Chinese around it stays. The server filters the same way; this is the last guard before the screen.
 */
const ENGINE_ENGLISH = /pathfinding|tiles? short|aborted_|moved less than|zombie within clearance|reached target|stopped by request|\b(?:failed|timeout|arrived|idle)\b/i;

/**
 * The engine's own object keys (`obj:2159,6086,0:2:0`, `corpse:…`, `door:…`, `window:…`, `floor:…`, `veh:…`) never reach a viewer:
 * a line that names one says what it is instead (`现场没有 obj:… 这个箱子` → `找不到那个箱子`). The server filters the same way.
 */
const KEY_BODY = String.raw`(obj|corpse|door|window|floor|veh|vehicle):-?\d(?:[\d,:-]*\d)?`;
const KEY_QUOTE = "[`'\"“”‘’「」『』]?";
const KEY_THING = { obj: "那个箱子", corpse: "那具尸体", door: "那扇门", window: "那扇窗", floor: "地上那堆东西", veh: "那辆车", vehicle: "那辆车" };
export function scrubKeys(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(new RegExp(`(?:现场没有|现场找不到|附近(?:\\s*\\d+(?:\\.\\d+)?\\s*[格米]内)?(?:没有|找不到))\\s*${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}\\s*(?:这个|这扇|这张|这具|这辆)?\\s*(?:箱子|柜子|容器|门窗|门|窗|尸体|车)?`, "g"), (_, kind) => `找不到${KEY_THING[kind]}`)
    .replace(new RegExp(`${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}\\s*(?:这个|这扇|这张|这具|这辆)\\s*(箱子|柜子|容器|门窗|门|窗|尸体|车)`, "g"), (_, kind, noun) => `那${noun === "门窗" ? "扇" + noun : noun === "尸体" ? "具" + noun : noun === "车" ? "辆" + noun : noun === "门" || noun === "窗" ? "扇" + noun : "个" + noun}`)
    .replace(new RegExp(`(?:(?<=[\u4e00-\u9fff])\\s*)?${KEY_QUOTE}${KEY_BODY}${KEY_QUOTE}`, "g"), (_, kind) => KEY_THING[kind])
    .replace(/\s+/g, " ")
    .trim();
}

export function viewerText(text) {
  if (typeof text !== "string" || text === "") return null;
  text = scrubKeys(text);
  const withoutBrackets = text.replace(/[（(][^（）()]*[）)]/g, (group) => (ENGINE_ENGLISH.test(group) ? "" : group));
  const kept = withoutBrackets
    .replace(/走路结果：[A-Za-z_]+/g, "走路没成")
    .split("；")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !ENGINE_ENGLISH.test(part));
  const cleaned = kept.join("；").replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned;
}

/**
 * The line under the route. With a plan: its own reason (`思路`) or, once a sudden event woke the thinking layer, what
 * happened (`应变`). Without either, this life's question — the card never grows by a line.
 */
export function planReason(broadcast) {
  const plan = broadcast.plan;
  // between two plans the body keeps busy (tidying, a slow watchful step...): say so instead of showing a stalled route
  if (plan.dmnLabel) return { chip: "顺手", text: scrubKeys(plan.dmnNote), subject: false };
  const text = (plan.thinking ? viewerText(plan.triggerNote) : null) || scrubKeys(plan.reason) || (broadcast.evolution?.currentExperiment ? `当前课题：${broadcast.evolution.currentExperiment}` : null);
  return { chip: plan.thinking ? "应变" : "思路", text, subject: !text };
}

/** Centre of a step box, in the route box's own coordinates (the two numbers the layout gives us). */
export function anchorCenter(node) {
  return Math.round(node.offsetLeft + node.offsetWidth / 2);
}

/**
 * Put the little vertical line under whichever step is active right now. The step row is read only after the browser
 * has laid it out, so the line follows the real box; a fresh render or a resize re-reads it.
 */
export function alignAnchor(doc) {
  const dag = doc.getElementById("ov-dag");
  if (!dag || dag.hidden) return;
  const branches = doc.getElementById("ov-dag-branches");
  const current = dag.querySelector("#ov-dag-flow .node.current");
  const centre = current ? anchorCenter(current) : 0;
  dag.style.setProperty("--anchor-x", `${centre}px`);
  // the branch row is inset from the route box, so the line gets the same centre measured inside that row
  if (branches) branches.style.setProperty("--link-x", `${centre - (current ? branches.offsetLeft : 0)}px`);
}

/** The route box: the steps of the plan being walked, then the sudden turns this step has an answer for. */
export function renderDag(doc, broadcast) {
  const plan = broadcast.plan && broadcast.plan.nodes.length > 0 ? broadcast.plan : null;
  const dag = doc.getElementById("ov-dag");
  const steps = doc.getElementById("ov-steps");
  const flow = doc.getElementById("ov-dag-flow");
  const branches = doc.getElementById("ov-dag-branches");
  dag.hidden = plan === null;
  steps.hidden = plan !== null;
  if (!plan) {
    branches.hidden = true;
    return;
  }
  flow.textContent = "";
  plan.nodes.slice(0, 6).forEach((step, index) => {
    if (index > 0) flow.append(el(doc, "li", "arr", "→"));
    const active = step.state === "current";
    const item = el(doc, "li", `node ${step.state}${active && plan.thinking ? " thinking" : ""}`);
    if (active) item.append(el(doc, "i", "dot"));
    item.append(el(doc, "span", "lbl", step.state === "done" ? `✓ ${scrubKeys(step.label)}` : scrubKeys(step.label)));
    flow.append(item);
  });
  dag.classList.toggle("thinking", plan.thinking);
  const shown = plan.dmnLabel ? [] : plan.activeBranches.slice(0, 3);
  branches.hidden = shown.length === 0;
  branches.classList.toggle("triggered", plan.thinking);
  doc.getElementById("ov-dag-tag").textContent = plan.dmnLabel ? scrubKeys(plan.dmnNote) : plan.thinking ? "触发预案" : "突发预案";
  const box = doc.getElementById("ov-branches");
  box.textContent = "";
  for (const branch of shown) {
    const capsule = el(doc, "span", `branch${branch.isAskL2 ? " ask" : ""}${branch.hit ? " hit" : ""}`);
    capsule.append(el(doc, "span", "cond", scrubKeys(branch.conditionLabel)), el(doc, "i", "arrow", "→"));
    capsule.append(el(doc, "span", "dest", branch.hit ? `${scrubKeys(branch.targetLabel)} · 重新规划中` : scrubKeys(branch.targetLabel)));
    box.append(capsule);
  }
  alignAnchor(doc);
}

/**
 * The one line under the steps: the newest decision of this life, else this life's question; never a repeat of the goal.
 * `subject` marks the fallback (this life has not decided anything yet), which is drawn on a single truncated line.
 */
export function reasonText(broadcast) {
  const goal = broadcast.goal;
  const decision = broadcast.decision?.text;
  const repeatsGoal = decision && [goal.label, goal.brief, `目标：${goal.label}`].some((text) => decision.replace(/[。\s]/g, "") === text.replace(/[。\s]/g, ""));
  if (decision && !repeatsGoal) return { text: decision, subject: false };
  const experiment = broadcast.evolution?.currentExperiment;
  return experiment ? { text: `当前课题：${experiment}`, subject: true } : { text: null, subject: false };
}

function renderDecision(doc, box, reason) {
  box.textContent = "";
  box.classList.toggle("muted", !reason.text);
  box.classList.toggle("subject", reason.subject);
  box.append(el(doc, "span", "chip", reason.chip ?? "决策理由"));
  box.append(doc.createTextNode(scrubKeys(reason.text) ?? "还没有新的决策，按现有计划行动"));
}

/** Share bar of the three token kinds the viewer cares about (input, output, cache read). */
function renderCost(doc, cost) {
  const $ = (id) => doc.getElementById(id);
  $("ov-cost").hidden = !cost;
  $("ov-cbar").hidden = !cost;
  if (!cost) return;
  $("ov-cny").textContent = moneyText(cost.symbol, cost.local);
  $("ov-tok-in").textContent = millionsText(cost.inputM);
  $("ov-tok-out").textContent = millionsText(cost.outputM);
  $("ov-tok-cr").textContent = millionsText(cost.cacheReadM);
  $("ov-tok-cw").textContent = millionsText(cost.cacheWriteM);
  const total = cost.input + cost.output + cost.cacheRead;
  const bars = doc.querySelectorAll("#ov-cbar i");
  [cost.input, cost.output, cost.cacheRead].forEach((tokens, index) => {
    bars[index].style.width = `${total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0}%`;
  });
}

/** The capsule: generation number and state in one line; without a known generation just the state. */
export function capsuleText(broadcast) {
  const generation = broadcast.generation?.generation;
  return Number.isFinite(generation) && generation >= 1 ? `第 ${generation} 代 · ${broadcast.header.statusLabel}` : broadcast.header.statusLabel;
}

/** A danmaku reply stays up this long after the model wrote it (the server drops it at the same age). */
export const DANMAKU_SHOWN_MS = 30000;

/**
 * The danmaku reply card's content, or null when there is nothing to show: no reply, an unreadable one, or one older than
 * 30 seconds. `now` is the viewer's clock (the page and the daemon run on the same machine).
 */
export function danmakuCard(broadcast, now = Date.now()) {
  const card = broadcast?.danmakuReply;
  if (!card || typeof card.reply !== "string" || card.reply.trim() === "") return null;
  if (typeof card.at === "number" && now - card.at > DANMAKU_SHOWN_MS) return null;
  return { user: String(card.user ?? "观众"), question: String(card.question ?? ""), reply: card.reply.trim() };
}

/** Fills the card above the AI card, or hides it (`hidden`: it leaves the layout, the AI card stays where it is). Text only, never parsed as HTML. */
export function renderDanmakuCard(doc, broadcast, now = Date.now()) {
  const box = doc.getElementById("dm-card");
  if (!box) return;
  const card = danmakuCard(broadcast, now);
  box.hidden = card === null;
  if (!card) return;
  doc.getElementById("dm-user").textContent = card.user;
  doc.getElementById("dm-text").textContent = card.question;
  doc.getElementById("dm-reply").textContent = card.reply;
}

/** The version card is up for the first 25 s after the daemon started, then for 20 s of every 15 minutes. */
export const CHANGELOG_FIRST_MS = 25000;
export const CHANGELOG_EVERY_MS = 15 * 60 * 1000;
export const CHANGELOG_SHOWN_MS = 20000;

/** Whether the schedule has the version card up at `now` (`startedAt` is when the daemon started). */
export function changelogScheduled(startedAt, now = Date.now()) {
  if (!Number.isFinite(startedAt)) return false;
  const elapsed = now - startedAt;
  if (elapsed < 0) return false;
  if (elapsed < CHANGELOG_FIRST_MS) return true;
  return elapsed >= CHANGELOG_EVERY_MS && elapsed % CHANGELOG_EVERY_MS < CHANGELOG_SHOWN_MS;
}

/**
 * The version card's content, or null when it must not be up: no release notes, not its time (unless `force`, the
 * `?preview=1&changelog=1` screenshot mode), or a danmaku reply is showing — the two share one slot and are never stacked.
 */
export function changelogCard(broadcast, now = Date.now(), force = false) {
  const log = broadcast?.changelog;
  if (!log || !Array.isArray(log.items) || log.items.length === 0 || typeof log.version !== "string") return null;
  if (danmakuCard(broadcast, now)) return null;
  if (!force && !changelogScheduled(log.startedAt, now)) return null;
  const prev = log.prev && typeof log.prev.version === "string" && typeof log.prev.summary === "string" ? `上一版 ${log.prev.version}　${log.prev.summary}` : null;
  return { head: `${log.version}　${log.date ?? ""}`.trimEnd(), items: log.items.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim()), prev };
}

/** Fills the version card, or hides it (`hidden`: out of the layout). Text only, never parsed as HTML. */
export function renderChangelogCard(doc, broadcast, now = Date.now(), force = false) {
  const box = doc.getElementById("cl-card");
  if (!box) return;
  const card = changelogCard(broadcast, now, force);
  box.hidden = card === null;
  if (!card) return;
  doc.getElementById("cl-head").textContent = card.head;
  const items = doc.getElementById("cl-items");
  items.textContent = "";
  for (const item of card.items) items.append(el(doc, "p", "cl-item", item));
  const prev = doc.getElementById("cl-prev");
  prev.textContent = card.prev ?? "";
  prev.hidden = card.prev === null;
}

/** The main objective, in the card's own line (approved proto-C-v2): title, then where it is from here. */
export function renderMacro(doc, broadcast) {
  const box = doc.getElementById("ov-macro");
  if (!box) return;
  const goal = broadcast?.macroGoal;
  box.hidden = !goal || typeof goal.title !== "string" || goal.title.trim() === "";
  if (box.hidden) return;
  doc.getElementById("ov-macro-title").textContent = scrubKeys(goal.title);
  doc.getElementById("ov-macro-dist").textContent = typeof goal.distanceText === "string" ? scrubKeys(goal.distanceText) : "";
  box.classList.toggle("urgent", goal.urgent === true);
}

/** A line stays bright this long, then fades out over the next `TOAST_FADE_MS` (the page is the one removing it). */
export const TOAST_HOLD_MS = 3500;
export const TOAST_FADE_MS = 2000;
/** The first five lines in reading order, the newest brightest. */
export const TOAST_OPACITY = [1, 0.88, 0.74, 0.58, 0.42];
export const TOAST_MAX_SHOWN = 5;

/**
 * The bottom-left lines of this instant, newest first, at most five: what is old enough to be gone is dropped, and each
 * row's opacity is its place in the column (1.0, 0.88, 0.74, 0.58, 0.42) faded out between 3.5 s and 5.5 s. Pure.
 */
export function toastRows(broadcast, now = Date.now()) {
  const list = Array.isArray(broadcast?.actionToasts) ? broadcast.actionToasts : [];
  const rows = [];
  for (const toast of list) {
    if (!toast || typeof toast.text !== "string" || typeof toast.at !== "number") continue;
    const text = scrubKeys(toast.text).trim();
    if (text === "") continue;
    const age = now - toast.at;
    if (age < -1000 || age >= TOAST_HOLD_MS + TOAST_FADE_MS) continue;
    const keep = TOAST_OPACITY[rows.length] ?? TOAST_OPACITY[TOAST_OPACITY.length - 1];
    const fade = age <= TOAST_HOLD_MS ? 1 : Math.max(0, 1 - (age - TOAST_HOLD_MS) / TOAST_FADE_MS);
    rows.push({ id: toast.id, text, kind: toast.kind === "gain" ? "gain" : toast.kind === "warn" ? "warn" : "act", fresh: rows.length === 0, opacity: Math.round(keep * fade * 100) / 100 });
    if (rows.length >= TOAST_MAX_SHOWN) break;
  }
  return rows;
}

/**
 * Paints the column. The DOM is rebuilt only when the set of lines changes (a new line, one removed); the per-tick work is
 * the opacity, so a fade never restarts a line's animation or flashes the column.
 */
export function renderToasts(doc, broadcast, now = Date.now()) {
  const box = doc.getElementById("ov-toasts");
  if (!box) return;
  if (doc.body.dataset.mode === "hidden" || broadcast?.mode === "standby") {
    if (box.dataset.key !== "") box.textContent = "";
    box.dataset.key = "";
    box.hidden = true;
    return;
  }
  const rows = toastRows(broadcast, now);
  box.hidden = rows.length === 0;
  const key = rows.map((row) => `${row.id}:${row.fresh ? "f" : "-"}:${row.text}`).join("|");
  if (box.dataset.key !== key) {
    box.textContent = "";
    for (const row of rows) box.append(el(doc, "div", `toast ${row.kind}${row.fresh ? " fresh" : ""}`, row.text));
    box.dataset.key = key;
  }
  const nodes = box.children;
  for (let index = 0; index < nodes.length; index++) nodes[index].style.opacity = `${rows[index]?.opacity ?? 0}`;
}

/** Paints one broadcast picture. `root` is the document; everything is plain text, nothing from the server is parsed as HTML. */
export function renderOverlay(doc, broadcast, now = Date.now(), options = {}) {
  const body = doc.body;
  const hidden = broadcast.mode === "standby"; // the standby screen is up: nothing of the game may linger here
  body.dataset.mode = hidden ? "hidden" : broadcast.header.paused ? "human" : "ai";
  body.dataset.who = broadcast.header.paused ? "human" : "ai";
  const $ = (id) => doc.getElementById(id);
  $("ov-name").textContent = broadcast.header.name || "角色";
  $("ov-status").textContent = capsuleText(broadcast);
  $("ov-clock").textContent = gameClockText(broadcast.header.gameDay, broadcast.header.clock);
  $("ov-region").textContent = broadcast.header.region || "未知";
  renderMacro(doc, broadcast);
  renderToasts(doc, broadcast, now);
  if (hidden) {
    renderDanmakuCard(doc, { danmakuReply: null }, now);
    renderChangelogCard(doc, { changelog: null }, now);
    return;
  }

  renderDanmakuCard(doc, broadcast, now);
  renderChangelogCard(doc, broadcast, now, options.forceChangelog === true);
  renderVitals(doc, $("ov-vitals"), broadcast.vitals);
  renderVitals(doc, $("hm-vitals"), broadcast.vitals);
  renderCost(doc, broadcast.cost24h);
  $("ov-goal").textContent = goalLine(broadcast);
  const threat = $("ov-zombie");
  threat.textContent = broadcast.zombie.brief;
  threat.classList.toggle("alert", broadcast.zombie.level === "alert");
  renderDag(doc, broadcast);
  renderSteps(doc, $("ov-steps"), broadcast.action);
  renderDecision(doc, $("ov-decision"), broadcast.plan && broadcast.plan.nodes.length > 0 ? planReason(broadcast) : reasonText(broadcast));
}

function start() {
  const doc = document;
  const note = doc.getElementById("ov-note");
  const query = new URLSearchParams(location.search);
  if (query.get("preview") === "1") doc.body.classList.add("preview");
  // ?preview=1&changelog=1 keeps the version card up for a screenshot (a danmaku reply still has the slot first)
  const forceChangelog = query.get("preview") === "1" && query.get("changelog") === "1";
  const token = tokenFromLocation(location.search, localStorage.getItem(TOKEN_KEY) || "");
  let lastAt = 0;
  let lastBroadcast = null;
  const problem = (text) => {
    note.textContent = text;
    note.hidden = false;
    doc.body.dataset.mode = "hidden";
  };
  connectLive({
    token,
    onStatus: (data) => {
      lastAt = Date.now();
      note.hidden = true;
      lastBroadcast = data.broadcast;
      renderOverlay(doc, data.broadcast, Date.now(), { forceChangelog });
    },
    onProblem: problem,
  });
  // no news for a while (service stopped): show nothing rather than an old picture
  setInterval(() => {
    if (lastAt && Date.now() - lastAt > STALE_MS) doc.body.dataset.mode = "hidden";
  }, 2000);
  // the danmaku reply goes away 30 s after it was written, and the version card comes and goes on its schedule, even when no new picture arrives to say so
  setInterval(() => {
    if (!lastBroadcast) return;
    renderDanmakuCard(doc, lastBroadcast);
    if (doc.body.dataset.mode === "ai") renderChangelogCard(doc, lastBroadcast, Date.now(), forceChangelog);
  }, 1000);
  // the small action lines live on their own clock: they are bright for 3.5 s and gone by 5.5 s, whatever the picture's own rhythm is
  setInterval(() => {
    if (!lastBroadcast) return;
    renderToasts(doc, lastBroadcast, Date.now());
  }, 250);
  // the little line under the active step follows the real box: a window resize moves it
  globalThis.addEventListener?.("resize", () => alignAnchor(doc));
}

if (typeof document !== "undefined" && document.getElementById("overlay-root") && typeof location !== "undefined") start();
