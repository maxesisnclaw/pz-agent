import { describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { createControlHandler } from "../src/control-server";
import { L2Brain, type BrainSession } from "../src/l2-brain";
import { HOME } from "./fake-bridge";
import { makeRig, sleep } from "./harness";

const TOKEN = "t0ken-for-tests";

const quietSession: BrainSession = {
  systemPrompt: "x",
  prompt: async () => undefined,
  compact: async () => ({ tokensBefore: 1 }),
  contextUsage: () => ({ tokens: 1234, contextWindow: 1_000_000 }),
  subscribe: () => () => undefined,
  dispose: () => undefined,
};

function controlRig() {
  const rig = makeRig();
  const alerts = new AlertLog();
  const brain = new L2Brain({ session: quietSession, engine: rig.engine, events: rig.events, policy: rig.policy, options: { coalesceMs: 5, safePointCheckMs: 10 } });
  let shutDown = false;
  const handle = createControlHandler({ token: TOKEN, engine: rig.engine, brain, policy: rig.policy, events: rig.events, alerts, shutdown: () => (shutDown = true) });
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await handle(new Request(`http://x${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: response.status, body: (await response.json()) as any };
  };
  return { ...rig, alerts, brain, call, wasShutDown: () => shutDown };
}

describe("control server", () => {
  test("every route needs the bearer token", async () => {
    const { call } = controlRig();
    expect((await call("GET", "/control/status", undefined, null)).status).toBe(401);
    expect((await call("GET", "/control/status", undefined, "wrong")).status).toBe(401);
    expect((await call("POST", "/control/pause", {}, "wrong")).status).toBe(401);
    expect((await call("GET", "/control/status")).status).toBe(200);
  });

  test("status shows character, L1 task/guard state, L2 context use and unread alerts", async () => {
    const rig = controlRig();
    await rig.engine.tick();
    rig.alerts.push("warn", "冰箱空了");
    const { body } = await rig.call("GET", "/control/status");
    expect(body.character.position).toMatchObject({ x: HOME.x, y: HOME.y });
    expect(body.l1).toMatchObject({ paused: false, online: true, lockedInSafehouse: false, task: null });
    expect(body.l1.curfew).toBeNull();
    expect(body.l2.contextUsage).toMatchObject({ tokens: 1234, percent: 0.12 });
    expect(body.alerts.unreadCount).toBe(1);
    expect(body.policy.safehouse.name).toBe("测试屋");
    // reading with ack clears the unread list
    await rig.call("GET", "/control/status?ack=1");
    expect((await rig.call("GET", "/control/status")).body.alerts.unreadCount).toBe(0);
  });

  test("POST /control/policy hot-updates immediately and the L2 brain hears about it as a [POLICY_UPDATE]", async () => {
    const rig = controlRig();
    rig.policy.onChange((change) => rig.events.push({ kind: "POLICY_UPDATE", text: `v${change.next.version} ${change.changedKeys.join(",")}`, stateSeq: 1, at: 0 }));
    const { status, body } = await rig.call("POST", "/control/policy", { safehouse: { name: "新家", x: 5, y: 6, z: 0 }, curfew: [{ startHour: 10, endHour: 11, action: "shelter" }] });
    expect(status).toBe(200);
    expect(body.changedKeys).toEqual(["safehouse", "curfew"]);
    expect(rig.policy.get().safehouse!.name).toBe("新家");
    expect(rig.events.peek().map((entry) => entry.kind)).toEqual(["POLICY_UPDATE"]);
    const bad = await rig.call("POST", "/control/policy", { scavengeRadius: -1 });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.length).toBeGreaterThan(0);
  });

  test("POST /control/directive queues a [DIRECTIVE]; an empty one is a 400", async () => {
    const rig = controlRig();
    expect((await rig.call("POST", "/control/directive", { text: "  " })).status).toBe(400);
    expect((await rig.call("POST", "/control/directive", { text: "看看屋里有什么吃的，公屏报一下" })).status).toBe(200);
    expect(rig.events.peek()[0]).toMatchObject({ kind: "DIRECTIVE", text: "看看屋里有什么吃的，公屏报一下" });
  });

  test("POST /control/compact_when_safe only raises the flag", async () => {
    const rig = controlRig();
    const { body } = await rig.call("POST", "/control/compact_when_safe", { reason: "soak test" });
    expect(body).toMatchObject({ ok: true, flagged: true });
    expect(rig.brain.status().needRestCompact!.reason).toBe("soak test");
    await rig.brain.stop();
  });

  test("pause hands the keyboard back (task aborted, no more actions); resume restores control", async () => {
    const rig = controlRig();
    await rig.engine.tick();
    await rig.engine.startTask("scavenge_nearby", async (ctx) => {
      await ctx.clock.sleep(5_000, ctx.signal);
      return { status: "done", summary: "x" };
    }, { origin: "l2" });
    const paused = await rig.call("POST", "/control/pause");
    expect(paused.body.paused).toBe(true);
    expect(rig.engine.status().task).toBeNull();
    rig.bridge.setZombies([{ distance: 2 }]);
    rig.bridge.setHour(22);
    rig.bridge.moveTo(HOME.x + 30, HOME.y);
    const before = rig.bridge.called("walkTo").length;
    await rig.engine.tick();
    await sleep(30);
    expect(rig.bridge.called("walkTo").length).toBe(before);
    expect((await rig.call("POST", "/control/resume")).body.paused).toBe(false);
  });

  test("POST /control/safe_logout leaves through the game's exit path", async () => {
    const rig = controlRig();
    const { body } = await rig.call("POST", "/control/safe_logout", { reason: "off work" });
    expect(body).toMatchObject({ ok: true, finalState: "MainScreenState" });
    expect(rig.bridge.called("safeLogout")).toHaveLength(1);
  });

  test("unknown routes and bad JSON are answered cleanly; shutdown is wired", async () => {
    const rig = controlRig();
    expect((await rig.call("GET", "/control/nope")).status).toBe(404);
    const badJson = await createControlHandler({ token: TOKEN, engine: rig.engine, brain: rig.brain, policy: rig.policy, events: rig.events, alerts: rig.alerts })(
      new Request("http://x/control/policy", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{nope" }),
    );
    expect(badJson.status).toBe(400);
    await rig.call("POST", "/control/shutdown");
    await sleep(100);
    expect(rig.wasShutDown()).toBe(true);
  });
});
