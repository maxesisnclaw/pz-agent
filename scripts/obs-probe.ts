// Talks to a running OBS Studio over obs-websocket 5.x, for the live acceptance run and for later checks.
// Reads OBS_WS_URL / OBS_WS_PASSWORD from runtime\.env (the same keys the daemon uses); never prints the password.
//
//   bun run scripts/obs-probe.ts status                     version, scene collection, program scene, scenes, canvas
//   bun run scripts/obs-probe.ts collections                every scene collection on this machine
//   bun run scripts/obs-probe.ts collection PZ-Live         switch the current scene collection
//   bun run scripts/obs-probe.ts video 1920 1080            canvas and output size
//   bun run scripts/obs-probe.ts scene PZ-AI-Live           set the program scene
//   bun run scripts/obs-probe.ts shot PZ-Standby out.png    GetSourceScreenshot of a scene or a source
//   bun run scripts/obs-probe.ts request GetInputList '{}'  any request type, the reply printed as JSON
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { obsAuthString } from "../runtime/src/obs-controller";
import { RUNTIME_ROOT, parseEnvFile } from "../runtime/src/config";

const env = parseEnvFile(readFileSync(join(RUNTIME_ROOT, ".env"), "utf8"));
const url = env.OBS_WS_URL ?? "ws://127.0.0.1:4455";
const password = env.OBS_WS_PASSWORD ?? "";

interface Reply {
  ok: boolean;
  code: number;
  comment?: string;
  data?: Record<string, unknown>;
}

class Probe {
  private socket: WebSocket;
  private identified = false;
  private nextId = 1;
  private readonly pending = new Map<string, (reply: Reply) => void>();

  constructor() {
    this.socket = new WebSocket(url, "obswebsocket.json");
    this.socket.onmessage = (event) => this.onMessage(event.data);
    this.socket.onerror = () => undefined;
  }

  open(timeoutMs = 5_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer from ${url}`)), timeoutMs);
      const wait = setInterval(() => {
        if (!this.identified) return;
        clearInterval(wait);
        clearTimeout(timer);
        resolve();
      }, 50);
    });
  }

  private onMessage(raw: unknown): void {
    const message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer)) as { op: number; d: any };
    if (message.op === 0) {
      const identify: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: 0 };
      const authentication = message.d.authentication as { challenge: string; salt: string } | undefined;
      if (authentication) {
        if (!password) throw new Error("OBS asks for a password and OBS_WS_PASSWORD is empty");
        identify.authentication = obsAuthString(password, authentication.salt, authentication.challenge);
      }
      this.socket.send(JSON.stringify({ op: 1, d: identify }));
    } else if (message.op === 2) {
      this.identified = true;
    } else if (message.op === 7) {
      const done = this.pending.get(String(message.d.requestId));
      if (!done) return;
      this.pending.delete(String(message.d.requestId));
      const status = (message.d.requestStatus ?? {}) as { result?: boolean; code?: number; comment?: string };
      done({ ok: status.result === true, code: status.code ?? 0, comment: status.comment, data: message.d.responseData });
    }
  }

  request(type: string, data: Record<string, unknown> = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const requestId = `probe-${this.nextId++}`;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`${type}: no reply in 10 s`));
      }, 10_000);
      this.pending.set(requestId, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      this.socket.send(JSON.stringify({ op: 6, d: { requestType: type, requestId, requestData: data } }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

const api = new Probe();

async function call(type: string, data: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await api.request(type, data);
  if (!reply.ok) throw new Error(`${type} failed: code ${reply.code} ${reply.comment ?? ""}`);
  return reply.data ?? {};
}

async function status(): Promise<void> {
  const [version, collections, video, scene, list] = await Promise.all([
    call("GetVersion"),
    call("GetSceneCollectionList"),
    call("GetVideoSettings"),
    call("GetCurrentProgramScene"),
    call("GetSceneList"),
  ]);
  console.log(JSON.stringify({ version: { obsVersion: version.obsVersion, wsVersion: version.obsWebSocketVersion }, collection: collections.currentSceneCollectionName, video, currentProgramScene: scene.currentProgramSceneName, scenes: (list.scenes as Array<{ sceneName: string }>).map((entry) => entry.sceneName) }, null, 2));
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  await api.open();
  try {
    switch (command) {
      case "status":
        await status();
        break;
      case "collections":
        console.log(JSON.stringify(await call("GetSceneCollectionList"), null, 2));
        break;
      case "collection":
        await call("SetCurrentSceneCollection", { sceneCollectionName: rest[0] });
        await new Promise((resolve) => setTimeout(resolve, 1_500)); // OBS reloads the collection and restarts the socket
        console.log(`collection -> ${rest[0]}`);
        break;
      case "video":
        await call("SetVideoSettings", { baseWidth: Number(rest[0]), baseHeight: Number(rest[1]), outputWidth: Number(rest[0]), outputHeight: Number(rest[1]) });
        console.log(JSON.stringify(await call("GetVideoSettings")));
        break;
      case "scene":
        await call("SetCurrentProgramScene", { sceneName: rest[0] });
        console.log(JSON.stringify(await call("GetCurrentProgramScene")));
        break;
      case "shot": {
        const reply = await call("GetSourceScreenshot", { sourceName: rest[0], imageFormat: "png", imageWidth: 1920, imageHeight: 1080 });
        const base64 = String(reply.imageData ?? "").replace(/^data:image\/png;base64,/, "");
        const out = rest[1] ?? join(RUNTIME_ROOT, "data", "obs-shot.png");
        writeFileSync(out, Buffer.from(base64, "base64"));
        console.log(`${out} ${Buffer.from(base64, "base64").length} bytes`);
        break;
      }
      case "request": {
        const reply = await api.request(rest[0]!, rest[1] ? (JSON.parse(rest[1]) as Record<string, unknown>) : {});
        console.log(JSON.stringify(reply, null, 2));
        break;
      }
      default:
        throw new Error("usage: status | collections | collection <name> | video <w> <h> | scene <name> | shot <source> [file] | request <type> [json]");
    }
  } finally {
    api.close();
  }
}

void main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
