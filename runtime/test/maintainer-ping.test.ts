import { describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { loadConfig } from "../src/config";
import { createControlHandler } from "../src/control-server";
import { L2Brain, type BrainSession } from "../src/l2-brain";
import { createGameTools, SUBMIT_PLAN_PARAMETERS } from "../src/l2-tools";
import { MaintainerPing, loadPingConfig, type PingConfig } from "../src/maintainer-ping";
import { systemPromptFor } from "../src/prompt";
import { makeRig, until } from "./harness";

const FAKE_TOKEN = "tok-test-0123456789";
const FAKE_URL = "http://intake.invalid/api/intake/push";

const config = (over: Partial<PingConfig> = {}): PingConfig => ({ url: FAKE_URL, tag: "test:ping", token: FAKE_TOKEN, cooldownMs: 600_000, ...over });

interface Seen {
  url: string;
  init: RequestInit;
  body: Record<string, any>;
}

/** A ping rig on a fake clock and a fake `fetch` that records every request and answers with `respond`. */
function pingRig(over: Partial<PingConfig> = {}, respond: () => Response | Promise<Response> = () => new Response("{}", { status: 200 }), room: number | null = 1234567) {
  const seen: Seen[] = [];
  const logs: { event: string; data?: Record<string, unknown> }[] = [];
  let clock = 1_796_041_000_000;
  const ping = new MaintainerPing({
    config: config(over),
    roomId: () => room,
    log: (event, data) => logs.push({ event, data }),
    now: () => clock,
    fetchImpl: async (url, init) => {
      seen.push({ url, init, body: JSON.parse(String(init.body)) });
      return respond();
    },
  });
  return { ping, seen, logs, advance: (ms: number) => (clock += ms), now: () => clock };
}

const pings = (logs: { event: string }[]) => logs.filter((entry) => entry.event === "maintainer_ping") as { event: string; data: Record<string, unknown> }[];

describe("maintainer doorbell: config", () => {
  test("reads PZ_PING_* with the defaults tag pz-agent:ping and 600 s, and an unset url is off", () => {
    const off = loadPingConfig(() => undefined);
    expect(off).toEqual({ url: null, tag: "pz-agent:ping", token: null, cooldownMs: 600_000 });
    const env: Record<string, string> = { PZ_PING_URL: " http://x.invalid/p ", PZ_PING_TAG: "t:1", PZ_PING_TOKEN: "abc", PZ_PING_COOLDOWN_SEC: "30" };
    expect(loadPingConfig((key) => env[key])).toEqual({ url: "http://x.invalid/p", tag: "t:1", token: "abc", cooldownMs: 30_000 });
    expect(loadPingConfig((key) => (key === "PZ_PING_COOLDOWN_SEC" ? "junk" : undefined)).cooldownMs).toBe(600_000);
  });

  test("loadConfig carries the ping group", () => {
    // bun loads runtime/.env into process.env: blank overrides keep a real local token out of this test
    const loaded = loadConfig({ PZ_LLM_BASE_URL: "http://llm.invalid/v1", PZ_LLM_API_KEY: "k", PZ_LLM_MODEL: "m", PZ_CONTROL_TOKEN: "c", PZ_PING_URL: "http://x.invalid/p", PZ_PING_TAG: "", PZ_PING_TOKEN: "", PZ_PING_COOLDOWN_SEC: "5" }, null);
    expect(loaded.ping).toEqual({ url: "http://x.invalid/p", tag: "pz-agent:ping", token: null, cooldownMs: 5_000 });
  });
});

describe("maintainer doorbell: emitter", () => {
  test("posts the exact Intake payload with a Bearer header", async () => {
    const rig = pingRig();
    expect(rig.ping.trigger()).toBe("sent");
    await until(() => rig.seen.length === 1);
    const [request] = rig.seen;
    expect(request!.url).toBe(FAKE_URL);
    expect(request!.init.method).toBe("POST");
    expect(request!.init.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer " + FAKE_TOKEN });
    expect(request!.init.signal).toBeDefined();
    expect(request!.body).toEqual({
      source: "pz-agent",
      tag: "test:ping",
      messageId: `pz-ping-${rig.now()}-1`,
      occurredAt: rig.now(),
      conversation: { type: "live", targetId: "1234567", displayName: "PZ Live" },
      sender: { id: "pz-l2", name: "PZ L2" },
      kind: "text",
      text: "ping",
    });
  });

  test("without a token there is no Authorization header, and without a room the target is singleplayer", async () => {
    const rig = pingRig({ token: null }, undefined, null);
    rig.ping.trigger();
    await until(() => rig.seen.length === 1);
    expect(rig.seen[0]!.init.headers).toEqual({ "Content-Type": "application/json" });
    expect(rig.seen[0]!.body.conversation.targetId).toBe("singleplayer");
  });

  test("the cooldown skips a second press within 600 s and lets one through afterwards, with the next seq", async () => {
    const rig = pingRig();
    expect(rig.ping.trigger()).toBe("sent");
    rig.advance(599_000);
    expect(rig.ping.trigger()).toBe("cooldown");
    await until(() => rig.seen.length === 1);
    expect(rig.seen).toHaveLength(1);
    rig.advance(1_000);
    expect(rig.ping.trigger()).toBe("sent");
    await until(() => rig.seen.length === 2);
    expect(rig.seen[1]!.body.messageId).toBe(`pz-ping-${rig.now()}-2`);
    await until(() => pings(rig.logs).length === 3);
    const outcomes = pings(rig.logs).map((entry) => entry.data.outcome);
    expect(outcomes.filter((outcome) => outcome === "cooldown")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(2);
    expect(rig.ping.status()).toEqual({ enabled: true, count: 2, lastAt: rig.now(), cooldownSec: 600 });
  });

  test("with no url configured a press is only logged, never thrown, and the status says disabled", () => {
    const rig = pingRig({ url: null });
    expect(rig.ping.trigger()).toBe("no_url");
    expect(rig.seen).toHaveLength(0);
    expect(pings(rig.logs)).toEqual([{ event: "maintainer_ping", data: { sent: false, outcome: "no_url" } }]);
    expect(rig.ping.status()).toMatchObject({ enabled: false, count: 1, cooldownSec: 600 });
  });

  test("an HTTP error status or a network failure is logged and swallowed; neither token nor url reaches the log", async () => {
    const bad = pingRig({}, () => new Response("nope", { status: 503 }));
    expect(() => bad.ping.trigger()).not.toThrow();
    await until(() => pings(bad.logs).length === 1);
    expect(pings(bad.logs)[0]!.data).toMatchObject({ sent: true, outcome: "http_error", status: 503 });

    const seen: string[] = [];
    const down = new MaintainerPing({
      config: config(),
      roomId: () => 1,
      log: (event, data) => seen.push(JSON.stringify({ event, data })),
      fetchImpl: async () => {
        throw new TypeError(`unable to connect to ${FAKE_URL} with ${FAKE_TOKEN}`);
      },
    });
    expect(() => down.trigger()).not.toThrow();
    await until(() => seen.length === 1);
    expect(JSON.parse(seen[0]!).data).toMatchObject({ sent: true, outcome: "failed", error: "TypeError" });
    for (const line of [...seen, ...bad.logs.map((entry) => JSON.stringify(entry))]) {
      expect(line).not.toContain(FAKE_TOKEN);
      expect(line).not.toContain("intake.invalid");
    }
  });

  test("a press never waits for the network", () => {
    const rig = pingRig({}, () => new Promise<Response>(() => {})); // never answers
    const before = Date.now();
    expect(rig.ping.trigger()).toBe("sent");
    expect(Date.now() - before).toBeLessThan(100);
  });
});

describe("submit_plan ping_maintainer", () => {
  const toolRig = () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false } });
    let pressed = 0;
    const tools = createGameTools({
      engine: rig.engine,
      bridge: rig.bridge,
      policy: rig.policy,
      outbox: new ChatOutbox(rig.bridge, () => rig.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 1, jitterMs: 0, maxMs: 5 } }),
      alerts: new AlertLog(),
      viewSeq: () => 0,
      onPingMaintainer: () => void (pressed += 1),
    });
    const submit = tools.find((tool) => tool.name === "submit_plan")!;
    const run = async (params: Record<string, unknown>) => {
      if (!rig.engine.isOnline) await rig.engine.tick();
      const result = await submit.execute("call-1", params as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    return { ...rig, run, pressed: () => pressed };
  };
  const plan = { title: "原地观望", reason: "先看看", nodes: [{ id: "n1", action: { type: "wait", seconds: 3 } }] };

  test("the schema offers an optional boolean ping_maintainer", () => {
    const schema = SUBMIT_PLAN_PARAMETERS as unknown as { properties: Record<string, { type?: string }>; required: string[] };
    expect(schema.properties.ping_maintainer!.type).toBe("boolean");
    expect(schema.required).not.toContain("ping_maintainer");
  });

  test("an accepted plan with ping_maintainer: true rings once; false, absent or a refused plan do not", async () => {
    const rig = toolRig();
    expect((await rig.run(plan)).ok).toBe(true);
    expect((await rig.run({ ...plan, ping_maintainer: false })).ok).toBe(true);
    expect(rig.pressed()).toBe(0);
    const rung = await rig.run({ ...plan, ping_maintainer: true });
    expect(rung.ok).toBe(true);
    expect(rig.pressed()).toBe(1);
    const refused = await rig.run({ title: "坏图", nodes: [], ping_maintainer: true });
    expect(refused.ok).toBe(false);
    expect(rig.pressed()).toBe(1);
  });

  test("the system prompt explains when to press it", () => {
    const prompt = systemPromptFor({ generation: 1, champions: [], pitfalls: [], bottlenecks: [], experiment: null } as never);
    expect(prompt).toContain("ping_maintainer");
    expect(prompt).toContain("普通的游戏内阵亡");
  });
});

describe("/control/status maintainerPing", () => {
  test("shows enabled / count / lastAt / cooldownSec and nothing secret; absent = off", async () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false } });
    const ping = pingRig();
    ping.ping.trigger();
    const quiet: BrainSession = { systemPrompt: "x", prompt: async () => undefined, compact: async () => ({}), contextUsage: () => ({ tokens: 1, contextWindow: 10 }), subscribe: () => () => undefined, dispose: () => undefined };
    const brain = new L2Brain({ session: quiet, engine: rig.engine, events: rig.events, policy: rig.policy });
    const base = { token: "t", engine: rig.engine, brain, policy: rig.policy, events: rig.events, alerts: new AlertLog() };
    await rig.engine.tick();
    const status = async (handle: ReturnType<typeof createControlHandler>) => (await handle(new Request("http://x/control/status", { headers: { Authorization: "Bearer t" } }))).json() as Promise<any>;
    const on = await status(createControlHandler({ ...base, maintainerPing: () => ping.ping.status() }));
    expect(on.maintainerPing).toEqual({ enabled: true, count: 1, lastAt: ping.now(), cooldownSec: 600 });
    expect(JSON.stringify(on)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(on.maintainerPing)).not.toContain("invalid");
    const off = await status(createControlHandler(base));
    expect(off.maintainerPing).toEqual({ enabled: false, count: 0, lastAt: null, cooldownSec: 0 });
  });
});
