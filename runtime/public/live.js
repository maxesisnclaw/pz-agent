// Shared helpers of the two stream pages (/overlay and /standby). Plain module, no build step.
// The token is never part of any page file: OBS opens the page with ?token=... (or the viewer's own localStorage copy).

const TOKEN_KEY = "pz-control-token";

export function tokenFromLocation(search, stored = "") {
  const given = new URLSearchParams(search || "").get("token");
  return given && given.trim() ? given.trim() : stored || "";
}

const two = (value) => String(value).padStart(2, "0");

/** "2026-11-28T09:19:00.000Z" -> "09:19" on the clock of the machine showing the page. */
export function clockOfIso(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

export const realClock = (now = new Date()) => `${two(now.getHours())}:${two(now.getMinutes())}`;

/** Game time as the pages write it; no game day yet means no number is invented. */
export function gameClockText(day, clock) {
  if (!Number.isFinite(day) || day < 1 || typeof clock !== "string" || !/^\d{1,2}:\d{2}$/.test(clock)) return "游戏时间未知";
  return `游戏第 ${day} 天 ${clock}`;
}

/**
 * How long the shift lasted, in the units the owner reads it in: whole minutes below an hour, whole hours and the rest
 * above it — rounded to the nearest minute (a shift of 59 min 40 s is "1 小时", not "59 分钟") and without a trailing
 * "0 分" (2 h exactly is "2 小时").
 */
export function formatDuration(ms) {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return "不足 1 分钟";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}

export function truncate(text, max) {
  const chars = [...String(text ?? "")];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

export function percentText(value) {
  return value === null || value === undefined ? "-" : `${value}%`;
}

/** Tokens in millions, always two decimals: `0.48M`. */
export const millionsText = (value) => `${(Number.isFinite(value) ? value : 0).toFixed(2)}M`;

/** Money in the configured currency, always two decimals: `¥1.42`, `$0.20`. */
export const moneyText = (symbol, value) => `${symbol ?? ""}${(Number.isFinite(value) ? value : 0).toFixed(2)}`;

/** `04:32` from whole seconds (never below 00:00). */
export function countdownText(seconds) {
  const left = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${two(Math.floor(left / 60))}:${two(left % 60)}`;
}

/** Tiny element builder: tag, class and text (never HTML). */
export function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Live data for a page: one first read, then the event stream with a slow read as backstop.
 * `onProblem` gets a short plain-Chinese reason when the token is missing or refused or the server cannot be reached.
 */
export function connectLive({ token, onStatus, onProblem, fetchImpl = globalThis.fetch?.bind(globalThis), EventSourceImpl = globalThis.EventSource }) {
  if (!token) {
    onProblem("缺少访问令牌，请在网址后面加上 ?token=你的令牌");
    return { close() {} };
  }
  let source = null;
  let closed = false;
  const read = async () => {
    try {
      const response = await fetchImpl("/control/status", { headers: { Authorization: `Bearer ${token}` } });
      if (response.status === 401) {
        onProblem("访问令牌不对");
        return;
      }
      const data = await response.json();
      if (!closed && data.broadcast) onStatus(data);
    } catch {
      onProblem("连不上控制服务");
    }
  };
  void read();
  if (EventSourceImpl) {
    source = new EventSourceImpl(`/control/events?token=${encodeURIComponent(token)}`);
    source.addEventListener("status", (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.broadcast) onStatus(data);
      } catch {
        // a damaged frame is skipped; the next one repairs the picture
      }
    });
  }
  const backstop = setInterval(read, 15000);
  return {
    close() {
      closed = true;
      clearInterval(backstop);
      source?.close();
    },
  };
}

export { TOKEN_KEY };
