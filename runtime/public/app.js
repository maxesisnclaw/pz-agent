// Control page for the stand-in teammate. Plain module, no build step.
// The token is never part of this file: the owner types it once and it lives in localStorage.

const TOKEN_KEY = "pz-control-token";
const FEED_LIMIT = 300;

// ---- pure helpers (exported so they can be unit-tested without a browser) --------------------------------------------

export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/** "2026-11-28T09:19:00.000Z" -> "09:19" in the viewer's own clock. */
export function clockOfIso(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function headerClock(view) {
  const hasDay = view && Number.isFinite(view.gameDay) && view.gameDay >= 1;
  const hasClock = view && typeof view.clock === "string" && /^\d{1,2}:\d{2}$/.test(view.clock);
  if (!hasDay || !hasClock || view.runState === "offline") return "未在游戏对局中";
  return `游戏第 ${view.gameDay} 天 ${view.clock}`;
}

/** Bars for health, satiety and hydration are plain 0..100 percentages; the weight bar turns to a warning only past the return line. */
export function weightView(weight) {
  if (!weight) return { percent: 0, text: "-", over: false, markAt: 75 };
  const percent = clamp(Math.round(weight.ratio * 100), 0, 100);
  return { percent, text: `${weight.current} / ${weight.max}`, over: Boolean(weight.over), markAt: Math.round((weight.returnLine ?? 0.75) * 100) };
}

export const lockLabel = (locked) => (locked ? "已锁，仅你可改" : "未锁，助手可改");

/** The one true reason line under an item: only when the assistant changed it. */
export function reasonLine(meta) {
  if (!meta || meta.updatedBy !== "assistant" || !meta.reason) return "";
  return `${clockOfIso(meta.updatedAt)} 助手${meta.verb ?? "调整"}：${meta.reason}`;
}

export function threatText(threat) {
  if (!threat) return "最近威胁 无";
  return `最近威胁 ${Math.round(threat.distance)} 格（室内 ${threat.indoors} 只）`;
}

/** Feed filter: "actions" is what the assistant did plus what the owner said; "pub" is the game's public chat. */
export function filterFeed(items, mode) {
  if (mode === "pub") return items.filter((item) => item.kind === "pub");
  if (mode === "actions") return items.filter((item) => item.kind !== "pub");
  return items;
}

export function feedWho(item) {
  if (item.kind === "assistant") return "助手";
  if (item.kind === "user") return "你";
  return item.author || "玩家";
}

/** A wish typed as plain words becomes a safe, case-insensitive pattern. */
export function wishFromText(text, count, now = Date.now()) {
  const words = text.trim();
  if (!words) return null;
  const escaped = words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { id: `w${now.toString(36)}`, match: escaped, label: words, maxCount: clamp(Math.round(Number(count) || 1), 1, 99), mode: "auto_grab", addedBy: "user" };
}

export const wishLabel = (entry) => (entry.label ? entry.label : String(entry.match).replace(/\\(.)/g, "$1"));

// ---- radar geometry ---------------------------------------------------------------------------------------------------

const textWidth = (text, size = 11) => [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? size : size * 0.58), 0);

const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/**
 * Puts labels next to their dots without letting two labels, or a label and a dot, cover each other. Each label tries a
 * few positions around its anchor; one that fits nowhere is left out rather than drawn on top of something.
 */
export function placeLabels(labels, dots, bounds) {
  const placed = [];
  const obstacles = dots.map((dot) => ({ x: dot.x - dot.r - 1, y: dot.y - dot.r - 1, w: dot.r * 2 + 2, h: dot.r * 2 + 2 }));
  for (const label of labels) {
    const w = textWidth(label.text) + 2;
    const h = 13;
    const gap = (label.r ?? 4) + 3;
    const candidates = [
      { x: label.x + gap, y: label.y - h / 2 },
      { x: label.x - gap - w, y: label.y - h / 2 },
      { x: label.x - w / 2, y: label.y - gap - h },
      { x: label.x - w / 2, y: label.y + gap },
      { x: label.x + gap, y: label.y - gap - h + 2 },
      { x: label.x - gap - w, y: label.y + gap - 2 },
      { x: label.x + gap, y: label.y + gap - 2 },
      { x: label.x - gap - w, y: label.y - gap - h + 2 },
    ];
    for (const spot of candidates) {
      const box = { x: spot.x, y: spot.y, w, h };
      const inside = box.x >= bounds.x && box.y >= bounds.y && box.x + box.w <= bounds.x + bounds.w && box.y + box.h <= bounds.y + bounds.h;
      if (!inside) continue;
      // a label's own dot never blocks it: every position above sits at least the dot's radius plus a gap away
      if (obstacles.some((obstacle) => overlaps(box, obstacle)) || placed.some((other) => overlaps(box, other))) continue;
      placed.push({ ...box, text: label.text, tone: label.tone, id: label.id });
      break;
    }
  }
  return placed;
}

/**
 * World to picture: the safehouse (or the character when none is set) is the centre, north is up. The view is a little
 * wider than the scavenge circle so the circle and its label stay fully inside.
 */
export function radarGeometry(model, size = 360) {
  const centre = size / 2;
  const origin = model.safehouse ?? model.player ?? { x: 0, y: 0 };
  const reach = Math.max(model.scavengeRadius || 0, 24) * 1.16;
  const margin = 26;
  const scale = (centre - margin) / reach;
  const project = (x, y) => {
    let px = centre + (x - origin.x) * scale;
    let py = centre + (y - origin.y) * scale;
    const limit = centre - margin + 6;
    const dx = px - centre;
    const dy = py - centre;
    const far = Math.hypot(dx, dy);
    const clamped = far > limit;
    if (clamped) {
      px = centre + (dx / far) * limit;
      py = centre + (dy / far) * limit;
    }
    return { x: px, y: py, clamped };
  };
  return { size, centre, scale, origin, project, ringRadius: (model.scavengeRadius || 0) * scale, margin };
}

const esc = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

export function buildRadarSvg(model, size = 360) {
  const geo = radarGeometry(model, size);
  const { centre } = geo;
  const parts = [];
  const dots = [];
  const labels = [];

  parts.push(`<circle class="radar-bg" cx="${centre}" cy="${centre}" r="${centre - 2}"/>`);
  parts.push(`<line class="radar-axis" x1="${centre}" y1="14" x2="${centre}" y2="${size - 14}"/><line class="radar-axis" x1="14" y1="${centre}" x2="${size - 14}" y2="${centre}"/>`);
  if (model.safehouse && model.scavengeRadius > 0) parts.push(`<circle class="radar-ring" cx="${centre}" cy="${centre}" r="${geo.ringRadius.toFixed(1)}"/>`);
  parts.push(`<text class="radar-compass" x="${centre}" y="11">北</text><text class="radar-compass" x="${centre}" y="${size - 11}">南</text><text class="radar-compass" x="${size - 11}" y="${centre}">东</text><text class="radar-compass" x="11" y="${centre}">西</text>`);

  // houses first, so dots and labels sit on top
  for (const building of model.buildings ?? []) {
    const spot = geo.project(building.x, building.y);
    if (spot.clamped) continue;
    const done = building.status === "cleared" || building.status === "locked_all";
    parts.push(`<rect class="radar-house ${done ? "done" : "todo"}" x="${(spot.x - 4).toFixed(1)}" y="${(spot.y - 4).toFixed(1)}" width="8" height="8" rx="1.5"/>`);
    dots.push({ x: spot.x, y: spot.y, r: 5 });
  }

  const nearestZombies = [...(model.zombies ?? [])].sort((a, b) => a.distance - b.distance);
  nearestZombies.forEach((zombie, index) => {
    const spot = geo.project(zombie.x, zombie.y);
    const r = zombie.hunting ? 4.6 : 3.6;
    if (zombie.hunting) parts.push(`<circle class="radar-zombie-halo" cx="${spot.x.toFixed(1)}" cy="${spot.y.toFixed(1)}" r="${(r + 4).toFixed(1)}"/>`);
    parts.push(`<circle class="radar-zombie${zombie.hunting ? " hunting" : ""}" cx="${spot.x.toFixed(1)}" cy="${spot.y.toFixed(1)}" r="${r}"/>`);
    dots.push({ x: spot.x, y: spot.y, r });
    if (index < 4) labels.push({ id: `z${index}`, text: `${Math.round(zombie.distance)} 格`, x: spot.x, y: spot.y, r, tone: "threat" });
  });

  if (model.safehouse) {
    parts.push(`<rect class="radar-home" x="${centre - 6}" y="${centre - 6}" width="12" height="12" rx="2.5"/>`);
    dots.push({ x: centre, y: centre, r: 7 });
    labels.push({ id: "home", text: "安全屋", x: centre, y: centre, r: 7, tone: "accent" });
  }

  if (model.player) {
    const me = geo.project(model.player.x, model.player.y);
    const atHome = model.safehouse && Math.hypot(me.x - centre, me.y - centre) < 9;
    const mx = atHome ? me.x + 11 : me.x;
    const my = atHome ? me.y - 11 : me.y;
    parts.push(`<circle class="radar-me-ring" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="9"/><circle class="radar-me" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="5"/>`);
    dots.push({ x: mx, y: my, r: 9 });
    labels.push({ id: "me", text: "角色", x: mx, y: my, r: 9, tone: "" });
  }

  if (model.safehouse && model.scavengeRadius > 0) {
    // the radius label rides on the circle at the upper right, clear of the compass letters
    const angle = -Math.PI / 4;
    labels.push({ id: "ring", text: `搜刮 ${model.scavengeRadius} 格`, x: centre + Math.cos(angle) * geo.ringRadius, y: centre + Math.sin(angle) * geo.ringRadius, r: 2, tone: "accent" });
  }

  // nearest things get the best positions: the character and the safehouse first, then the nearest zombies
  const priority = { me: 0, home: 1, ring: 2 };
  labels.sort((a, b) => (priority[a.id] ?? 3) - (priority[b.id] ?? 3));
  const placed = placeLabels(labels, dots, { x: 4, y: 4, w: size - 8, h: size - 8 });
  for (const label of placed) {
    parts.push(`<text class="radar-label${label.tone ? ` ${label.tone}` : ""}" x="${label.x.toFixed(1)}" y="${(label.y + 10).toFixed(1)}">${esc(label.text)}</text>`);
  }
  return { svg: parts.join(""), placed, dots };
}

export const LEGEND = [
  { key: "me", text: "角色", swatch: '<circle cx="7" cy="7" r="5" fill="currentColor"/>' },
  { key: "home", text: "安全屋", swatch: '<rect x="2" y="2" width="10" height="10" rx="2" fill="#2f7d6b"/>' },
  { key: "zombie", text: "僵尸", swatch: '<circle cx="7" cy="7" r="4.5" fill="#c9423a"/>' },
  { key: "todo", text: "待搜", swatch: '<rect x="2.5" y="2.5" width="9" height="9" rx="1.5" fill="none" stroke="#c97a1c" stroke-width="1.8"/>' },
  { key: "done", text: "已搜空", swatch: '<rect x="2.5" y="2.5" width="9" height="9" rx="1.5" fill="#8a948e" fill-opacity="0.6" stroke="#8a948e" stroke-width="1.5"/>' },
];

// ---- browser wiring ---------------------------------------------------------------------------------------------------

function start() {
  const $ = (id) => document.getElementById(id);
  const state = { token: localStorage.getItem(TOKEN_KEY) || "", feed: [], filter: "all", strategy: null, view: null, source: null, paused: false, lastFeedId: 0, pinned: true };

  const toast = (message) => {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove("show"), 3200);
  };

  // ---- the token gate
  function showGate(message = "") {
    if (state.source) state.source.close();
    state.source = null;
    $("gate-error").textContent = message;
    const app = $("app");
    app.classList.add("leaving");
    setTimeout(() => {
      app.hidden = true;
      app.classList.remove("leaving");
      const gate = $("gate");
      gate.hidden = false;
      gate.classList.remove("leaving");
      $("token-input").focus();
    }, 220);
  }

  function showApp() {
    const gate = $("gate");
    gate.classList.add("leaving");
    setTimeout(() => {
      gate.hidden = true;
      gate.classList.remove("leaving");
    }, 220);
    $("app").hidden = false;
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      method: options.method || "GET",
      headers: { Authorization: `Bearer ${state.token}`, ...(options.body ? { "Content-Type": "application/json" } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (response.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      state.token = "";
      showGate("令牌失效或不对，请重新输入");
      throw new Error("unauthorized");
    }
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (!response.ok) throw Object.assign(new Error(data.message || data.error || `请求失败(${response.status})`), { data });
    return data;
  }

  const act = async (label, run) => {
    try {
      return await run();
    } catch (error) {
      if (error.message !== "unauthorized") toast(`${label}没有成功：${error.message}`);
      return null;
    }
  };

  // ---- header and character
  function renderView(view) {
    state.view = view;
    $("char-name").textContent = view.name || "角色";
    const pill = $("run-pill");
    pill.textContent = view.runStateLabel;
    pill.className = `pill ${view.runState}`;
    $("clock").textContent = headerClock(view);
    $("region").textContent = view.region || "未知";
    state.paused = view.runState === "paused";
    for (const id of ["btn-pause", "btn-pause-m"]) $(id).textContent = state.paused ? "恢复代管" : "暂停代管";

    const setBar = (id, value, valueId) => {
      $(id).firstElementChild.style.width = `${value ?? 0}%`;
      $(valueId).textContent = value == null ? "-" : `${value}%`;
    };
    setBar("bar-health", view.health, "val-health");
    setBar("bar-satiety", view.satiety, "val-satiety");
    setBar("bar-hydration", view.hydration, "val-hydration");

    const weight = weightView(view.weight);
    const bar = $("bar-weight");
    bar.firstElementChild.style.width = `${weight.percent}%`;
    bar.classList.toggle("warn", weight.over);
    bar.querySelector(".mark").style.left = `${weight.markAt}%`;
    const markLabel = $("mark-label");
    markLabel.style.left = `${weight.markAt}%`;
    markLabel.hidden = !weight.over;
    $("stat-weight").classList.toggle("has-mark", weight.over);
    $("val-weight").textContent = weight.text;

    const injuries = $("injuries");
    injuries.textContent = "";
    if (!view.injuries || view.injuries.length === 0) {
      injuries.textContent = "无";
      injuries.className = "muted";
    } else {
      injuries.className = "";
      const list = document.createElement("ul");
      for (const line of view.injuries) {
        const li = document.createElement("li");
        li.textContent = line;
        list.appendChild(li);
      }
      injuries.appendChild(list);
    }
    $("action").textContent = view.action || "空闲";
  }

  // ---- radar
  function renderRadar(model) {
    $("radar").innerHTML = buildRadarSvg(model).svg;
    const threat = $("threat");
    threat.textContent = threatText(model.nearestThreat);
    threat.classList.toggle("alert", Boolean(model.nearestThreat && model.nearestThreat.distance <= 8));
  }

  function renderLegend() {
    $("legend").innerHTML = LEGEND.map((entry) => `<span><svg viewBox="0 0 14 14" aria-hidden="true">${entry.swatch}</svg>${entry.text}</span>`).join("");
  }

  // ---- feed
  // The list sits on the newest line by default (a phone opens it half-scrolled otherwise); scrolling up lets the owner
  // read back and unpins it, scrolling to the bottom pins it again.
  const feedIsAtBottom = (list) => list.scrollHeight - list.scrollTop - list.clientHeight < 60;

  function pinFeedToNewest(list) {
    list.scrollTop = list.scrollHeight;
    // on the first paint the rows have no height yet, so the anchor is set again once the layout exists
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => {
      if (state.pinned) list.scrollTop = list.scrollHeight;
    });
  }

  function renderFeed(forceBottom = false) {
    const list = $("feed-list");
    const follow = forceBottom || state.pinned || feedIsAtBottom(list);
    const items = filterFeed(state.feed, state.filter);
    list.textContent = "";
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "feed-empty";
      empty.textContent = state.filter === "pub" ? "公屏上还没有人说话" : "还没有记录";
      list.appendChild(empty);
      state.pinned = true;
      return;
    }
    for (const item of items) {
      const row = document.createElement("div");
      row.className = `feed-item ${item.kind}${item.own ? " own" : ""}`;
      const time = document.createElement("span");
      time.className = "time";
      time.textContent = clockOfIso(item.at);
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = feedWho(item);
      const text = document.createElement("span");
      text.className = "text";
      text.textContent = item.text;
      row.append(time, who, text);
      list.appendChild(row);
    }
    state.pinned = follow;
    if (follow) pinFeedToNewest(list);
  }

  function addFeed(item) {
    if (state.feed.some((existing) => existing.id === item.id)) return;
    state.feed.push(item);
    if (state.feed.length > FEED_LIMIT) state.feed.splice(0, state.feed.length - FEED_LIMIT);
    renderFeed();
  }

  // ---- strategy
  const hourOptions = (select) => {
    select.innerHTML = Array.from({ length: 24 }, (_, hour) => `<option value="${hour}">${hour}</option>`).join("");
  };

  function setIfIdle(el, apply) {
    if (document.activeElement !== el) apply(el);
  }

  function renderStrategy(strategy) {
    state.strategy = strategy;
    for (const field of ["focus", "scavengeRadius", "wishlist", "curfew", "tvSchedule", "noSmashGlass"]) {
      const item = strategy[field];
      const toggle = document.querySelector(`[data-lock="${field}"]`);
      toggle.textContent = lockLabel(item.locked);
      toggle.classList.toggle("locked", item.locked);
      const note = document.querySelector(`[data-note="${field}"]`);
      const line = reasonLine(item.meta);
      note.textContent = line;
      note.hidden = line === "";
    }
    for (const button of document.querySelectorAll("[data-focus]")) button.setAttribute("aria-pressed", String(button.dataset.focus === strategy.focus.value));

    const radius = strategy.scavengeRadius.value;
    $("radius-sub").textContent = `以安全屋为圆心 ${radius} 格`;
    setIfIdle($("radius-range"), (el) => (el.value = String(clamp(radius, 10, 200))));
    setIfIdle($("radius-number"), (el) => (el.value = String(radius)));

    const curfew = strategy.curfew.value;
    $("curfew-on").checked = curfew.enabled;
    setIfIdle($("curfew-start"), (el) => (el.value = String(Math.floor(curfew.startHour))));
    setIfIdle($("curfew-end"), (el) => (el.value = String(Math.floor(curfew.endHour))));
    $("tv-on").checked = strategy.tvSchedule.value.enabled;
    $("tv-title").textContent = `游戏第 1–${strategy.tvSchedule.value.untilDay} 天，按播出时间看《生活与居住》`;
    $("glass-on").checked = strategy.noSmashGlass.value;

    const list = $("wish-list");
    list.textContent = "";
    for (const entry of strategy.wishlist.value) {
      const li = document.createElement("li");
      li.className = `wish${entry.addedBy === "assistant" ? " assistant" : ""}`;
      const label = document.createElement("span");
      label.textContent = `${wishLabel(entry)} ×${entry.maxCount}${entry.addedBy === "assistant" ? "（助手添加）" : ""}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `删除${wishLabel(entry)}`);
      remove.addEventListener("click", () => saveWishlist(strategy.wishlist.value.filter((other) => other.id !== entry.id)));
      li.append(label, remove);
      list.appendChild(li);
    }
  }

  const saveStrategy = (label, patch) => act(label, () => api("/control/policy", { method: "POST", body: patch }));
  const saveWishlist = (next) => saveStrategy("心愿单", { wishlist: next });

  // ---- the live connection
  function connect() {
    if (state.source) state.source.close();
    const source = new EventSource(`/control/events?token=${encodeURIComponent(state.token)}`);
    state.source = source;
    const on = (name, handler) => source.addEventListener(name, (event) => handler(JSON.parse(event.data)));
    on("status", (data) => {
      renderView(data.view);
      renderRadar(data.radar);
    });
    on("policy", renderStrategy);
    on("feed_snapshot", (items) => {
      state.feed = items.slice(-FEED_LIMIT);
      renderFeed(true);
    });
    on("feed", addFeed);
    on("alert", (alert) => toast(`提醒：${alert.text}`));
    source.onerror = async () => {
      // the browser retries on its own; only a rejected token needs the gate back
      try {
        const probe = await fetch("/control/status", { headers: { Authorization: `Bearer ${state.token}` } });
        if (probe.status === 401) {
          localStorage.removeItem(TOKEN_KEY);
          state.token = "";
          showGate("令牌失效或不对，请重新输入");
        }
      } catch {
        // offline for a moment: nothing to do
      }
    };
  }

  async function enter(token) {
    state.token = token;
    const response = await fetch("/control/status", { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      state.token = "";
      showGate(token ? "令牌不对，请重新输入" : "");
      return;
    }
    const data = await response.json();
    localStorage.setItem(TOKEN_KEY, token);
    showApp();
    state.feed = data.feed || [];
    renderView(data.view);
    renderRadar(data.radar);
    renderStrategy(data.strategy);
    renderFeed(true);
    connect();
  }

  // ---- events
  $("gate-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const token = $("token-input").value.trim();
    if (token) enter(token).catch(() => ($("gate-error").textContent = "连不上控制台，请稍后再试"));
  });

  for (const button of document.querySelectorAll("#feed-filter [data-filter]")) {
    button.addEventListener("click", () => {
      state.filter = button.dataset.filter;
      for (const other of document.querySelectorAll("#feed-filter [data-filter]")) other.setAttribute("aria-pressed", String(other === button));
      renderFeed(true);
    });
  }

  // scrolling up means the owner is reading back: new lines must not yank the list away from him
  $("feed-list").addEventListener("scroll", () => {
    state.pinned = feedIsAtBottom($("feed-list"));
  });

  const say = (text) => act("插话", () => api("/control/directive", { method: "POST", body: { text } }));
  for (const button of document.querySelectorAll("#quick [data-say]")) button.addEventListener("click", () => say(button.dataset.say));
  $("say-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("say-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    await say(text);
  });

  const togglePause = () => act(state.paused ? "恢复代管" : "暂停代管", () => api(state.paused ? "/control/resume" : "/control/pause", { method: "POST", body: {} }));
  const logout = () => {
    if (!confirm("确定让角色安全退服吗？退服后需要你自己重新登录。")) return;
    act("安全退服", () => api("/control/safe_logout", { method: "POST", body: { reason: "owner" } }));
  };
  for (const id of ["btn-pause", "btn-pause-m"]) $(id).addEventListener("click", togglePause);
  for (const id of ["btn-logout", "btn-logout-m"]) $(id).addEventListener("click", logout);
  $("btn-safehouse").addEventListener("click", async () => {
    if (!confirm("把角色现在站的这栋房子设为安全屋？会按屋里的冰箱、橱柜、书架和储物箱重新登记收纳点。")) return;
    const result = await act("设置安全屋", () => api("/control/set_safehouse_here", { method: "POST", body: {} }));
    if (result) toast("已把当前位置设为安全屋");
  });

  for (const toggle of document.querySelectorAll("[data-lock]")) {
    toggle.addEventListener("click", () => {
      const field = toggle.dataset.lock;
      const locked = !state.strategy[field].locked;
      act("锁定设置", () => api("/control/policy/lock", { method: "POST", body: { field, locked } }));
    });
  }

  for (const button of document.querySelectorAll("[data-focus]")) button.addEventListener("click", () => saveStrategy("重心", { focus: button.dataset.focus }));

  const sendRadius = (value) => {
    const radius = clamp(Math.round(Number(value) || 0), 5, 500);
    saveStrategy("搜刮半径", { scavengeRadius: radius });
  };
  $("radius-range").addEventListener("input", (event) => {
    $("radius-number").value = event.target.value;
    $("radius-sub").textContent = `以安全屋为圆心 ${event.target.value} 格`;
  });
  $("radius-range").addEventListener("change", (event) => sendRadius(event.target.value));
  $("radius-number").addEventListener("change", (event) => sendRadius(event.target.value));

  hourOptions($("curfew-start"));
  hourOptions($("curfew-end"));
  $("curfew-on").addEventListener("change", (event) => saveStrategy("宵禁", { curfew: { enabled: event.target.checked } }));
  $("curfew-start").addEventListener("change", (event) => saveStrategy("宵禁", { curfew: { startHour: Number(event.target.value) } }));
  $("curfew-end").addEventListener("change", (event) => saveStrategy("宵禁", { curfew: { endHour: Number(event.target.value) } }));
  $("tv-on").addEventListener("change", (event) => saveStrategy("看电视", { tvSchedule: { enabled: event.target.checked } }));
  $("glass-on").addEventListener("change", (event) => saveStrategy("砸玻璃限制", { noSmashGlass: event.target.checked }));

  $("wish-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const wish = wishFromText($("wish-text").value, $("wish-count").value);
    if (!wish || !state.strategy) return;
    $("wish-text").value = "";
    const { label, ...entry } = wish;
    saveWishlist([...state.strategy.wishlist.value.filter((other) => other.id !== entry.id), { ...entry, match: entry.match, label }]);
  });

  renderLegend();
  if (state.token) enter(state.token).catch(() => showGate("连不上控制台，请稍后再试"));
  else showGate("");
}

if (typeof document !== "undefined" && document.getElementById("app")) start();
