import { createHash } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { loadObsConfig, ObsController, obsAuthString, sceneKindFor, sceneNameFor, type ObsConfig, type SceneInput } from "../src/obs-controller";
import { sleep, until } from "./harness";

/** A stand-in for OBS Studio's obs-websocket 5.x: Hello, Identify (optionally with the salted challenge), requests, events. */
class FakeObs {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  password: string | null;
  scene: string;
  scenes: string[];
  /** Every SetCurrentProgramScene the server received, in order. */
  requests: string[] = [];
  identifies: Array<Record<string, any>> = [];
  connections = 0;
  refuse = new Set<string>();
  private sockets = new Set<any>();
  readonly salt = "salty-salt-value";
  readonly challenge = "challenge-value-123";

  constructor(options: { password?: string | null; scene?: string; scenes?: string[]; port?: number } = {}) {
    this.password = options.password ?? null;
    this.scene = options.scene ?? "Some Other Scene";
    this.scenes = options.scenes ?? ["PZ-AI-Live", "PZ-Human-Live", "PZ-Standby", "Some Other Scene"];
    const self = this;
    this.server = Bun.serve({
      port: options.port ?? 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request, { data: undefined, headers: { "Sec-WebSocket-Protocol": "obswebsocket.json" } })) return undefined;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        open(ws) {
          self.connections += 1;
          self.sockets.add(ws);
          const hello: Record<string, unknown> = { obsWebSocketVersion: "5.5.4", rpcVersion: 1 };
          if (self.password) hello.authentication = { challenge: self.challenge, salt: self.salt };
          ws.send(JSON.stringify({ op: 0, d: hello }));
        },
        message(ws, raw) {
          const message = JSON.parse(String(raw));
          if (message.op === 1) {
            self.identifies.push(message.d);
            if (self.password) {
              const secret = createHash("sha256").update(self.password + self.salt).digest("base64");
              const expected = createHash("sha256").update(secret + self.challenge).digest("base64");
              if (message.d.authentication !== expected) {
                ws.close(4009, "Authentication failed.");
                return;
              }
            }
            ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
          } else if (message.op === 6) {
            const { requestType, requestId, requestData } = message.d;
            const reply = (result: boolean, code: number, responseData?: unknown, comment?: string) => ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result, code, ...(comment ? { comment } : {}) }, ...(responseData ? { responseData } : {}) } }));
            if (requestType === "GetCurrentProgramScene") reply(true, 100, { currentProgramSceneName: self.scene, sceneName: self.scene });
            else if (requestType === "SetCurrentProgramScene") {
              self.requests.push(requestData.sceneName);
              if (self.refuse.has(requestData.sceneName) || !self.scenes.includes(requestData.sceneName)) {
                reply(false, 600, undefined, "No scene was found by that name.");
                return;
              }
              self.scene = requestData.sceneName;
              reply(true, 100);
              ws.send(JSON.stringify({ op: 5, d: { eventType: "CurrentProgramSceneChanged", eventIntent: 4, eventData: { sceneName: requestData.sceneName } } }));
            } else reply(false, 204, undefined, "unknown request");
          }
        },
        close(ws) {
          self.sockets.delete(ws);
        },
      },
    });
    this.port = this.server.port!;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`;
  }

  /** Somebody clicks another scene in OBS. */
  userSwitches(scene: string) {
    this.scene = scene;
    for (const ws of this.sockets) ws.send(JSON.stringify({ op: 5, d: { eventType: "CurrentProgramSceneChanged", eventIntent: 4, eventData: { sceneName: scene } } }));
  }

  stop() {
    this.server.stop(true);
  }
}

const config = (url: string | null, password: string | null = null): ObsConfig => ({ url, password, sceneAi: "PZ-AI-Live", sceneHuman: "PZ-Human-Live", sceneStandby: "PZ-Standby" });
const playing: SceneInput = { bridgeReachable: true, inGame: true, gameState: "IngameState", loggedOut: false, paused: false };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function live(options: { password?: string | null; clientPassword?: string | null; scene?: string } = {}) {
  const obs = new FakeObs({ password: options.password, scene: options.scene });
  const controller = new ObsController({ config: config(obs.url, options.clientPassword === undefined ? (options.password ?? null) : options.clientPassword), backoffBaseMs: 20, backoffMaxMs: 80, requestTimeoutMs: 800, retryAfterFailureMs: 60 });
  cleanups.push(() => controller.stop(), () => obs.stop());
  return { obs, controller };
}

describe("the privacy rule", () => {
  const cases: Array<[string, SceneInput | null, string]> = [
    ["in the game, AI in charge", playing, "ai"],
    ["in the game, the owner has taken over", { ...playing, paused: true }, "human"],
    ["main menu", { ...playing, inGame: false, gameState: "MainScreenState" }, "standby"],
    ["loading screen", { ...playing, inGame: false, gameState: "LoadingState" }, "standby"],
    ["a state the game reports as in-game but not IngameState", { ...playing, gameState: "LoadingState" }, "standby"],
    ["IngameState but not in game", { ...playing, inGame: false }, "standby"],
    ["bridge unreachable (stale in-game answer must not count)", { ...playing, bridgeReachable: false }, "standby"],
    ["safe logout under way", { ...playing, loggedOut: true }, "standby"],
    ["logged out while the owner had paused", { ...playing, loggedOut: true, paused: true }, "standby"],
    ["the character is dead: the game is still IngameState (playerDead) during the countdown", { ...playing, dead: true }, "standby"],
    ["dead while the owner had paused", { ...playing, dead: true, paused: true }, "standby"],
    ["dead explicitly false is a living character", { ...playing, dead: false }, "ai"],
    ["nothing known yet", null, "standby"],
  ];
  for (const [name, input, expected] of cases) {
    test(`${name} -> ${expected}`, () => {
      expect(sceneKindFor(input)).toBe(expected as never);
    });
  }

  test("scene names come from the configuration", () => {
    const configured = loadObsConfig((key) => ({ OBS_SCENE_AI: "A", OBS_SCENE_HUMAN: "H", OBS_SCENE_STANDBY: "S" })[key]);
    expect([sceneNameFor("ai", configured), sceneNameFor("human", configured), sceneNameFor("standby", configured)]).toEqual(["A", "H", "S"]);
    const defaults = loadObsConfig(() => undefined);
    expect(defaults).toEqual({ url: null, password: null, sceneAi: "PZ-AI-Live", sceneHuman: "PZ-Human-Live", sceneStandby: "PZ-Standby" });
  });
});

describe("OBS WebSocket v5 handshake", () => {
  test("the salted challenge answer follows the protocol: b64(sha256(b64(sha256(password + salt)) + challenge))", () => {
    const secret = createHash("sha256").update("hunter2" + "SALT").digest("base64");
    expect(obsAuthString("hunter2", "SALT", "CHALLENGE")).toBe(createHash("sha256").update(secret + "CHALLENGE").digest("base64"));
    expect(obsAuthString("hunter2", "SALT", "CHALLENGE")).not.toBe(obsAuthString("hunter3", "SALT", "CHALLENGE"));
  });

  test("no password: Identify carries no authentication; the scene OBS is on is read and then replaced", async () => {
    const { obs, controller } = live({ scene: "Some Other Scene" });
    controller.update(playing);
    controller.start();
    await until(
      () => controller.status().connected && obs.scene === "PZ-AI-Live" && controller.status().currentScene === "PZ-AI-Live",
      3_000,
      "AI scene on air",
    );
    expect(obs.identifies[0]).toMatchObject({ rpcVersion: 1 });
    expect(obs.identifies[0]!.authentication).toBeUndefined();
    expect(obs.identifies[0]!.eventSubscriptions).toBe(4);
    expect(controller.status()).toEqual({ enabled: true, connected: true, currentScene: "PZ-AI-Live", targetScene: "PZ-AI-Live" });
  });

  test("with a password: the right one is accepted, the answer is the salted challenge response", async () => {
    const { obs, controller } = live({ password: "hunter2" });
    controller.update(playing);
    controller.start();
    await until(() => controller.status().connected && obs.scene === "PZ-AI-Live", 3_000, "authenticated and switched");
    expect(obs.identifies[0]!.authentication).toBe(obsAuthString("hunter2", obs.salt, obs.challenge));
  });

  test("a wrong password never gets through, never throws, and keeps retrying with growing pauses", async () => {
    const { obs, controller } = live({ password: "hunter2", clientPassword: "wrong" });
    expect(() => controller.update(playing)).not.toThrow();
    controller.start();
    await until(() => obs.connections >= 3, 3_000, "three attempts");
    expect(controller.status().connected).toBe(false);
    expect(obs.scene).toBe("Some Other Scene");
    expect(obs.requests).toEqual([]);
  });

  test("OBS wants a password and none is configured: stays off air quietly", async () => {
    const { obs, controller } = live({ password: "hunter2", clientPassword: null });
    controller.update(playing);
    controller.start();
    await until(() => obs.connections >= 2, 3_000, "retries");
    expect(controller.status().connected).toBe(false);
    expect(obs.identifies).toEqual([]);
  });
});

describe("hard scene switching", () => {
  test("every state of the game ends on the right scene, and one scene is never requested twice in a row", async () => {
    const { obs, controller } = live();
    controller.update({ ...playing, inGame: false, gameState: "MainScreenState" });
    controller.start();
    await until(() => obs.scene === "PZ-Standby", 3_000, "standby first");

    const step = async (input: SceneInput, scene: string) => {
      controller.update(input);
      await until(() => obs.scene === scene, 2_000, `scene ${scene}`);
    };
    await step(playing, "PZ-AI-Live");
    for (let i = 0; i < 5; i++) controller.update(playing); // the engine reports the same thing every tick
    await step({ ...playing, paused: true }, "PZ-Human-Live");
    await step({ ...playing, paused: true, gameState: "LoadingState" }, "PZ-Standby");
    await step(playing, "PZ-AI-Live");
    await step({ ...playing, bridgeReachable: false }, "PZ-Standby");
    await step(playing, "PZ-AI-Live");
    await step({ ...playing, loggedOut: true }, "PZ-Standby");
    await step({ ...playing, inGame: false, gameState: "MainScreenState" }, "PZ-Standby");
    await sleep(80);
    expect(obs.requests).toEqual(["PZ-Standby", "PZ-AI-Live", "PZ-Human-Live", "PZ-Standby", "PZ-AI-Live", "PZ-Standby", "PZ-AI-Live", "PZ-Standby"]);
    expect(controller.sent).toEqual(obs.requests);
  });

  test("the first thing a freshly connected OBS gets is the standby scene when the game is not playable", async () => {
    const { obs, controller } = live({ scene: "PZ-AI-Live" }); // OBS was left on the game scene
    controller.update({ ...playing, bridgeReachable: false });
    controller.start();
    await until(() => obs.scene === "PZ-Standby", 3_000, "cut away from the game scene");
    expect(obs.requests[0]).toBe("PZ-Standby");
  });

  test("a hand switch inside OBS to a game scene is undone while the game is not playable, and left alone otherwise", async () => {
    const { obs, controller } = live();
    controller.update({ ...playing, loggedOut: true });
    controller.start();
    await until(() => obs.scene === "PZ-Standby", 3_000, "standby");
    obs.userSwitches("PZ-AI-Live");
    await until(() => obs.requests.length === 2 && obs.scene === "PZ-Standby", 2_000, "put back");

    controller.update(playing);
    await until(() => obs.scene === "PZ-AI-Live", 2_000, "AI scene");
    obs.userSwitches("Some Other Scene"); // not a privacy problem, but the automatic scene is the rule
    await until(() => obs.scene === "PZ-AI-Live", 2_000, "AI scene again");
  });

  test("losing OBS and getting it back: the scene for the state as it is now is applied, not the one from before", async () => {
    const first = new FakeObs();
    const controller = new ObsController({ config: config(first.url), backoffBaseMs: 20, backoffMaxMs: 60, requestTimeoutMs: 500 });
    cleanups.push(() => controller.stop(), () => first.stop());
    controller.update(playing);
    controller.start();
    await until(() => first.scene === "PZ-AI-Live", 3_000, "AI scene");
    const port = first.port;
    first.stop();
    await until(() => !controller.status().connected, 2_000, "noticed the loss");
    controller.update({ ...playing, loggedOut: true }); // happens while OBS is away: nothing to send, nothing thrown
    expect(controller.status().targetScene).toBe("PZ-Standby");
    const second = new FakeObs({ port, scene: "PZ-AI-Live" });
    cleanups.push(() => second.stop());
    await until(() => second.scene === "PZ-Standby", 5_000, "standby after the comeback");
    expect(controller.status().connected).toBe(true);
  });

  test("a scene OBS does not have is refused without a retry storm, and the controller carries on", async () => {
    const { obs, controller } = live();
    obs.refuse.add("PZ-AI-Live");
    controller.update(playing);
    controller.start();
    await until(() => obs.requests.length >= 1, 3_000, "first request");
    await sleep(200);
    expect(obs.requests.length).toBeLessThan(8);
    controller.update({ ...playing, loggedOut: true });
    await until(() => obs.scene === "PZ-Standby", 2_000, "standby still works");
  });
});

describe("silent degradation", () => {
  test("not configured: nothing is opened, status says disabled, updates cost nothing, the manual route says why", async () => {
    const controller = new ObsController({ config: config(null) });
    controller.start();
    expect(() => controller.update(playing)).not.toThrow();
    expect(controller.status()).toEqual({ enabled: false, connected: false, currentScene: null, targetScene: "PZ-AI-Live" });
    expect(await controller.manualSwitch("standby")).toMatchObject({ ok: false, error: "obs_disabled" });
  });

  test("OBS is not running: update returns at once, status shows enabled but not connected", async () => {
    const closed = new FakeObs();
    const url = closed.url;
    closed.stop();
    const controller = new ObsController({ config: config(url), backoffBaseMs: 30, backoffMaxMs: 60 });
    cleanups.push(() => controller.stop());
    controller.start();
    const started = performance.now();
    controller.update(playing);
    expect(performance.now() - started).toBeLessThan(20);
    await sleep(150);
    expect(controller.status()).toMatchObject({ enabled: true, connected: false, currentScene: null });
  });

  test("a garbage URL does not throw", () => {
    const controller = new ObsController({ config: config("not a url"), backoffBaseMs: 30 });
    cleanups.push(() => controller.stop());
    expect(() => controller.start()).not.toThrow();
  });
});

describe("manual scene change for testing", () => {
  test("the standby scene always works; a game scene is refused while the game is not playable", async () => {
    const { obs, controller } = live();
    controller.update({ ...playing, inGame: false, gameState: "MainScreenState" });
    controller.start();
    await until(() => controller.status().connected && obs.scene === "PZ-Standby", 3_000, "connected");
    expect(await controller.manualSwitch("ai")).toMatchObject({ ok: false, error: "privacy_blocked" });
    expect(await controller.manualSwitch("PZ-Human-Live")).toMatchObject({ ok: false, error: "privacy_blocked" });
    expect(await controller.manualSwitch("nonsense")).toMatchObject({ ok: false, error: "unknown_scene" });
    expect(obs.scene).toBe("PZ-Standby");
    expect(await controller.manualSwitch("standby")).toMatchObject({ ok: true, scene: "PZ-Standby" });
  });

  test("in the game a manual choice holds for a while against the automatic one, and standby cuts through it at once", async () => {
    const { obs, controller } = live();
    controller.update(playing);
    controller.start();
    await until(() => obs.scene === "PZ-AI-Live", 3_000, "AI scene");
    expect(await controller.manualSwitch("human")).toEqual({ ok: true, scene: "PZ-Human-Live", held: true });
    controller.update(playing); // the next tick does not undo it
    await sleep(60);
    expect(obs.scene).toBe("PZ-Human-Live");
    expect(controller.status().targetScene).toBe("PZ-Human-Live");
    controller.update({ ...playing, loggedOut: true });
    await until(() => obs.scene === "PZ-Standby", 2_000, "standby over the hold");
  });

  test("a hold ends by itself", async () => {
    const obs = new FakeObs();
    const controller = new ObsController({ config: config(obs.url), manualHoldMs: 80, backoffBaseMs: 20 });
    cleanups.push(() => controller.stop(), () => obs.stop());
    controller.update(playing);
    controller.start();
    await until(() => obs.scene === "PZ-AI-Live", 3_000, "AI scene");
    await controller.manualSwitch("human");
    await until(() => obs.scene === "PZ-AI-Live", 2_000, "back to the automatic scene");
  });
});

describe("the death countdown stays on the standby scene", () => {
  test("a manual standby cut during the countdown is not undone by the next tick; the new character brings the game scene back", async () => {
    const { obs, controller } = live();
    controller.update(playing);
    controller.start();
    await until(() => obs.scene === "PZ-AI-Live", 3_000, "AI scene");
    // the character dies: the game keeps answering IngameState for the whole countdown
    const dead: SceneInput = { ...playing, dead: true };
    controller.update(dead);
    await until(() => obs.scene === "PZ-Standby", 2_000, "standby at the moment of death");
    expect(await controller.manualSwitch("standby")).toMatchObject({ ok: true, scene: "PZ-Standby" });
    const sentBefore = controller.sent.length;
    for (let tick = 0; tick < 5; tick++) {
      controller.update(dead); // every 2 s backstop tick and every engine change while the countdown runs
      await sleep(15);
    }
    expect(obs.scene).toBe("PZ-Standby");
    expect(controller.sent.slice(sentBefore)).not.toContain("PZ-AI-Live");
    // a game scene cannot be forced on air during the countdown either
    expect(await controller.manualSwitch("ai")).toMatchObject({ ok: false, error: "privacy_blocked" });
    // logged out to the main menu, still dead: still standby (no menu on the stream)
    controller.update({ ...dead, inGame: false, gameState: "MainScreenState", loggedOut: true });
    await sleep(60);
    expect(obs.scene).toBe("PZ-Standby");
    // the new character stands in the world: back to the AI scene
    controller.update(playing);
    await until(() => obs.scene === "PZ-AI-Live", 2_000, "AI scene after the respawn");
  });
});