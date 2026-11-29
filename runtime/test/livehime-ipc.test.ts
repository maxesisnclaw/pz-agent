import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { createControlHandler } from "../src/control-server";
import { L2Brain, type BrainSession } from "../src/l2-brain";
import {
  createStreamLink,
  decodePickleStrings,
  encodeFrame,
  encodePickleStrings,
  LivehimeFrameParser,
  LivehimeIpc,
  LivehimeIpcMsgType as T,
  loadLivehimeConfig,
  parseAddrInfo,
  type DecodedFrame,
  type MutexPort,
  type MutexVerdict,
  type StreamOutputPort,
} from "../src/livehime-ipc";
import { ObsController } from "../src/obs-controller";
import { makeRig, sleep, until } from "./harness";

const SERVER = "rtmp://192.0.2.10:1935";
const KEY = "livehime";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

let counter = 0;
/** A throwaway endpoint per test: a named pipe on Windows, a unix socket everywhere else. */
function pipePath(tag: string): string {
  counter += 1;
  const name = `pz-lh-${tag}-${process.pid}-${counter}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

function mutex(verdict: MutexVerdict, onChange?: (name: string) => void): MutexPort & { calls: number; released: number } {
  const port = {
    calls: 0,
    released: 0,
    acquire(name: string): MutexVerdict {
      port.calls += 1;
      onChange?.(name);
      return verdict;
    },
    release(): void {
      port.released += 1;
    },
  };
  return port;
}

/** The other end of the pipe, playing Livehime (or the OBS plugin) frame by frame. */
class Peer {
  readonly received: DecodedFrame[] = [];
  onFrame: ((frame: DecodedFrame) => void) | null = null;
  private parser = new LivehimeFrameParser();
  private closed = false;

  constructor(readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      let frames: DecodedFrame[];
      try {
        frames = this.parser.push(chunk);
      } catch {
        return;
      }
      for (const frame of frames) {
        this.received.push(frame);
        this.onFrame?.(frame);
      }
    });
    socket.on("error", () => undefined);
  }

  send(type: number, strings: string[] = []): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(type, strings));
  }

  types(): number[] {
    return this.received.map((frame) => frame.type);
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

/** Runs a listening endpoint that the module dials into (mutex existed: Livehime is the pipe server). */
class PeerServer {
  peer: Peer | null = null;
  connections = 0;
  private closed = false;

  private constructor(readonly path: string, readonly server: net.Server) {}

  static async listen(path: string): Promise<PeerServer> {
    let self: PeerServer;
    const server = net.createServer((socket) => {
      self.connections += 1;
      self.peer?.close();
      self.peer = new Peer(socket);
    });
    self = new PeerServer(path, server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
    return self;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.peer?.close();
    this.server.close();
  }
}

async function dial(path: string, timeoutMs = 2_000): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(path);
        socket.once("connect", () => {
          socket.removeListener("error", reject);
          resolve(socket);
        });
        socket.once("error", reject);
      });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(20);
    }
  }
}

/** An OBS-side stand-in: records what the link asks of obs-websocket. */
class FakeOutput implements StreamOutputPort {
  enabled = true;
  connected = true;
  active = false;
  startCalls = 0;
  stopCalls = 0;
  settings: Array<{ server: string; key: string }> = [];
  refuseSettings = false;
  status() {
    return { connected: this.connected };
  }
  async getStreamStatus() {
    return { ok: true, code: 100, active: this.active, reconnecting: false, timecode: null };
  }
  async setCustomRtmpStream(server: string, key: string) {
    if (this.refuseSettings) return { ok: false, code: 600, comment: "no such service" };
    this.settings.push({ server, key });
    return { ok: true, code: 100 };
  }
  async startStream() {
    this.startCalls += 1;
    this.active = true;
    return { ok: true, code: 100 };
  }
  async stopStream() {
    this.stopCalls += 1;
    this.active = false;
    return { ok: true, code: 100 };
  }
}

// ---- codec ------------------------------------------------------------------------------------------------------

describe("frame and Pickle codec", () => {
  test("an empty request is the 12-byte frame from the spec", () => {
    const frame = encodeFrame(T.OBS_REQUEST_START_LIVE);
    expect(frame.length).toBe(12);
    expect(frame.toString("hex")).toBe("0800000068000000" + "00000000");
  });

  test("the double-string 0x69 frame matches the spec byte for byte", () => {
    const frame = encodeFrame(T.LIVEHIME_START_STREAMING, [SERVER, KEY]);
    const expected =
      "30000000" + // frame_size 48
      "69000000" + // 0x69
      "28000000" + // pickle payload 40
      "16000000" +
      Buffer.from(SERVER, "utf8").toString("hex") +
      "0000" + // 22 bytes, padded to 24
      "08000000" +
      Buffer.from(KEY, "utf8").toString("hex");
    expect(frame.length).toBe(52);
    expect(frame.toString("hex")).toBe(expected);
  });

  test("Pickle strings round-trip with 0 to 3 bytes of padding and UTF-8", () => {
    const values = ["", "a", "ab", "abc", "abcd", "直播间", "rtmp://127.0.0.1:1935/livehime"];
    const pickle = encodePickleStrings(values);
    expect(pickle.readUInt32LE(0)).toBe(pickle.length - 4);
    expect((pickle.length - 4) % 4).toBe(0);
    expect(decodePickleStrings(pickle.subarray(4), values.length)).toEqual(values);

    // padding bytes are zero and each length field is the UTF-8 byte count
    let offset = 4;
    for (const value of values) {
      const bytes = Buffer.from(value, "utf8");
      const padded = (bytes.length + 3) & ~3;
      expect(pickle.readUInt32LE(offset)).toBe(bytes.length);
      expect(pickle.subarray(offset + 4 + bytes.length, offset + 4 + padded).every((byte) => byte === 0)).toBe(true);
      offset += 4 + padded;
    }
  });

  test("0x69 and 0x6a payloads parse back to {server, key}", () => {
    for (const type of [T.LIVEHIME_START_STREAMING, T.LIVEHIME_STOP_STREAMING]) {
      const parser = new LivehimeFrameParser();
      const [frame] = parser.push(encodeFrame(type, [SERVER, KEY]));
      expect(frame!.type).toBe(type);
      expect(parseAddrInfo(frame!.picklePayload)).toEqual({ server: SERVER, key: KEY });
    }
    expect(() => decodePickleStrings(Buffer.from([0x20, 0, 0, 0, 0x61]), 1)).toThrow();
  });

  test("a byte stream is reassembled across packets and split back into frames", () => {
    const whole = Buffer.concat([encodeFrame(T.LIVEHIME_START_STREAMING, [SERVER, KEY]), encodeFrame(T.IPC_BOTHWAY), encodeFrame(T.LIVEHIME_STOP_STREAMING, [SERVER, KEY])]);

    const parser = new LivehimeFrameParser();
    const oneByte: DecodedFrame[] = [];
    for (const byte of whole) oneByte.push(...parser.push(Buffer.from([byte])));
    expect(oneByte.map((frame) => frame.type)).toEqual([T.LIVEHIME_START_STREAMING, T.IPC_BOTHWAY, T.LIVEHIME_STOP_STREAMING]);
    expect(parseAddrInfo(oneByte[0]!.picklePayload)).toEqual({ server: SERVER, key: KEY });

    // several frames arriving at once, then a partial tail that is completed later
    const glued = new LivehimeFrameParser();
    const first = glued.push(whole.subarray(0, 30));
    expect(first).toEqual([]);
    const rest = glued.push(whole.subarray(30));
    expect(rest.map((frame) => frame.type)).toEqual([T.LIVEHIME_START_STREAMING, T.IPC_BOTHWAY, T.LIVEHIME_STOP_STREAMING]);
  });

  test("frame sizes below 4 and above 0x100000 are rejected", () => {
    const bad = (size: number) => {
      const buf = Buffer.alloc(16);
      buf.writeUInt32LE(size, 0);
      return buf;
    };
    expect(() => new LivehimeFrameParser().push(bad(3))).toThrow(/Bad frame size/);
    expect(() => new LivehimeFrameParser().push(bad(0))).toThrow(/Bad frame size/);
    expect(() => new LivehimeFrameParser().push(bad(0x100001))).toThrow(/Bad frame size/);
    expect(() => new LivehimeFrameParser().push(bad(0xffffffff))).toThrow(/Bad frame size/);

    // frame_size 4 is a legal size but leaves no Pickle header, so the body check rejects it
    expect(() => new LivehimeFrameParser().push(bad(4))).toThrow(/Invalid Pickle header/);

    const empty = Buffer.alloc(12);
    empty.writeUInt32LE(8, 0);
    empty.writeUInt32LE(T.IPC_BOTHWAY_ACK, 4);
    empty.writeUInt32LE(0, 8);
    expect(new LivehimeFrameParser().push(empty)).toHaveLength(1);
  });

  test("a Pickle body that does not fit its frame is rejected", () => {
    const buf = Buffer.alloc(12);
    buf.writeUInt32LE(8, 0); // frame_size 8
    buf.writeUInt32LE(T.LIVEHIME_START_STREAMING, 4);
    buf.writeUInt32LE(9, 8); // pickle payload bigger than the frame body
    expect(() => new LivehimeFrameParser().push(buf)).toThrow(/Invalid Pickle sizes/);
  });
});

// ---- configuration ----------------------------------------------------------------------------------------------

describe("configuration", () => {
  test("the link is off unless PZ_LIVEHIME_IPC is true, and the pipe name has a default", () => {
    expect(loadLivehimeConfig(() => undefined)).toEqual({ enabled: false, pipe: "\\\\.\\pipe\\livehime_obs_plugin_ipc_channel" });
    expect(loadLivehimeConfig((key) => ({ PZ_LIVEHIME_IPC: "true" })[key]).enabled).toBe(true);
    expect(loadLivehimeConfig((key) => ({ PZ_LIVEHIME_IPC: "yes" })[key]).enabled).toBe(false);
    expect(loadLivehimeConfig((key) => ({ PZ_LIVEHIME_IPC: " TRUE " })[key]).enabled).toBe(true);
    expect(loadLivehimeConfig((key) => ({ PZ_LIVEHIME_PIPE: "\\\\.\\pipe\\other" })[key]).pipe).toBe("\\\\.\\pipe\\other");
  });

  test("a disabled link touches nothing and every call says why", async () => {
    const ipc = new LivehimeIpc({ enabled: false, pipe: pipePath("off") });
    cleanups.push(() => ipc.stop());
    ipc.start();
    expect(ipc.status()).toEqual({ enabled: false, role: "idle", connected: false, lastAddr: null, lastError: null, lastPingMs: null });
    expect(await ipc.ping()).toMatchObject({ ok: false, error: "ipc_disabled" });
    expect(await ipc.requestStreamAddr()).toMatchObject({ ok: false, error: "ipc_disabled" });
    await sleep(50);
    expect(ipc.status().role).toBe("idle");
  });
});

// ---- protocol over a real endpoint --------------------------------------------------------------------------------

describe("protocol against a mock Livehime peer", () => {
  test("as client: 0x66 ping is answered with 0x67 and the round trip is measured", async () => {
    const path = pipePath("ping");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected, 2_000, "client connected");
    expect(ipc.status().role).toBe("client");
    await until(() => peer.peer !== null, 1_000, "peer accepted");
    peer.peer!.onFrame = (frame) => {
      if (frame.type === T.IPC_OBS_TO_LIVEHIME_ACK) peer.peer!.send(T.IPC_BOTHWAY);
    };

    const result = await ipc.ping(1_000);
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(ipc.status().lastPingMs).toBeGreaterThanOrEqual(0);
    expect(peer.peer!.received.map((frame) => frame.type)).toContain(T.IPC_OBS_TO_LIVEHIME_ACK);
    expect(ipc.status().lastError).toBeNull();
  });

  test("as client: an unanswered ping fails with a timeout instead of hanging", async () => {
    const path = pipePath("ping-timeout");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected, 2_000, "connected");
    const result = await ipc.ping(120);
    expect(result).toMatchObject({ ok: false, error: "timeout" });
    expect(ipc.status().lastError).toContain("ping_timeout");
    // the link stays up: a timeout is not a broken connection
    expect(ipc.status().connected).toBe(true);
  });

  test("a 0x67 from Livehime is answered with 0x6b, never with another 0x67", async () => {
    const path = pipePath("pong");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");

    for (let i = 0; i < 3; i++) peer.peer!.send(T.IPC_BOTHWAY);
    await until(() => peer.peer!.types().filter((type) => type === T.IPC_BOTHWAY_ACK).length === 3, 2_000, "three 0x6b");
    expect(peer.peer!.types()).not.toContain(T.IPC_BOTHWAY);
    expect(ipc.status().connected).toBe(true);
  });

  test("the legacy 0x65 probe gets its 0x66 answer", async () => {
    const path = pipePath("probe");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");
    peer.peer!.send(T.IPC_LIVEHIME_TO_OBS);
    await until(() => peer.peer!.types().includes(T.IPC_OBS_TO_LIVEHIME_ACK), 2_000, "0x66");
  });

  test("0x68 -> 0x69 hands over the RTMP address, and a silent Livehime times out", async () => {
    const path = pipePath("addr");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");

    const silent = await ipc.requestStreamAddr(120);
    expect(silent).toMatchObject({ ok: false, error: "timeout" });
    expect(ipc.status().lastError).toContain("stream_addr_timeout");

    peer.peer!.onFrame = (frame) => {
      if (frame.type === T.OBS_REQUEST_START_LIVE) peer.peer!.send(T.LIVEHIME_START_STREAMING, [SERVER, KEY]);
    };
    const granted = await ipc.requestStreamAddr(1_000);
    expect(granted).toEqual({ ok: true, addr: { server: SERVER, key: KEY } });
    expect(ipc.status().lastAddr).toEqual({ server: SERVER, key: KEY });
    expect(peer.peer!.types()).toContain(T.OBS_REQUEST_START_LIVE);
  });

  test("as server: the module listens and the peer's 0x65 is answered on the accepted connection", async () => {
    const path = pipePath("server");
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("acquired"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop());
    ipc.start();
    await until(() => ipc.status().role === "server", 2_000, "server role");
    const socket = await dial(path);
    const peer = new Peer(socket);
    cleanups.push(() => peer.close());
    await until(() => ipc.status().connected, 2_000, "peer connected");

    peer.send(T.IPC_LIVEHIME_TO_OBS);
    await until(() => peer.types().includes(T.IPC_OBS_TO_LIVEHIME_ACK), 2_000, "0x66 on the accepted socket");
    expect(ipc.status()).toMatchObject({ role: "server", connected: true });
  });

  test("a dropped connection reconnects after the ~300 ms Livehime listener gap", async () => {
    const path = pipePath("reconnect");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists") });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected, 2_000, "connected");
    const first = peer.peer!;
    first.close();
    await until(() => !ipc.status().connected, 1_000, "drop noticed");
    const droppedAt = Date.now();
    await until(() => ipc.status().connected, 3_000, "reconnected");
    const waited = Date.now() - droppedAt;
    expect(peer.connections).toBeGreaterThanOrEqual(2);
    expect(peer.peer).not.toBe(first);
    expect(waited).toBeGreaterThanOrEqual(250);
  });

  test("an illegal frame size breaks the link and is reported as a protocol error", async () => {
    const path = pipePath("bad-frame");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");
    const badFrame = Buffer.alloc(8);
    badFrame.writeUInt32LE(2, 0); // frame_size < 4
    peer.peer!.socket.write(badFrame);
    await until(() => (ipc.status().lastError ?? "").includes("protocol_error"), 2_000, "protocol error");
    await until(() => peer.connections >= 2 && ipc.status().connected, 3_000, "reconnected after the break");
  });

  test("a permission-denied dial is a named state, logged once, and retried slowly", async () => {
    const path = pipePath("eacces");
    let attempts = 0;
    const logLines: string[] = [];
    const ipc = new LivehimeIpc({
      pipe: path,
      mutex: mutex("exists"),
      permissionRetryMs: 150,
      log: (event) => logLines.push(event),
      connect: () => {
        attempts += 1;
        const socket = new net.Socket();
        setImmediate(() => {
          socket.emit("error", Object.assign(new Error(`connect EACCES ${path}`), { code: "EACCES" }));
          socket.emit("close");
        });
        return socket;
      },
    });
    cleanups.push(() => ipc.stop());
    ipc.start();
    await until(() => ipc.status().lastError !== null, 1_000, "first refusal");
    expect(ipc.status()).toMatchObject({ role: "client", connected: false });
    expect(ipc.status().lastError).toContain("permission_denied");
    await sleep(60);
    expect(attempts).toBe(1); // not a busy loop
    await until(() => attempts >= 2, 1_500, "retry after the slow backoff");
    expect(logLines.filter((event) => event === "livehime_permission_denied").length).toBe(1);
    expect(ipc.status().lastError).toContain("permission_denied");
  });

  test("role negotiation: an existing mutex means client, a fresh one means server", async () => {
    const clientMutex = mutex("exists");
    const client = new LivehimeIpc({ pipe: pipePath("role-client"), mutex: clientMutex, reconnectDelayMs: 40 });
    cleanups.push(() => client.stop());
    client.start();
    await until(() => client.status().role === "client", 1_000, "client role");
    expect(clientMutex.calls).toBe(1);

    const path = pipePath("role-server");
    const serverMutex = mutex("acquired");
    const server = new LivehimeIpc({ pipe: path, mutex: serverMutex, reconnectDelayMs: 40 });
    cleanups.push(() => server.stop());
    server.start();
    await until(() => server.status().role === "server", 1_000, "server role");
    expect(serverMutex.calls).toBe(1);
    const socket = await dial(path);
    const peer = new Peer(socket);
    cleanups.push(() => peer.close());
    await until(() => server.status().connected, 2_000, "peer connected");
  });

  test("an unavailable mutex layer leaves the link idle with a reason instead of throwing", async () => {
    const ipc = new LivehimeIpc({ pipe: pipePath("no-mutex"), mutex: mutex("unavailable") });
    cleanups.push(() => ipc.stop());
    ipc.start();
    await until(() => ipc.status().lastError !== null, 1_000, "reason recorded");
    expect(ipc.status().role).toBe("idle");
    expect(ipc.status().lastError).toContain("role_mutex_unavailable");
  });
});

// ---- stream link -------------------------------------------------------------------------------------------------

describe("the stream link between Livehime and OBS", () => {
  async function rig(options: { answer?: boolean } = {}) {
    const path = pipePath("link");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    const output = new FakeOutput();
    const link = createStreamLink({ ipc, output });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");
    if (options.answer !== false) {
      peer.peer!.onFrame = (frame) => {
        if (frame.type === T.OBS_REQUEST_START_LIVE) peer.peer!.send(T.LIVEHIME_START_STREAMING, [SERVER, KEY]);
      };
    }
    return { ipc, peer, output, link };
  }

  test("start: 0x68 -> 0x69 -> OBS settings + StartStream, and 0x6a then stops the stream", async () => {
    const { peer, output, link } = await rig();
    const started = await link.start(1_000);
    expect(started).toEqual({ ok: true, server: SERVER, streaming: true });
    expect(output.settings).toEqual([{ server: SERVER, key: KEY }]);
    expect(output.startCalls).toBe(1);
    expect(link.status()).toMatchObject({ enabled: true, connected: true, streaming: true, lastAddrPresent: true });

    peer.peer!.send(T.LIVEHIME_STOP_STREAMING, [SERVER, KEY]);
    await until(() => output.stopCalls === 1, 2_000, "stopStream on 0x6a");
    expect(link.status().streaming).toBe(false);

    // a stop notice for another target is not ours to act on
    await link.start(1_000);
    peer.peer!.send(T.LIVEHIME_STOP_STREAMING, ["rtmp://198.51.100.9:1935", "livehime"]);
    await sleep(120);
    expect(output.stopCalls).toBe(1);
    expect(link.status().streaming).toBe(true);
  });

  test("start refuses loudly when a precondition is missing", async () => {
    const disabledIpc = new LivehimeIpc({ enabled: false, pipe: pipePath("link-off") });
    cleanups.push(() => disabledIpc.stop());
    const offLink = createStreamLink({ ipc: disabledIpc, output: new FakeOutput() });
    expect(await offLink.start()).toMatchObject({ ok: false, error: "livehime_disabled" });

    const noObs = new FakeOutput();
    noObs.enabled = false;
    const { ipc, output, link } = await rig({ answer: false });
    expect(await createStreamLink({ ipc, output: noObs }).start()).toMatchObject({ ok: false, error: "obs_disabled" });

    output.connected = false;
    expect(await link.start()).toMatchObject({ ok: false, error: "obs_not_connected" });

    output.connected = true;
    output.active = true;
    expect(await link.start()).toMatchObject({ ok: false, error: "already_streaming" });
    output.active = false;

    expect(await link.start(120)).toMatchObject({ ok: false, error: "timeout" });

    const refuse = await rig();
    refuse.output.refuseSettings = true;
    expect(await refuse.link.start(1_000)).toMatchObject({ ok: false, error: "obs_refused" });
    expect(refuse.output.startCalls).toBe(0);
  });

  test("start says livehime_not_connected (with the reason) when the link is down", async () => {
    const path = pipePath("link-down");
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40, connect: () => {
      const socket = new net.Socket();
      setImmediate(() => {
        socket.emit("error", Object.assign(new Error("connect EACCES"), { code: "EACCES" }));
        socket.emit("close");
      });
      return socket;
    } });
    cleanups.push(() => ipc.stop());
    ipc.start();
    const link = createStreamLink({ ipc, output: new FakeOutput() });
    await until(() => ipc.status().lastError !== null, 1_000, "refusal recorded");
    const result = await link.start();
    expect(result).toMatchObject({ ok: false, error: "livehime_not_connected" });
    if (!result.ok) expect(result.message).toContain("permission_denied");
  });

  test("stop is idempotent and reports a stopped stream", async () => {
    const { output, link } = await rig();
    const idle = await link.stop();
    expect(idle).toEqual({ ok: true, streaming: false, alreadyStopped: true });
    expect(output.stopCalls).toBe(0);

    await link.start(1_000);
    expect(await link.stop()).toEqual({ ok: true, streaming: false });
    expect(output.stopCalls).toBe(1);

    output.enabled = false;
    expect(await link.stop()).toMatchObject({ ok: false, error: "obs_disabled" });
  });

  test("status exposes no stream key", async () => {
    const { link } = await rig();
    await link.start(1_000);
    expect(JSON.stringify(link.status())).not.toContain(KEY);
  });
});

// ---- obs-websocket streaming requests ----------------------------------------------------------------------------

/** Minimal obs-websocket 5.x server that speaks the four streaming requests. */
class FakeObsStream {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  streaming = false;
  requests: Array<{ requestType: string; requestData: Record<string, unknown> }> = [];

  constructor() {
    const self = this;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request, { data: undefined, headers: { "Sec-WebSocket-Protocol": "obswebsocket.json" } })) return undefined;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: "5.5.4", rpcVersion: 1 } }));
        },
        message(ws, raw) {
          const message = JSON.parse(String(raw));
          if (message.op === 1) {
            ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
            return;
          }
          if (message.op !== 6) return;
          const { requestType, requestId, requestData } = message.d;
          self.requests.push({ requestType, requestData });
          const reply = (result: boolean, code: number, responseData?: unknown, comment?: string) =>
            ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result, code, ...(comment ? { comment } : {}) }, ...(responseData ? { responseData } : {}) } }));
          if (requestType === "GetCurrentProgramScene") reply(true, 100, { currentProgramSceneName: "PZ-Standby" });
          else if (requestType === "SetCurrentProgramScene") reply(true, 100);
          else if (requestType === "GetStreamStatus") reply(true, 100, { outputActive: self.streaming, outputReconnecting: false, outputTimecode: "00:00:00.000" });
          else if (requestType === "SetStreamServiceSettings") reply(true, 100);
          else if (requestType === "StartStream") {
            if (self.streaming) reply(false, 500, undefined, "output already active");
            else {
              self.streaming = true;
              reply(true, 100);
            }
          } else if (requestType === "StopStream") {
            if (!self.streaming) reply(false, 501, undefined, "output not running");
            else {
              self.streaming = false;
              reply(true, 100);
            }
          } else reply(false, 204, undefined, "unknown request");
        },
      },
    });
    this.port = this.server.port!;
  }

  stop() {
    this.server.stop(true);
  }
}

describe("obs-websocket streaming requests", () => {
  test("SetStreamServiceSettings carries rtmp_custom, and Start/Stop/GetStreamStatus follow the state", async () => {
    const fake = new FakeObsStream();
    const controller = new ObsController({ config: { url: `ws://127.0.0.1:${fake.port}`, password: null, sceneAi: "PZ-AI-Live", sceneHuman: "PZ-Human-Live", sceneStandby: "PZ-Standby" }, backoffBaseMs: 20 });
    cleanups.push(() => controller.stop(), () => fake.stop());
    controller.start();
    await until(() => controller.status().connected, 3_000, "identified");

    const settings = await controller.setCustomRtmpStream("rtmp://127.0.0.1:1935", KEY);
    expect(settings).toMatchObject({ ok: true, code: 100 });
    expect(fake.requests).toContainEqual({
      requestType: "SetStreamServiceSettings",
      requestData: { streamServiceType: "rtmp_custom", streamServiceSettings: { server: "rtmp://127.0.0.1:1935", key: KEY } },
    });

    expect(await controller.getStreamStatus()).toMatchObject({ ok: true, active: false });
    expect((await controller.startStream()).ok).toBe(true);
    expect(fake.streaming).toBe(true);
    expect(await controller.getStreamStatus()).toMatchObject({ ok: true, active: true, timecode: "00:00:00.000" });
    expect((await controller.stopStream()).ok).toBe(true);
    expect(await controller.getStreamStatus()).toMatchObject({ ok: true, active: false });
  });

  test("a request without a connection fails at once instead of throwing", async () => {
    const controller = new ObsController({ config: { url: null, password: null, sceneAi: "A", sceneHuman: "H", sceneStandby: "S" } });
    expect(await controller.startStream()).toMatchObject({ ok: false, comment: "not connected" });
    expect((await controller.getStreamStatus()).active).toBeUndefined();
  });
});

// ---- control surface --------------------------------------------------------------------------------------------

const TOKEN = "t0ken-for-tests";

const quietSession: BrainSession = {
  systemPrompt: "x",
  prompt: async () => undefined,
  compact: async () => ({ tokensBefore: 1 }),
  contextUsage: () => ({ tokens: 1234, contextWindow: 1_000_000 }),
  subscribe: () => () => undefined,
  dispose: () => undefined,
};

describe("control surface: stream and livehime routes", () => {
  function controlRig(livehime?: ReturnType<typeof createStreamLink>) {
    const rig = makeRig();
    const alerts = new AlertLog();
    const brain = new L2Brain({ session: quietSession, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 5, safePointCheckMs: 10 } });
    const handle = createControlHandler({ token: TOKEN, engine: rig.engine, brain, policy: rig.policy, events: rig.events, alerts, livehime });
    const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
      const response = await handle(new Request(`http://x${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: response.status, body: (await response.json()) as any };
    };
    return { ...rig, call };
  }

  test("the three routes need the bearer token and answer 501 without a link", async () => {
    const { call } = controlRig();
    for (const path of ["/control/stream/start", "/control/stream/stop", "/control/livehime/ping"]) {
      expect((await call("POST", path, {}, null)).status).toBe(401);
      expect((await call("POST", path, {})).status).toBe(501);
    }
  });

  test("status reports the link without the stream key", async () => {
    const path = pipePath("control-status");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    const link = createStreamLink({ ipc, output: new FakeOutput() });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    const { call } = controlRig(link);
    await until(() => ipc.status().connected, 2_000, "connected");
    const { body } = await call("GET", "/control/status");
    expect(Object.keys(body.livehime).sort()).toEqual(["connected", "enabled", "lastAddrPresent", "lastError", "role", "streaming"]);
    expect(body.livehime).toMatchObject({ enabled: true, role: "client", connected: true, streaming: false, lastError: null, lastAddrPresent: false });
  });

  test("POST /control/stream/start runs 0x68 -> OBS -> start, and the reply carries no stream key", async () => {
    const path = pipePath("control-start");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    const output = new FakeOutput();
    const link = createStreamLink({ ipc, output });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    const { call } = controlRig(link);
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");
    peer.peer!.onFrame = (frame) => {
      if (frame.type === T.OBS_REQUEST_START_LIVE) peer.peer!.send(T.LIVEHIME_START_STREAMING, [SERVER, "secret-key-value"]);
    };

    const started = await call("POST", "/control/stream/start", {});
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ ok: true, server: SERVER, streaming: true });
    expect(started.body.livehime).toMatchObject({ streaming: true, lastAddrPresent: true });
    expect(JSON.stringify(started.body)).not.toContain("secret-key-value");
    expect(output.settings).toEqual([{ server: SERVER, key: "secret-key-value" }]);
    expect(output.startCalls).toBe(1);

    const stopped = await call("POST", "/control/stream/stop", {});
    expect(stopped.status).toBe(200);
    expect(stopped.body).toMatchObject({ ok: true, streaming: false });
    expect(output.stopCalls).toBe(1);
  });

  test("POST /control/livehime/ping measures the round trip and reports the link state", async () => {
    const path = pipePath("control-ping");
    const peer = await PeerServer.listen(path);
    const ipc = new LivehimeIpc({ pipe: path, mutex: mutex("exists"), reconnectDelayMs: 40 });
    const link = createStreamLink({ ipc, output: new FakeOutput() });
    cleanups.push(() => ipc.stop(), () => peer.close());
    ipc.start();
    const { call } = controlRig(link);
    await until(() => ipc.status().connected && peer.peer !== null, 2_000, "connected");
    peer.peer!.onFrame = (frame) => {
      if (frame.type === T.IPC_OBS_TO_LIVEHIME_ACK) peer.peer!.send(T.IPC_BOTHWAY);
    };

    const pong = await call("POST", "/control/livehime/ping", {});
    expect(pong.status).toBe(200);
    expect(pong.body.ok).toBe(true);
    expect(pong.body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(pong.body.status).toMatchObject({ connected: true, role: "client" });

    ipc.stop();
    await until(() => !ipc.status().connected, 1_000, "stopped");
    const down = await call("POST", "/control/livehime/ping", {});
    expect(down.status).toBe(409);
    expect(down.body).toMatchObject({ ok: false, error: "ipc_not_connected" });
  });

  test("livehime off or OBS away: start answers with the specific reason", async () => {
    const disabledIpc = new LivehimeIpc({ enabled: false, pipe: pipePath("control-off") });
    cleanups.push(() => disabledIpc.stop());
    const offRig = controlRig(createStreamLink({ ipc: disabledIpc, output: new FakeOutput() }));
    const off = await offRig.call("POST", "/control/stream/start", {});
    expect(off.status).toBe(409);
    expect(off.body).toMatchObject({ ok: false, error: "livehime_disabled" });
  });
});
