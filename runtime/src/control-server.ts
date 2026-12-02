import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Alert, AlertLog } from "./alerts";
import type { BridgeApi, BuildingEntry } from "./bridge-types";
import { BridgeError } from "./bridge-client";
import { RUNTIME_ROOT } from "./config";
import type { EventQueue } from "./events";
import type { ExploredBuildings } from "./explored";
import type { FeedLog } from "./feed";
import type { L1Engine } from "./l1-engine";
import type { BrainSurface } from "./l2-brain";
import { buildBroadcast, type DanmakuReplyView } from "./broadcast";
import type { ChangelogView } from "./changelog";
import type { DanmakuStatus } from "./bilibili-danmaku";
import type { MaintainerPingStatus } from "./maintainer-ping";
import type { GenerationStatus } from "./generations";
import type { ReflexSurface } from "./reflex-script/surface";
import type { EvolutionMonitorStatus } from "./evolution-monitor";
import type { AnomalyWatchStatus } from "./anomaly-watch";
import { silentLog, type LogFn } from "./infra";
import type { ObsController } from "./obs-controller";
import type { LivehimeLink, LivehimeStreamStatus } from "./livehime-ipc";
import type { ShiftTracker } from "./shift";
import type { CostWindow } from "./token-cost";
import { FieldLockedError, PolicyError, STRATEGY_FIELDS, type PolicyStore, type StrategyField } from "./policy";
import { safehouseFromState, scanStorage } from "./safehouse";
import { buildCharacterView, buildRadar, currentActionLabel, strategyView } from "./view";

export interface ControlDeps {
  token: string;
  engine: L1Engine;
  brain: BrainSurface;
  policy: PolicyStore;
  events: EventQueue;
  alerts: AlertLog;
  /** Rolling 24 h model spend, shown in the status and the SSE stream. */
  cost24h?: () => CostWindow;
  /** Generation, respawn countdown and the four-column brief, shown in the status and the SSE stream. */
  generation?: () => GenerationStatus;
  /** Needed for the routes that look at the game (set-safehouse-here, buildings). */
  bridge?: BridgeApi;
  /** Defaults to the engine's own feed. */
  feed?: FeedLog;
  /** Defaults to the engine's own ledger. */
  explored?: ExploredBuildings;
  /** Defaults to the engine's own shift statistics. */
  shift?: ShiftTracker;
  /** OBS scene controller (absent or switched off: `obs.enabled` is false in the status). */
  obs?: ObsController;
  /** Livehime IPC and the streaming link behind `/control/stream/*`; absent = those routes answer 501. */
  livehime?: LivehimeLink;
  /** Bilibili live-room danmaku: the connection's state (`/control/status` → `danmaku`) and the reply card the overlay shows; absent = off. */
  danmaku?: { status: () => DanmakuStatus; reply: () => DanmakuReplyView | null };
  /** Maintainer doorbell state for `/control/status` → `maintainerPing` (no url, tag or token); absent = off. */
  maintainerPing?: () => MaintainerPingStatus;
  /** The 4 Hz script layer: `/control/status` → `reflex`, `GET /control/reflex`, `POST /control/reflex/rollback`; absent = 501 on the two routes. */
  reflex?: ReflexSurface;
  /** Cross-generation health for `/control/status` → `evolutionMonitor` (read-only); absent = null. */
  evolutionMonitor?: () => EvolutionMonitorStatus;
  /** The single-life anomaly watch for `/control/status` → `anomalyWatch` (read-only, numbers only); absent = null. */
  anomalyWatch?: () => AnomalyWatchStatus;
  /** The release notes of this build (`changelog.json`, read at daemon start): the overlay's version card. */
  changelog?: ChangelogView | null;
  log?: LogFn;
  /** Called by POST /control/shutdown after the reply has been sent. */
  shutdown?: () => void;
  /** Where the page files live (defaults to runtime/public). */
  publicDir?: string;
  /** How often an open page gets a fresh picture of the character and the radar. */
  statusIntervalMs?: number;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

function tokenMatches(given: string | null | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `Authorization: Bearer <token>`; the live event stream (which a browser cannot give headers) may use `?token=`. */
function authorized(request: Request, url: URL, token: string): boolean {
  const match = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "");
  if (match && tokenMatches(match[1], token)) return true;
  return url.pathname === "/control/events" && tokenMatches(url.searchParams.get("token"), token);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new SyntaxError("body must be a JSON object");
  return parsed as Record<string, unknown>;
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  // the two stream pages for OBS browser sources: page files carry no secret, the token comes in the address (?token=)
  "/overlay": { file: "overlay.html", type: "text/html; charset=utf-8" },
  "/overlay.html": { file: "overlay.html", type: "text/html; charset=utf-8" },
  "/standby": { file: "standby.html", type: "text/html; charset=utf-8" },
  "/standby.html": { file: "standby.html", type: "text/html; charset=utf-8" },
  "/live.js": { file: "live.js", type: "text/javascript; charset=utf-8" },
  "/live.css": { file: "live.css", type: "text/css; charset=utf-8" },
  "/overlay.js": { file: "overlay.js", type: "text/javascript; charset=utf-8" },
  "/overlay.css": { file: "overlay.css", type: "text/css; charset=utf-8" },
  "/standby.js": { file: "standby.js", type: "text/javascript; charset=utf-8" },
  "/standby.css": { file: "standby.css", type: "text/css; charset=utf-8" },
};

const PAGE_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function serveStatic(pathname: string, publicDir: string): Response | null {
  const entry = STATIC_FILES[pathname];
  if (!entry) return null;
  const path = join(publicDir, entry.file);
  if (!existsSync(path)) return new Response(`missing ${entry.file}`, { status: 404 });
  return new Response(readFileSync(path), { headers: { "Content-Type": entry.type, ...PAGE_SECURITY_HEADERS } });
}

const BUILDINGS_CACHE_MS = 15_000;

/** Request handler for the remote control surface; separated from Bun.serve so tests can call it directly. */
export function createControlHandler(deps: ControlDeps): (request: Request) => Promise<Response> {
  const log = deps.log ?? silentLog;
  const { engine, brain, policy, events, alerts, bridge } = deps;
  const feed = deps.feed ?? engine.feed;
  const explored = deps.explored ?? engine.explored;
  const shift = deps.shift ?? engine.shift;
  const obs = deps.obs;
  const livehime = deps.livehime;
  const publicDir = deps.publicDir ?? join(RUNTIME_ROOT, "public");
  const statusIntervalMs = deps.statusIntervalMs ?? 2_000;
  const livehimeOff: LivehimeStreamStatus = { enabled: false, role: "idle", connected: false, streaming: false, lastError: null, lastAddrPresent: false };
  const danmakuOff: DanmakuStatus = { enabled: false, connected: false, roomId: null, authenticated: false, loggedIn: false, received: 0, framesRx: 0, cmdTypes: {}, lastFrameAt: null, popularity: null, lastError: null };

  // ---- nearby houses (cached: the radar and the buildings route share one bridge call) ----------------------------------
  let buildingsCache: { at: number; list: BuildingEntry[]; radius: number } = { at: 0, list: [], radius: 0 };
  const refreshBuildings = async (force = false, radius?: number): Promise<BuildingEntry[]> => {
    if (!bridge || !engine.isOnline) return buildingsCache.list;
    const wanted = Math.min(120, Math.max(10, Math.ceil(radius ?? policy.get().scavengeRadius + 10)));
    if (!force && Date.now() - buildingsCache.at < BUILDINGS_CACHE_MS && buildingsCache.radius >= wanted) return buildingsCache.list;
    try {
      buildingsCache = { at: Date.now(), list: (await bridge.buildings(wanted)).buildings, radius: wanted };
    } catch (error) {
      log("control_buildings_failed", { error: (error as Error).message });
    }
    return buildingsCache.list;
  };

  // ---- what an open page is shown ---------------------------------------------------------------------------------------
  const livePicture = () => {
    const engineStatus = engine.status();
    const state = engine.latestState();
    const current = policy.get();
    const cost24h = deps.cost24h?.() ?? null;
    const generation = deps.generation?.() ?? null;
    return {
      time: new Date().toISOString(),
      paused: engineStatus.paused,
      online: engineStatus.online,
      view: buildCharacterView(engineStatus, state, current),
      radar: buildRadar(state, current, buildingsCache.list, explored),
      task: engineStatus.task ? { kind: engineStatus.task.kind, label: currentActionLabel(engineStatus.task), startedAt: engineStatus.task.startedAt } : null,
      alertsUnread: alerts.unread().length,
      broadcast: buildBroadcast({ status: engineStatus, state, policy: current, feed: feed.recent(120), explored, shift: shift.summary(), cost24h, generation, danmakuReply: deps.danmaku?.reply() ?? null, changelog: deps.changelog ?? null, macroGoal: engineStatus.macroGoal, actionToasts: engineStatus.actionToasts }),
      obs: obs ? obs.status() : { enabled: false, connected: false, currentScene: null, targetScene: null },
      /** Livehime link state; the stream key itself is never part of it. */
      livehime: livehime ? livehime.status() : livehimeOff,
      /** Live-room danmaku link (no cookie, no token in it). */
      danmaku: deps.danmaku ? deps.danmaku.status() : danmakuOff,
      /** Maintainer doorbell: whether it is wired to an endpoint, how often it rang, when last. */
      maintainerPing: deps.maintainerPing ? deps.maintainerPing() : { enabled: false, count: 0, lastAt: null, cooldownSec: 0 },
      /** Model spend of the last 24 h (`token-usage.jsonl`), and the generation/respawn state. */
      cost24h,
      generation,
    };
  };

  const status = (ack: boolean) => {
    const l1 = engine.status();
    const { character, ...l1Rest } = l1;
    const unread = alerts.unread();
    const body = {
      ok: true,
      character,
      l1: l1Rest,
      l2: brain.status(),
      alerts: { unreadCount: unread.length, unread },
      policy: policy.get(),
      ...livePicture(),
      strategy: strategyView(policy.get()),
      reflex: deps.reflex?.status() ?? null,
      /** Cross-generation health: how many lives the monitor has seen and when it last rang (read-only). */
      evolutionMonitor: deps.evolutionMonitor ? deps.evolutionMonitor() : null,
      /** The single-life self-check: what it has seen, how far a no-wound health decline has got, and the last thing it rang about (read-only). */
      anomalyWatch: deps.anomalyWatch ? deps.anomalyWatch() : null,
      feed: feed.recent(120),
      neighborhood: { summary: explored.summary(), ledger: explored.list() },
    };
    if (ack) alerts.markAllRead();
    return body;
  };

  // ---- the live stream --------------------------------------------------------------------------------------------------
  const eventStream = (request: Request): Response => {
    const encoder = new TextEncoder();
    const cleanups: Array<() => void> = [];
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            close();
          }
        };
        const comment = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`: ${text}\n\n`));
          } catch {
            close();
          }
        };
        controller.enqueue(encoder.encode("retry: 3000\n\n"));
        send("hello", { ok: true, time: new Date().toISOString() });
        send("status", livePicture());
        send("policy", strategyView(policy.get()));
        send("feed_snapshot", feed.recent(120));
        cleanups.push(feed.onPush((item) => send("feed", item)));
        cleanups.push(policy.onChange(() => send("policy", strategyView(policy.get()))));
        cleanups.push(alerts.onPush((alert: Alert) => send("alert", alert)));
        cleanups.push(engine.onChange(() => send("status", livePicture())));
        const statusTimer = setInterval(() => {
          void refreshBuildings().then(() => send("status", livePicture()));
        }, statusIntervalMs);
        const pingTimer = setInterval(() => comment("ping"), 15_000);
        cleanups.push(() => clearInterval(statusTimer), () => clearInterval(pingTimer));
        request.signal.addEventListener("abort", close, { once: true });
        void refreshBuildings().then(() => send("status", livePicture()));
      },
      cancel: close,
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
  };

  // alerts also appear in the action feed so the owner reads one timeline
  alerts.onPush((alert) => feed.push("assistant", `提醒：${alert.text}`));

  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" || request.method === "HEAD") {
      const page = serveStatic(url.pathname, publicDir);
      if (page) return page;
    }
    if (!url.pathname.startsWith("/control/")) return json(404, { ok: false, error: "not_found" });
    if (!authorized(request, url, deps.token)) return json(401, { ok: false, error: "unauthorized" });
    const route = `${request.method} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /control/status":
          await refreshBuildings();
          return json(200, status(url.searchParams.get("ack") === "1"));

        case "GET /control/events":
          return eventStream(request);

        case "GET /control/reflex": {
          if (!deps.reflex) return json(501, { ok: false, error: "no_reflex" });
          return json(200, { ok: true, ...deps.reflex.detail({ full: url.searchParams.get("full") === "1", gate: url.searchParams.get("gate") !== "0" }) });
        }

        case "POST /control/reflex/rollback": {
          if (!deps.reflex) return json(501, { ok: false, error: "no_reflex" });
          const body = await readJson(request);
          const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 120) : "手动回滚";
          const result = deps.reflex.rollback(reason);
          if (!result) return json(409, { ok: false, error: "nothing_to_roll_back", message: "已经是出厂版本，没有更早的版本可退", reflex: deps.reflex.status() });
          feed.push("assistant", `应急反应已手动退回 v${result.to}`, { tag: "system" });
          log("control_reflex_rollback", { ...result });
          return json(200, { ok: true, rolledBack: result, reflex: deps.reflex.status() });
        }

        case "GET /control/buildings": {
          if (!bridge) return json(501, { ok: false, error: "no_bridge" });
          const radius = Number(url.searchParams.get("radius") ?? NaN);
          const list = await refreshBuildings(true, Number.isFinite(radius) ? radius : undefined);
          const buildings = list.map((building) => ({
            defId: building.defId,
            buildingId: building.buildingId,
            x: building.centerX,
            y: building.centerY,
            distance: building.distance,
            residential: building.residential,
            roomTypes: building.roomTypes,
            status: explored.statusOf(building.defId),
            note: explored.get(building.defId)?.note ?? null,
            zombiesInside: building.zombiesInside,
            zombiesAround: building.zombiesAround6,
            entrances: { doors: building.entrances.doors, doorsUnlocked: building.entrances.doorsUnlocked, windows: building.entrances.windows, windowsClimbable: building.entrances.windowsClimbable },
          }));
          return json(200, { ok: true, online: engine.isOnline, count: buildings.length, buildings, summary: explored.summary(), ledger: explored.list() });
        }

        case "POST /control/set_safehouse_here": {
          if (!bridge) return json(501, { ok: false, error: "no_bridge" });
          const body = await readJson(request);
          let state;
          try {
            state = await bridge.state();
          } catch (error) {
            if (error instanceof BridgeError && error.notInGame) return json(409, { ok: false, error: "not_in_game", message: "游戏不在可操作的状态" });
            throw error;
          }
          const radius = typeof body.radius === "number" ? body.radius : undefined;
          const safehouse = safehouseFromState(state, { name: typeof body.name === "string" ? body.name : undefined, radius });
          const containers = (await bridge.containers(Math.min(24, Math.ceil(safehouse.radius + 4)))).containers;
          const scan = scanStorage(containers, policy.get().storageMap, safehouse, safehouse.radius, policy.get().hardSafety.forbiddenApplianceTypes);
          const change = policy.update({ safehouse, storageMap: scan.storageMap }, "control");
          feed.push("assistant", `已把当前位置设为${safehouse.name}，登记了${scan.summary.reduce((sum, entry) => sum + entry.containers, 0)}个收纳点`);
          log("control_set_safehouse_here", { version: change.next.version, safehouse, pinned: scan.summary });
          return json(200, { ok: true, version: change.next.version, safehouse, storage: scan.summary, containersConsidered: scan.considered });
        }

        case "POST /control/policy": {
          const body = await readJson(request);
          const change = body.replace === true ? policy.replace(body.policy, "control") : policy.update(body.policy ?? body, "control");
          log("control_policy", { version: change.next.version, changedKeys: change.changedKeys });
          return json(200, { ok: true, version: change.next.version, changedKeys: change.changedKeys });
        }

        case "POST /control/policy/lock": {
          const body = await readJson(request);
          let locks: Partial<Record<StrategyField, boolean>>;
          if (body.locks && typeof body.locks === "object" && !Array.isArray(body.locks)) locks = body.locks as Partial<Record<StrategyField, boolean>>;
          else if (typeof body.field === "string" && typeof body.locked === "boolean") locks = { [body.field]: body.locked } as Partial<Record<StrategyField, boolean>>;
          else return json(400, { ok: false, error: "bad_request", message: `send {"field": one of ${STRATEGY_FIELDS.join("/")}, "locked": true|false} or {"locks": {...}}` });
          const change = policy.setLocks(locks, "control");
          log("control_policy_lock", { locks, changedKeys: change.changedKeys });
          return json(200, { ok: true, version: change.next.version, locks: change.next.locks });
        }

        case "POST /control/directive": {
          const body = await readJson(request);
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) return json(400, { ok: false, error: "text is required" });
          events.push({ kind: "DIRECTIVE", text, stateSeq: engine.stateSeq, at: Date.now() });
          feed.push("user", text);
          log("control_directive", { text });
          return json(200, { ok: true, queued: true });
        }

        case "POST /control/compact_when_safe": {
          const body = await readJson(request);
          const flag = brain.requestCompactWhenSafe(typeof body.reason === "string" ? body.reason : "control request");
          return json(200, { ok: true, ...flag, note: "compaction waits until the character is home with no threat" });
        }

        case "POST /control/pause":
          await engine.pause();
          feed.push("assistant", "已暂停代管，键盘交还给你", { tag: "system" });
          return json(200, { ok: true, paused: true });

        case "POST /control/resume":
          engine.resume();
          brain.kick();
          feed.push("assistant", "已恢复代管", { tag: "system" });
          return json(200, { ok: true, paused: false });

        case "POST /control/safe_logout": {
          const body = await readJson(request);
          const reason = typeof body.reason === "string" ? body.reason : "control request";
          const result = await engine.safeLogout(`control: ${reason}`);
          const { ok, ...rest } = result;
          feed.push("assistant", ok ? "已安全退服" : "安全退服没有成功，请手动处理", { tag: "system" });
          return json(ok ? 200 : 502, { ok, ...rest });
        }

        case "POST /control/obs/scene": {
          const body = await readJson(request);
          const scene = typeof body.scene === "string" ? body.scene.trim() : "";
          if (!scene) return json(400, { ok: false, error: "bad_request", message: "send {\"scene\": \"ai\" | \"human\" | \"standby\" | a configured scene name}" });
          if (!obs) return json(409, { ok: false, error: "obs_disabled", message: "OBS_WS_URL is not set" });
          const result = await obs.manualSwitch(scene);
          const code = result.ok ? 200 : result.error === "unknown_scene" ? 400 : result.error === "privacy_blocked" ? 409 : result.error === "obs_refused" ? 502 : 409;
          return json(code, { ...result, obs: obs.status() });
        }

        case "POST /control/stream/start": {
          if (!livehime) return json(501, { ok: false, error: "no_livehime" });
          const result = await livehime.start();
          if (result.ok) log("control_stream_start", { server: result.server });
          else log("control_stream_start_refused", { error: result.error, message: result.message });
          const code = result.ok ? 200 : result.error === "obs_refused" ? 502 : result.error === "timeout" ? 504 : 409;
          return json(code, { ...result, livehime: livehime.status() });
        }

        case "POST /control/stream/stop": {
          if (!livehime) return json(501, { ok: false, error: "no_livehime" });
          const result = await livehime.stop();
          log(result.ok ? "control_stream_stop" : "control_stream_stop_refused", { ok: result.ok, error: result.error });
          const code = result.ok ? 200 : result.error === "obs_refused" ? 502 : 409;
          return json(code, { ...result, livehime: livehime.status() });
        }

        case "POST /control/livehime/ping": {
          if (!livehime) return json(501, { ok: false, error: "no_livehime" });
          const body = await readJson(request);
          const timeoutMs = typeof body.timeoutMs === "number" ? Math.min(30_000, Math.max(50, body.timeoutMs)) : undefined;
          const result = await livehime.ping(timeoutMs);
          return json(result.ok ? 200 : result.error === "timeout" ? 504 : 409, result);
        }

        case "POST /control/shutdown":
          setTimeout(() => deps.shutdown?.(), 50);
          return json(200, { ok: true, shuttingDown: true });

        default:
          return json(404, { ok: false, error: "not_found", route });
      }
    } catch (error) {
      if (error instanceof FieldLockedError) return json(409, { ok: false, error: "field_locked", fields: error.fields });
      if (error instanceof PolicyError) return json(400, { ok: false, error: "invalid_policy", issues: error.issues });
      if (error instanceof SyntaxError) return json(400, { ok: false, error: "bad_json", message: error.message });
      log("control_error", { route, error: (error as Error).message });
      return json(500, { ok: false, error: "internal", message: (error as Error).message });
    }
  };
}

export function startControlServer(deps: ControlDeps & { host: string; port: number }) {
  const handler = createControlHandler(deps);
  return Bun.serve({
    hostname: deps.host,
    port: deps.port,
    // the live stream stays open for hours: switch Bun's idle timer off for that one request
    fetch(request, server) {
      if (new URL(request.url).pathname === "/control/events") server.timeout(request, 0);
      return handler(request);
    },
  });
}
