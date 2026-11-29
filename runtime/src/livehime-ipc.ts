import net from "node:net";
import { silentLog, type LogFn } from "./infra";

/**
 * Bilibili Livehime's OBS-plugin IPC channel: byte-stream named pipe, 4-byte frame size, 4-byte message type and a
 * Chromium `base::Pickle` body. `livehime.exe` requires administrator, creates the pipe with `lpSecurityAttributes =
 * NULL`, so a medium-integrity process can read it but never write (EACCES). The way in is the role mutex: whoever
 * creates it listens, whoever finds it existing connects. Ours starts first and listens; the elevated Livehime then
 * connects down to us.
 */

export const LIVEHIME_IPC_PIPE = "\\\\.\\pipe\\livehime_obs_plugin_ipc_channel";
export const LIVEHIME_IPC_MUTEX = "{245FDFA3-3016-47A6-9814-64DEE01DC36A}";
export const MAX_FRAME_SIZE = 0x100000;

export enum LivehimeIpcMsgType {
  IPC_LIVEHIME_TO_OBS = 0x65,
  IPC_OBS_TO_LIVEHIME_ACK = 0x66,
  IPC_BOTHWAY = 0x67,
  OBS_REQUEST_START_LIVE = 0x68,
  LIVEHIME_START_STREAMING = 0x69,
  LIVEHIME_STOP_STREAMING = 0x6a,
  IPC_BOTHWAY_ACK = 0x6b,
}

export interface StreamAddrInfo {
  server: string;
  key: string;
}

export interface DecodedFrame {
  type: number;
  picklePayload: Buffer;
}

export interface LivehimeConfig {
  enabled: boolean;
  pipe: string;
}

export function loadLivehimeConfig(read: (key: string) => string | undefined): LivehimeConfig {
  const pipe = read("PZ_LIVEHIME_PIPE")?.trim();
  return { enabled: read("PZ_LIVEHIME_IPC")?.trim().toLowerCase() === "true", pipe: pipe ? pipe : LIVEHIME_IPC_PIPE };
}

const align4 = (n: number): number => (n + 3) & ~3;

export function encodePickleStrings(strings: string[]): Buffer {
  const utf8 = strings.map((value) => Buffer.from(value, "utf8"));
  let payloadSize = 0;
  for (const bytes of utf8) payloadSize += 4 + align4(bytes.length);

  const buf = Buffer.alloc(4 + payloadSize); // zero-filled: the alignment padding is already right
  buf.writeUInt32LE(payloadSize, 0);
  let offset = 4;
  for (const bytes of utf8) {
    buf.writeUInt32LE(bytes.length, offset);
    offset += 4;
    bytes.copy(buf, offset);
    offset += align4(bytes.length);
  }
  return buf;
}

export function decodePickleStrings(picklePayload: Buffer, count: number): string[] {
  const out: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 4 > picklePayload.length) throw new Error(`Pickle truncated reading string[${index}] length at offset ${offset}`);
    const length = picklePayload.readInt32LE(offset);
    offset += 4;
    if (length < 0 || offset + length > picklePayload.length) throw new Error(`Pickle invalid string[${index}] length=${length} at offset ${offset}`);
    out.push(picklePayload.subarray(offset, offset + length).toString("utf8"));
    offset += align4(length);
    if (offset > picklePayload.length) throw new Error(`Pickle truncated string[${index}] padding: needs ${offset} bytes, has ${picklePayload.length}`);
  }
  return out;
}

/** `[frame_size][msg_type][base::Pickle]`; a `Buffer` payload is taken as an already-built Pickle. */
export function encodeFrame(type: LivehimeIpcMsgType | number, payload: string[] | Buffer = []): Buffer {
  const pickle = Buffer.isBuffer(payload) ? payload : encodePickleStrings(payload);
  const frameSize = 4 + pickle.length;
  if (frameSize < 4 || frameSize > MAX_FRAME_SIZE) throw new RangeError(`Invalid frameSize: ${frameSize}`);
  const frame = Buffer.allocUnsafe(4 + frameSize);
  frame.writeUInt32LE(frameSize, 0);
  frame.writeUInt32LE(type >>> 0, 4);
  pickle.copy(frame, 8);
  return frame;
}

/** Reassembles the byte stream; any illegal frame size is fatal to the link, as it is in Livehime. */
export class LivehimeFrameParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedFrame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: DecodedFrame[] = [];
    while (this.buf.length >= 4) {
      const frameSize = this.buf.readUInt32LE(0);
      if (frameSize < 4 || frameSize > MAX_FRAME_SIZE) throw new Error(`Bad frame size from Livehime: ${frameSize}`);
      if (this.buf.length < 4 + frameSize) break;
      const type = this.buf.readUInt32LE(4);
      const body = this.buf.subarray(8, 4 + frameSize);
      this.buf = this.buf.subarray(4 + frameSize);
      if (body.length < 4) throw new Error(`Invalid Pickle header length: ${body.length}`);
      const picklePayloadSize = body.readUInt32LE(0);
      const headerSize = body.length - picklePayloadSize;
      if (headerSize < 4 || (headerSize & 3) !== 0) throw new Error(`Invalid Pickle sizes: raw=${body.length}, payload=${picklePayloadSize}`);
      frames.push({ type, picklePayload: body.subarray(headerSize, headerSize + picklePayloadSize) });
    }
    return frames;
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
  }
}

export function parseAddrInfo(picklePayload: Buffer): StreamAddrInfo {
  const [server, key] = decodePickleStrings(picklePayload, 2);
  return { server, key };
}

// ---- role mutex -------------------------------------------------------------------------------------------------

export type MutexVerdict = "acquired" | "exists" | "unavailable";

export interface MutexPort {
  acquire(name: string): MutexVerdict | Promise<MutexVerdict>;
  release(): void;
}

const ERROR_ALREADY_EXISTS = 183;

async function windowsMutex(): Promise<MutexPort | null> {
  if (process.platform !== "win32") return null; // CI is not Windows: never touch kernel32 there
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
      GetLastError: { args: [], returns: FFIType.u32 },
      SetLastError: { args: [FFIType.u32], returns: FFIType.void },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    let handle: unknown = null;
    return {
      acquire(name) {
        try {
          const nameBuffer = Buffer.from(`${name}\0`, "utf16le");
          kernel32.symbols.SetLastError(0);
          const created = kernel32.symbols.CreateMutexW(null, 0, nameBuffer);
          // read last error before any other call can overwrite it
          const lastError = kernel32.symbols.GetLastError();
          if (!created) return "unavailable";
          handle = created;
          // our own second create also reports 183, so the verdict is only meaningful on the first acquire
          return lastError === ERROR_ALREADY_EXISTS ? "exists" : "acquired";
        } catch {
          return "unavailable";
        }
      },
      release() {
        if (handle === null) return;
        try {
          kernel32.symbols.CloseHandle(handle as never);
        } catch {
          // the process is going away anyway
        }
        handle = null;
      },
    };
  } catch {
    return null;
  }
}

let defaultMutexPromise: Promise<MutexPort | null> | null = null;

/** The platform mutex layer (`kernel32!CreateMutexW`); `null` where role negotiation cannot work. */
export function defaultMutex(): Promise<MutexPort | null> {
  defaultMutexPromise ??= windowsMutex();
  return defaultMutexPromise;
}

// ---- connection -------------------------------------------------------------------------------------------------

export interface LivehimeStatus {
  enabled: boolean;
  role: "server" | "client" | "idle";
  connected: boolean;
  lastAddr: StreamAddrInfo | null;
  lastError: string | null;
  lastPingMs: number | null;
}

export interface PingResult {
  ok: boolean;
  latencyMs?: number;
  error?: "ipc_disabled" | "ipc_not_connected" | "timeout";
  message?: string;
}

export type StreamAddrResult = { ok: true; addr: StreamAddrInfo } | { ok: false; error: "ipc_disabled" | "ipc_not_connected" | "timeout"; message: string };

type StopListener = (addr: StreamAddrInfo) => void;
type TransportConnect = (path: string) => net.Socket;
type TransportListen = (path: string, onConnection: (socket: net.Socket) => void) => net.Server;

export interface LivehimeIpcOptions {
  enabled?: boolean;
  pipe?: string;
  mutexName?: string;
  /** Tests replace this; `null` = no role negotiation available on this platform. */
  mutex?: MutexPort | null;
  connect?: TransportConnect;
  listen?: TransportListen;
  /** Livehime needs ~200 ms after a client drop before it listens again. */
  reconnectDelayMs?: number;
  permissionRetryMs?: number;
  log?: LogFn;
  now?: () => number;
}

const defaultListen: TransportListen = (path, onConnection) => {
  const server = net.createServer(onConnection);
  server.listen(path);
  return server;
};

interface PongWaiter {
  startedAt: number;
  resolve: (result: PingResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AddrWaiter {
  resolve: (result: StreamAddrResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class LivehimeIpc {
  private readonly enabled: boolean;
  private readonly pipe: string;
  private readonly mutexName: string;
  private readonly log: LogFn;
  private readonly connectTransport: TransportConnect;
  private readonly listenTransport: TransportListen;
  private readonly reconnectDelayMs: number;
  private readonly permissionRetryMs: number;
  private readonly now: () => number;

  private mutex: MutexPort | null;
  private mutexHeld = false;
  private role: "server" | "client" | "idle" = "idle";
  private started = false;
  private stopped = false;
  private connected = false;
  private socket: net.Socket | null = null;
  private server: net.Server | null = null;
  private parser = new LivehimeFrameParser();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAddr: StreamAddrInfo | null = null;
  private lastError: string | null = null;
  private lastPingMs: number | null = null;
  private loggedDown = false;
  private loggedOnce = new Set<string>();
  private pongWaiters: PongWaiter[] = [];
  private addrWaiters: AddrWaiter[] = [];
  private stopListeners: StopListener[] = [];

  constructor(options: LivehimeIpcOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.pipe = options.pipe ?? LIVEHIME_IPC_PIPE;
    this.mutexName = options.mutexName ?? LIVEHIME_IPC_MUTEX;
    this.mutex = options.mutex === undefined ? null : options.mutex;
    this.connectTransport = options.connect ?? ((path) => net.connect(path));
    this.listenTransport = options.listen ?? defaultListen;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 300;
    this.permissionRetryMs = options.permissionRetryMs ?? 5_000;
    this.log = options.log ?? silentLog;
    this.now = options.now ?? (() => Date.now());
  }

  status(): LivehimeStatus {
    return { enabled: this.enabled, role: this.role, connected: this.connected, lastAddr: this.lastAddr, lastError: this.lastError, lastPingMs: this.lastPingMs };
  }

  onStopRequested(listener: StopListener): () => void {
    this.stopListeners.push(listener);
    return () => {
      this.stopListeners = this.stopListeners.filter((entry) => entry !== listener);
    };
  }

  start(): void {
    if (!this.enabled || this.started || this.stopped) return;
    this.started = true;
    void this.determineRole();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.settleWaiters("link stopped");
    this.socket?.destroy();
    this.socket = null;
    this.server?.close();
    this.server = null;
    this.connected = false;
    if (this.mutexHeld) {
      this.mutex?.release();
      this.mutexHeld = false;
    }
  }

  async ping(timeoutMs = 2_000): Promise<PingResult> {
    if (!this.enabled) return { ok: false, error: "ipc_disabled", message: "PZ_LIVEHIME_IPC is not true" };
    if (!this.connected) return { ok: false, error: "ipc_not_connected", message: this.lastError ?? "not connected to Livehime" };
    return await new Promise<PingResult>((resolve) => {
      const waiter: PongWaiter = {
        startedAt: this.now(),
        resolve,
        timer: setTimeout(() => {
          this.pongWaiters = this.pongWaiters.filter((entry) => entry !== waiter);
          this.lastError = `ping_timeout: no 0x67 within ${timeoutMs} ms`;
          resolve({ ok: false, error: "timeout", message: this.lastError });
        }, timeoutMs),
      };
      this.pongWaiters.push(waiter);
      if (!this.sendFrame(LivehimeIpcMsgType.IPC_OBS_TO_LIVEHIME_ACK)) {
        clearTimeout(waiter.timer);
        this.pongWaiters = this.pongWaiters.filter((entry) => entry !== waiter);
        resolve({ ok: false, error: "ipc_not_connected", message: this.lastError ?? "not connected to Livehime" });
      }
    });
  }

  async requestStreamAddr(timeoutMs = 5_000): Promise<StreamAddrResult> {
    if (!this.enabled) return { ok: false, error: "ipc_disabled", message: "PZ_LIVEHIME_IPC is not true" };
    if (!this.connected) return { ok: false, error: "ipc_not_connected", message: this.lastError ?? "not connected to Livehime" };
    return await new Promise<StreamAddrResult>((resolve) => {
      const waiter: AddrWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.addrWaiters = this.addrWaiters.filter((entry) => entry !== waiter);
          // no 0x69 back: Livehime is in a normal live/record session, on the login page, or still starting the relay
          this.lastError = `stream_addr_timeout: no 0x69 within ${timeoutMs} ms`;
          resolve({ ok: false, error: "timeout", message: this.lastError });
        }, timeoutMs),
      };
      this.addrWaiters.push(waiter);
      if (!this.sendFrame(LivehimeIpcMsgType.OBS_REQUEST_START_LIVE)) {
        clearTimeout(waiter.timer);
        this.addrWaiters = this.addrWaiters.filter((entry) => entry !== waiter);
        resolve({ ok: false, error: "ipc_not_connected", message: this.lastError ?? "not connected to Livehime" });
      }
    });
  }

  // ---- role and transport -----------------------------------------------------------------------------------------

  private async determineRole(): Promise<void> {
    if (!this.enabled || this.stopped) return;
    if (this.mutexHeld) {
      this.role = "server";
      this.openListener();
      return;
    }
    if (!this.mutex) this.mutex = await defaultMutex();
    if (!this.mutex) {
      this.role = "idle";
      this.lastError = "role_mutex_unavailable: kernel32!CreateMutexW is only reachable on Windows";
      this.logOnce("livehime_role_unavailable", { reason: this.lastError });
      return;
    }
    let verdict: MutexVerdict;
    try {
      verdict = await this.mutex.acquire(this.mutexName);
    } catch {
      verdict = "unavailable";
    }
    if (verdict === "unavailable") {
      this.role = "idle";
      this.lastError = "role_mutex_unavailable: CreateMutexW failed";
      this.logOnce("livehime_role_unavailable", { reason: this.lastError });
      return;
    }
    if (verdict === "acquired") {
      this.mutexHeld = true;
      this.role = "server";
      this.openListener();
      return;
    }
    // Livehime already created the mutex, so it is the pipe server: we can only dial in, and only if we are elevated.
    // Drop our handle first, or the named mutex outlives Livehime and nobody can ever take the server role again.
    this.mutex.release();
    this.role = "client";
    this.openClient();
  }

  private openListener(): void {
    if (this.stopped) return;
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // already closed
      }
      this.server = null;
    }
    this.logOnce("livehime_listening", { pipe: this.pipe });
    let server: net.Server;
    try {
      server = this.listenTransport(this.pipe, (socket) => this.adopt(socket));
    } catch (error) {
      this.listenFailed(error as NodeJS.ErrnoException);
      return;
    }
    this.server = server;
    server.on("error", (error) => {
      this.listenFailed(error as NodeJS.ErrnoException);
      if (this.server === server) this.server = null;
      try {
        server.close();
      } catch {
        // already closed
      }
    });
  }

  /**
   * A listen that failed. `EBUSY` is the one the live host shows after a daemon restart: the previous process (or
   * Livehime itself) still owns the pipe for a while. Retrying every 300 ms only filled the log — it now backs off like
   * `EACCES` and says it once.
   */
  private listenFailed(error: NodeJS.ErrnoException): void {
    if (error?.code === "EBUSY") {
      this.lastError = `listen_busy: ${error.message}`;
      this.logOnce("livehime_listen_busy", { pipe: this.pipe, error: this.lastError });
      this.scheduleReconnect(this.permissionRetryMs);
      return;
    }
    this.lastError = `listen_failed: ${error?.message ?? String(error)}`;
    this.log("livehime_listen_failed", { error: this.lastError });
    this.scheduleReconnect(this.reconnectDelayMs);
  }

  private openClient(): void {
    if (this.stopped) return;
    let socket: net.Socket;
    try {
      socket = this.connectTransport(this.pipe);
    } catch (error) {
      this.lastError = `connect_failed: ${(error as Error).message}`;
      this.scheduleReconnect(this.reconnectDelayMs);
      return;
    }
    this.adopt(socket);
  }

  private adopt(socket: net.Socket): void {
    if (this.socket && this.socket !== socket) {
      try {
        this.socket.destroy();
      } catch {
        // already gone
      }
    }
    this.socket = socket;
    this.parser = new LivehimeFrameParser();
    this.connected = false;
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => this.onSocketError(socket, error));
    socket.on("close", () => this.onSocketClose(socket));
    if (this.role === "server") this.onSocketOpen(socket);
    else socket.on("connect", () => this.onSocketOpen(socket));
  }

  private onSocketOpen(socket: net.Socket): void {
    if (socket !== this.socket) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.connected = true;
    this.lastError = null;
    this.loggedDown = false;
    this.log("livehime_connected", { role: this.role, pipe: this.pipe });
  }

  private onData(socket: net.Socket, chunk: Buffer): void {
    if (socket !== this.socket) return;
    let frames: DecodedFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error) {
      this.protocolFailure(socket, (error as Error).message);
      return;
    }
    for (const frame of frames) this.handleFrame(frame);
  }

  private handleFrame(frame: DecodedFrame): void {
    switch (frame.type) {
      case LivehimeIpcMsgType.IPC_LIVEHIME_TO_OBS:
        this.sendFrame(LivehimeIpcMsgType.IPC_OBS_TO_LIVEHIME_ACK);
        return;
      case LivehimeIpcMsgType.IPC_BOTHWAY: {
        // never answer 0x67 with 0x67: Livehime answers its own pong in a loop; 0x6b ends the handshake
        this.sendFrame(LivehimeIpcMsgType.IPC_BOTHWAY_ACK);
        if (this.pongWaiters.length > 0) {
          this.lastPingMs = Math.max(0, this.now() - this.pongWaiters[0]!.startedAt);
          for (const waiter of this.pongWaiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve({ ok: true, latencyMs: Math.max(0, this.now() - waiter.startedAt) });
          }
        }
        return;
      }
      case LivehimeIpcMsgType.LIVEHIME_START_STREAMING: {
        let addr: StreamAddrInfo;
        try {
          addr = parseAddrInfo(frame.picklePayload);
        } catch (error) {
          this.lastError = `bad_addr_payload: ${(error as Error).message}`;
          for (const waiter of this.addrWaiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve({ ok: false, error: "timeout", message: this.lastError });
          }
          return;
        }
        this.lastAddr = addr;
        for (const waiter of this.addrWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve({ ok: true, addr });
        }
        return;
      }
      case LivehimeIpcMsgType.LIVEHIME_STOP_STREAMING: {
        let addr: StreamAddrInfo;
        try {
          addr = parseAddrInfo(frame.picklePayload);
        } catch (error) {
          this.lastError = `bad_addr_payload: ${(error as Error).message}`;
          return;
        }
        for (const listener of [...this.stopListeners]) listener(addr);
        return;
      }
      default:
        return;
    }
  }

  private sendFrame(type: LivehimeIpcMsgType, strings: string[] = []): boolean {
    const socket = this.socket;
    if (!socket || !this.connected) return false;
    try {
      socket.write(encodeFrame(type, strings));
      return true;
    } catch (error) {
      this.lastError = `write_failed: ${(error as Error).message}`;
      return false;
    }
  }

  private onSocketError(socket: net.Socket, error: NodeJS.ErrnoException): void {
    if (socket !== this.socket) return;
    if (error.code === "EACCES") {
      // Livehime serves the pipe with the default NPFS DACL: FR for Everyone, no write for a medium-integrity token
      this.lastError = `permission_denied: ${error.message}; Livehime runs elevated and serves the pipe as an administrator-only writer`;
      this.logOnce("livehime_permission_denied", { pipe: this.pipe, role: this.role });
      return;
    }
    this.lastError = `socket_error: ${error.code ?? error.message}`;
  }

  private onSocketClose(socket: net.Socket): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.connected = false;
    this.parser.reset();
    this.settleWaiters("connection lost");
    if (!this.loggedDown) {
      this.loggedDown = true;
      this.log("livehime_unavailable", { role: this.role, lastError: this.lastError });
    }
    const permission = this.lastError?.startsWith("permission_denied") === true;
    this.scheduleReconnect(permission ? this.permissionRetryMs : this.reconnectDelayMs);
  }

  private protocolFailure(socket: net.Socket, message: string): void {
    this.lastError = `protocol_error: ${message}`;
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }

  private settleWaiters(why: string): void {
    for (const waiter of this.pongWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "ipc_not_connected", message: why });
    }
    for (const waiter of this.addrWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "ipc_not_connected", message: why });
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.enabled || this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.determineRole();
    }, delayMs);
  }

  private logOnce(event: string, data: Record<string, unknown>): void {
    if (this.loggedOnce.has(event)) return;
    this.loggedOnce.add(event);
    this.log(event, data);
  }
}

// ---- stream link (Livehime IPC <-> OBS streaming) ---------------------------------------------------------------

export interface OutputReply {
  ok: boolean;
  code?: number;
  comment?: string;
  data?: Record<string, unknown>;
}

/** The part of `ObsController` the link uses; tests substitute a fake. */
export interface StreamOutputPort {
  readonly enabled: boolean;
  status(): { connected: boolean };
  getStreamStatus(): Promise<OutputReply & { active?: boolean; reconnecting?: boolean; timecode?: string | null }>;
  setCustomRtmpStream(server: string, key: string): Promise<OutputReply>;
  startStream(): Promise<OutputReply>;
  stopStream(): Promise<OutputReply>;
}

export interface LivehimeStreamStatus {
  enabled: boolean;
  role: "server" | "client" | "idle";
  connected: boolean;
  streaming: boolean;
  lastError: string | null;
  lastAddrPresent: boolean;
}

export type StreamStartError = "livehime_disabled" | "obs_disabled" | "obs_not_connected" | "livehime_not_connected" | "timeout" | "already_streaming" | "obs_refused";

export type StreamStartResult = { ok: true; server: string; streaming: true } | { ok: false; error: StreamStartError; message: string };

export interface StreamStopResult {
  ok: boolean;
  streaming: boolean;
  alreadyStopped?: boolean;
  error?: StreamStartError;
  message?: string;
}

export interface LivehimeLink {
  status(): LivehimeStreamStatus;
  ping(timeoutMs?: number): Promise<PingResult & { status: LivehimeStreamStatus }>;
  start(timeoutMs?: number): Promise<StreamStartResult>;
  stop(): Promise<StreamStopResult>;
}

export function createStreamLink(deps: { ipc: LivehimeIpc; output: StreamOutputPort; log?: LogFn }): LivehimeLink {
  const { ipc, output } = deps;
  const log = deps.log ?? silentLog;
  let granted: StreamAddrInfo | null = null;

  ipc.onStopRequested((addr) => {
    if (!granted || granted.server !== addr.server || granted.key !== addr.key) {
      log("livehime_stop_ignored", { server: addr.server });
      return;
    }
    void output.stopStream().then((reply) => {
      if (reply.ok) {
        granted = null;
        log("livehime_stop_applied", { server: addr.server });
      } else {
        log("livehime_stop_failed", { code: reply.code, comment: reply.comment });
      }
    });
  });

  const status = (): LivehimeStreamStatus => {
    const ipcStatus = ipc.status();
    return {
      enabled: ipcStatus.enabled,
      role: ipcStatus.role,
      connected: ipcStatus.connected,
      streaming: granted !== null,
      lastError: ipcStatus.lastError,
      lastAddrPresent: ipcStatus.lastAddr !== null,
    };
  };

  return {
    status,

    async ping(timeoutMs?: number) {
      const result = await ipc.ping(timeoutMs);
      return { ...result, status: status() };
    },

    async start(timeoutMs?: number): Promise<StreamStartResult> {
      if (!ipc.status().enabled) return { ok: false, error: "livehime_disabled", message: "PZ_LIVEHIME_IPC is not true" };
      if (!output.enabled) return { ok: false, error: "obs_disabled", message: "OBS_WS_URL is not set" };
      if (!output.status().connected) return { ok: false, error: "obs_not_connected", message: "OBS is not connected" };
      const ipcStatus = ipc.status();
      if (!ipcStatus.connected) return { ok: false, error: "livehime_not_connected", message: ipcStatus.lastError ?? "not connected to Livehime" };

      const stream = await output.getStreamStatus();
      if (!stream.ok) return { ok: false, error: "obs_refused", message: stream.comment ?? `OBS answered code ${stream.code ?? 0}` };
      if (stream.active === true) return { ok: false, error: "already_streaming", message: "OBS is already streaming" };

      const addr = await ipc.requestStreamAddr(timeoutMs);
      if (!addr.ok) return { ok: false, error: addr.error === "timeout" ? "timeout" : "livehime_not_connected", message: addr.message };

      const settings = await output.setCustomRtmpStream(addr.addr.server, addr.addr.key);
      if (!settings.ok) return { ok: false, error: "obs_refused", message: settings.comment ?? `OBS answered code ${settings.code ?? 0}` };
      const started = await output.startStream();
      if (!started.ok) return { ok: false, error: "obs_refused", message: started.comment ?? `OBS answered code ${started.code ?? 0}` };

      granted = addr.addr;
      log("stream_started", { server: addr.addr.server });
      return { ok: true, server: addr.addr.server, streaming: true };
    },

    async stop(): Promise<StreamStopResult> {
      if (!output.enabled) return { ok: false, streaming: false, error: "obs_disabled", message: "OBS_WS_URL is not set" };
      if (!output.status().connected) return { ok: false, streaming: false, error: "obs_not_connected", message: "OBS is not connected" };
      const stream = await output.getStreamStatus();
      if (!stream.ok) return { ok: false, streaming: granted !== null, error: "obs_refused", message: stream.comment ?? `OBS answered code ${stream.code ?? 0}` };
      if (stream.active !== true) {
        granted = null;
        return { ok: true, streaming: false, alreadyStopped: true };
      }
      const reply = await output.stopStream();
      if (!reply.ok) return { ok: false, streaming: true, error: "obs_refused", message: reply.comment ?? `OBS answered code ${reply.code ?? 0}` };
      granted = null;
      log("stream_stopped", {});
      return { ok: true, streaming: false };
    },
  };
}
