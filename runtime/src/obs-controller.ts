import { createHash } from "node:crypto";
import { silentLog, type LogFn } from "./infra";

/**
 * OBS WebSocket v5 client that keeps the stream on the right scene. Zero packages: Bun's own WebSocket and node:crypto.
 *
 * Privacy rule (hard): the game scenes are only ever shown while the bridge answers, the client reports `inGame` with
 * game state `IngameState`, and the character has not logged out. Everything else (main menu, loading, a dropped
 * connection, a safe logout, an unreachable bridge) cuts to the standby scene at once. OBS being off, unconfigured,
 * unreachable or refusing a request never blocks or throws into the game loop; the client retries with exponential
 * backoff and re-applies the wanted scene as soon as it is identified again.
 */

export interface ObsConfig {
  /** `ws://host:port`; null = the controller is switched off. */
  url: string | null;
  password: string | null;
  sceneAi: string;
  sceneHuman: string;
  sceneStandby: string;
}

export function loadObsConfig(read: (key: string) => string | undefined): ObsConfig {
  const text = (key: string, fallback: string | null): string | null => {
    const value = read(key)?.trim();
    return value ? value : fallback;
  };
  return {
    url: text("OBS_WS_URL", null),
    password: text("OBS_WS_PASSWORD", null),
    sceneAi: text("OBS_SCENE_AI", "PZ-AI-Live")!,
    sceneHuman: text("OBS_SCENE_HUMAN", "PZ-Human-Live")!,
    sceneStandby: text("OBS_SCENE_STANDBY", "PZ-Standby")!,
  };
}

export interface SceneInput {
  bridgeReachable: boolean;
  inGame: boolean;
  gameState: string;
  loggedOut: boolean;
  paused: boolean;
  /**
   * The character is dead (or the generation cycle is between lives). While the death countdown runs the game still reports
   * `IngameState` with `playerDead: true`; without this flag the next tick cut the stream back to the game scene.
   */
  dead?: boolean;
}

export type SceneKind = "ai" | "human" | "standby";

/** The one rule that decides what the audience may see. */
export function sceneKindFor(input: SceneInput | null): SceneKind {
  if (!input) return "standby";
  if (input.dead === true) return "standby";
  if (!input.bridgeReachable || input.inGame !== true || input.gameState !== "IngameState" || input.loggedOut) return "standby";
  return input.paused ? "human" : "ai";
}

export const sceneNameFor = (kind: SceneKind, config: Pick<ObsConfig, "sceneAi" | "sceneHuman" | "sceneStandby">): string => (kind === "ai" ? config.sceneAi : kind === "human" ? config.sceneHuman : config.sceneStandby);

/** obs-websocket 5.x: `secret = b64(sha256(password + salt))`, `auth = b64(sha256(secret + challenge))`. */
export function obsAuthString(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256").update(password + salt).digest("base64");
  return createHash("sha256").update(secret + challenge).digest("base64");
}

export interface ObsStatus {
  enabled: boolean;
  connected: boolean;
  currentScene: string | null;
  targetScene: string | null;
}

export interface ObsReply {
  ok: boolean;
  code: number;
  comment?: string;
  data?: Record<string, unknown>;
}

export interface ObsStreamStatus extends ObsReply {
  active?: boolean;
  reconnecting?: boolean;
  timecode?: string | null;
}

export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface ObsDeps {
  config: ObsConfig;
  log?: LogFn;
  /** Tests substitute a socket; the default opens a real `obswebsocket.json` WebSocket. */
  createSocket?: (url: string) => SocketLike;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  requestTimeoutMs?: number;
  /** After a refused scene change the same scene is not asked for again for this long. */
  retryAfterFailureMs?: number;
  /** How long a manual scene choice holds against the automatic one (never against standby). */
  manualHoldMs?: number;
  now?: () => number;
}

/** obs-websocket event subscription bit for the Scenes category (CurrentProgramSceneChanged). */
const EVENT_SUBSCRIPTION_SCENES = 1 << 2;
const RPC_VERSION = 1;

interface Pending {
  resolve: (reply: { ok: boolean; code: number; comment?: string; data?: Record<string, unknown> }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ObsController {
  private readonly config: ObsConfig;
  private readonly log: LogFn;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly requestTimeoutMs: number;
  private readonly retryAfterFailureMs: number;
  private readonly manualHoldMs: number;
  private readonly now: () => number;

  private socket: SocketLike | null = null;
  private identified = false;
  private stopped = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, Pending>();
  private nextRequest = 1;
  private loggedDown = false;
  /** The scene's game-capture source, found once and kept until OBS says it is gone. */
  private gameSource: string | null = null;

  private input: SceneInput | null = null;
  private current: string | null = null;
  private inFlight = new Set<string>();
  private failed: { scene: string; at: number } | null = null;
  private hold: { scene: string; until: number } | null = null;
  /** Every scene change request that was sent, for tests and the status page (not the log). */
  readonly sent: string[] = [];

  constructor(deps: ObsDeps) {
    this.config = deps.config;
    this.log = deps.log ?? silentLog;
    this.createSocket = deps.createSocket ?? ((url) => new WebSocket(url, "obswebsocket.json") as unknown as SocketLike);
    this.backoffBaseMs = deps.backoffBaseMs ?? 1_000;
    this.backoffMaxMs = deps.backoffMaxMs ?? 30_000;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 5_000;
    this.retryAfterFailureMs = deps.retryAfterFailureMs ?? 5_000;
    this.manualHoldMs = deps.manualHoldMs ?? 30_000;
    this.now = deps.now ?? (() => Date.now());
  }

  get enabled(): boolean {
    return this.config.url !== null;
  }

  // ---- what the audience may see ---------------------------------------------------------------------------------

  /** Called with every change of the game's state; cheap, never throws, never waits for OBS. */
  update(input: SceneInput): void {
    this.input = input;
    this.apply();
  }

  /** The scene that should be on air right now (a live manual choice counts unless the rule says standby). Before the first update it is standby. */
  targetScene(): string | null {
    const kind = sceneKindFor(this.input);
    if (kind !== "standby" && this.hold && this.hold.until > this.now()) return this.hold.scene;
    return sceneNameFor(kind, this.config);
  }

  status(): ObsStatus {
    return { enabled: this.enabled, connected: this.identified, currentScene: this.current, targetScene: this.targetScene() };
  }

  /**
   * Manual switch for testing. `scene` is `ai`, `human`, `standby` or one of the three configured scene names.
   * A game scene is refused while the rule says standby; a manual game scene holds for a short while against the
   * automatic choice (standby always wins at once).
   */
  async manualSwitch(scene: string): Promise<{ ok: true; scene: string; held: boolean } | { ok: false; error: "obs_disabled" | "obs_not_connected" | "unknown_scene" | "privacy_blocked" | "obs_refused"; message: string }> {
    const names: Record<string, SceneKind> = { ai: "ai", human: "human", standby: "standby", [this.config.sceneAi]: "ai", [this.config.sceneHuman]: "human", [this.config.sceneStandby]: "standby" };
    const kind = names[scene];
    if (!kind) return { ok: false, error: "unknown_scene", message: `scene must be ai, human, standby or one of ${this.config.sceneAi} / ${this.config.sceneHuman} / ${this.config.sceneStandby}` };
    if (!this.enabled) return { ok: false, error: "obs_disabled", message: "OBS_WS_URL is not set" };
    if (!this.identified) return { ok: false, error: "obs_not_connected", message: "OBS is not connected" };
    const name = sceneNameFor(kind, this.config);
    const automatic = sceneKindFor(this.input);
    if (kind !== "standby" && automatic === "standby") return { ok: false, error: "privacy_blocked", message: "the game is not in a playable session; only the standby scene may be shown" };
    const held = kind !== "standby" && kind !== automatic;
    this.hold = held ? { scene: name, until: this.now() + this.manualHoldMs } : null;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = held ? setTimeout(() => this.apply(), this.manualHoldMs + 20) : null;
    const reply = await this.setScene(name);
    if (!reply.ok) return { ok: false, error: "obs_refused", message: reply.comment ?? `OBS answered code ${reply.code}` };
    return { ok: true, scene: name, held };
  }

  // ---- streaming --------------------------------------------------------------------------------------------------

  async getStreamStatus(): Promise<ObsStreamStatus> {
    const reply = await this.request("GetStreamStatus", {});
    if (!reply.ok) return reply;
    const data = reply.data ?? {};
    return {
      ...reply,
      active: data.outputActive === true,
      reconnecting: data.outputReconnecting === true,
      timecode: typeof data.outputTimecode === "string" ? data.outputTimecode : null,
    };
  }

  /** obs-websocket v5 `SetStreamServiceSettings` for a custom RTMP endpoint, as Livehime hands it over. */
  async setCustomRtmpStream(server: string, key: string): Promise<ObsReply> {
    return await this.request("SetStreamServiceSettings", { streamServiceType: "rtmp_custom", streamServiceSettings: { server, key } });
  }

  async startStream(): Promise<ObsReply> {
    return await this.request("StartStream", {});
  }

  async stopStream(): Promise<ObsReply> {
    return await this.request("StopStream", {});
  }

  // ---- the clean game picture -------------------------------------------------------------------------------------

  /** The scene's capture source that carries the game itself (no overlay): the first enabled game / window / screen capture. */
  async findGameSource(): Promise<string | null> {
    const reply = await this.request("GetSceneItemList", { sceneName: this.config.sceneAi });
    if (!reply.ok) return null;
    const items = (reply.data?.sceneItems as Array<{ sourceName?: string; inputKind?: string; sceneItemEnabled?: boolean }> | undefined) ?? [];
    const capture = items.find((item) => item.sceneItemEnabled !== false && typeof item.sourceName === "string" && /^(game_capture|window_capture|monitor_capture|xcomposite_input|screen_capture)$/.test(item.inputKind ?? ""));
    return capture?.sourceName ?? null;
  }

  /**
   * One still of the game source alone (`GetSourceScreenshot`: rendered by OBS from its own copy of the frame, so the game's
   * main thread is never touched and the overlay is not in it). Never throws: OBS being off or slow comes back as `ok: false`.
   */
  async gameScreenshot(options: { width: number; height: number; quality: number; timeoutMs: number }): Promise<{ ok: true; base64: string; mimeType: "image/jpeg"; source: string } | { ok: false; why: string }> {
    if (!this.enabled || !this.identified) return { ok: false, why: "obs_not_connected" };
    try {
      const deadline = this.now() + options.timeoutMs;
      if (!this.gameSource) this.gameSource = await this.findGameSource();
      if (!this.gameSource) return { ok: false, why: "no_game_source" };
      const remaining = Math.max(200, deadline - this.now());
      const reply = await this.request("GetSourceScreenshot", { sourceName: this.gameSource, imageFormat: "jpeg", imageWidth: options.width, imageHeight: options.height, imageCompressionQuality: options.quality }, remaining);
      if (!reply.ok) {
        // a renamed / removed source is looked up again next time
        if (reply.code === 600 || reply.code === 601) this.gameSource = null;
        return { ok: false, why: reply.comment ?? `obs_code_${reply.code}` };
      }
      const imageData = reply.data?.imageData;
      if (typeof imageData !== "string") return { ok: false, why: "no_image_data" };
      const base64 = imageData.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
      return base64 === "" ? { ok: false, why: "empty_image" } : { ok: true, base64, mimeType: "image/jpeg", source: this.gameSource };
    } catch (error) {
      return { ok: false, why: (error as Error).message };
    }
  }

  // ---- connection -------------------------------------------------------------------------------------------------

  start(): void {
    if (!this.enabled || this.socket || this.stopped) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of [this.reconnectTimer, this.retryTimer, this.holdTimer]) if (timer) clearTimeout(timer);
    this.reconnectTimer = this.retryTimer = this.holdTimer = null;
    this.teardown();
  }

  private connect(): void {
    if (this.stopped || !this.config.url) return;
    let socket: SocketLike;
    try {
      socket = this.createSocket(this.config.url);
    } catch (error) {
      this.markDown(`cannot open ${this.config.url}: ${(error as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onmessage = (event) => this.onMessage(socket, event.data);
    socket.onerror = () => undefined; // the close that follows carries the news
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.teardown();
      this.markDown("connection closed");
      this.scheduleReconnect();
    };
  }

  private teardown(): void {
    const socket = this.socket;
    this.socket = null;
    this.identified = false;
    this.current = null;
    this.inFlight.clear();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 0, comment: "connection lost" });
      this.pending.delete(id);
    }
    if (socket) {
      socket.onmessage = socket.onclose = socket.onerror = socket.onopen = null;
      try {
        socket.close();
      } catch {
        // already gone
      }
    }
  }

  private markDown(why: string): void {
    if (this.loggedDown) return;
    this.loggedDown = true;
    this.log("obs_unavailable", { why });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(socket: SocketLike, op: number, data: Record<string, unknown>): void {
    socket.send(JSON.stringify({ op, d: data }));
  }

  private onMessage(socket: SocketLike, raw: unknown): void {
    if (this.socket !== socket) return;
    let message: { op: number; d: Record<string, any> };
    try {
      message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer));
    } catch {
      return;
    }
    switch (message.op) {
      case 0: {
        // Hello: answer with Identify, adding the salted challenge response when OBS asks for a password
        const identify: Record<string, unknown> = { rpcVersion: Math.min(RPC_VERSION, Number(message.d.rpcVersion ?? RPC_VERSION)), eventSubscriptions: EVENT_SUBSCRIPTION_SCENES };
        const auth = message.d.authentication as { challenge: string; salt: string } | undefined;
        if (auth) {
          if (!this.config.password) {
            this.markDown("OBS asks for a password and OBS_WS_PASSWORD is not set");
            this.teardown();
            this.scheduleReconnect();
            return;
          }
          identify.authentication = obsAuthString(this.config.password, auth.salt, auth.challenge);
        }
        this.send(socket, 1, identify);
        return;
      }
      case 2:
        this.identified = true;
        this.attempt = 0;
        if (this.loggedDown) this.log("obs_connected", {});
        this.loggedDown = false;
        void this.request("GetCurrentProgramScene", {}).then((reply) => {
          if (reply.ok && typeof reply.data?.currentProgramSceneName === "string") this.current = reply.data.currentProgramSceneName;
          this.apply(); // whatever was on air while we were away is replaced by what the rule says now
        });
        return;
      case 5:
        if (message.d.eventType === "CurrentProgramSceneChanged" && typeof message.d.eventData?.sceneName === "string") {
          this.current = message.d.eventData.sceneName;
          this.apply();
        }
        return;
      case 7: {
        const pending = this.pending.get(String(message.d.requestId));
        if (!pending) return;
        this.pending.delete(String(message.d.requestId));
        clearTimeout(pending.timer);
        const status = (message.d.requestStatus ?? {}) as { result?: boolean; code?: number; comment?: string };
        pending.resolve({ ok: status.result === true, code: status.code ?? 0, comment: status.comment, data: message.d.responseData });
        return;
      }
      default:
    }
  }

  private request(type: string, data: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<{ ok: boolean; code: number; comment?: string; data?: Record<string, unknown> }> {
    return new Promise((resolve) => {
      const socket = this.socket;
      if (!socket || !this.identified) {
        resolve({ ok: false, code: 0, comment: "not connected" });
        return;
      }
      const id = `pz-${this.nextRequest++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, code: 0, comment: "timeout" });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        this.send(socket, 6, { requestType: type, requestId: id, requestData: data });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, code: 0, comment: (error as Error).message });
      }
    });
  }

  // ---- switching --------------------------------------------------------------------------------------------------

  /** Brings OBS to the wanted scene unless it is already there or the same request is already on its way. */
  private apply(): void {
    if (!this.identified) return;
    const target = this.targetScene();
    if (!target || this.current === target || this.inFlight.has(target)) return;
    if (this.failed && this.failed.scene === target && this.now() - this.failed.at < this.retryAfterFailureMs) {
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.apply();
        }, this.retryAfterFailureMs);
      }
      return;
    }
    void this.setScene(target).then((reply) => {
      if (!reply.ok) {
        this.failed = { scene: target, at: this.now() };
        this.log("obs_scene_refused", { scene: target, code: reply.code, comment: reply.comment });
        this.apply(); // schedules the retry (or, when the target changed meanwhile, switches to the new one)
      }
    });
  }

  private async setScene(scene: string): Promise<{ ok: boolean; code: number; comment?: string }> {
    this.inFlight.add(scene);
    this.sent.push(scene);
    const reply = await this.request("SetCurrentProgramScene", { sceneName: scene });
    this.inFlight.delete(scene);
    if (reply.ok) {
      this.current = scene;
      this.failed = null;
      if (this.targetScene() !== scene) this.apply();
    }
    return reply;
  }
}
