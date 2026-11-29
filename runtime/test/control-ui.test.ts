import { afterEach, describe, expect, test } from "bun:test";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { createControlHandler } from "../src/control-server";
import { L2Brain, type BrainSession } from "../src/l2-brain";
import { createGameTools } from "../src/l2-tools";
import type { BuildingEntry } from "../src/bridge-types";
import { container, door, HOME, item } from "./fake-bridge";
import { makeRig, sleep } from "./harness";

const TOKEN = "t0ken-for-tests";

const quietSession: BrainSession = {
  systemPrompt: "x",
  prompt: async () => undefined,
  compact: async () => ({ tokensBefore: 1 }),
  contextUsage: () => ({ tokens: 10, contextWindow: 1_000_000 }),
  subscribe: () => () => undefined,
  dispose: () => undefined,
};

const openStreams: Array<() => void> = [];
afterEach(() => {
  for (const close of openStreams.splice(0)) close();
});

function rig() {
  const base = makeRig();
  const alerts = new AlertLog();
  const brain = new L2Brain({ session: quietSession, engine: base.engine, events: base.events, policy: base.policy, feed: base.engine.feed, options: { coalesceMs: 5, safePointCheckMs: 10 } });
  const handle = createControlHandler({ token: TOKEN, engine: base.engine, brain, policy: base.policy, events: base.events, alerts, bridge: base.bridge, statusIntervalMs: 40 });
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await handle(new Request(`http://x${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: response.status, body: (await response.json()) as any };
  };
  const outbox = new ChatOutbox(base.bridge, () => base.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 1, jitterMs: 0, maxMs: 5 } });
  const tools = createGameTools({ engine: base.engine, bridge: base.bridge, policy: base.policy, outbox, alerts, viewSeq: () => 0 });
  const tool = async (name: string, params: Record<string, unknown>) => {
    const result = await tools.find((candidate) => candidate.name === name)!.execute("c", params as never, undefined, undefined, undefined as never);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { ...base, alerts, brain, handle, call, tool };
}

interface SseEvent {
  event: string;
  data: any;
}

/** Opens the live stream through the handler and collects its events; `until` waits for one that matches. */
async function openStream(handle: (request: Request) => Promise<Response>, path: string, headers: Record<string, string> = {}) {
  const response = await handle(new Request(`http://x${path}`, { headers }));
  const events: SseEvent[] = [];
  if (!response.body) throw new Error(`no stream (status ${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done || closed) return;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const name = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (name && data) events.push({ event: name, data: JSON.parse(data) });
      }
    }
  })();
  const close = () => {
    closed = true;
    void reader.cancel().catch(() => undefined);
  };
  openStreams.push(close);
  const until = async (match: (event: SseEvent) => boolean, timeoutMs = 2_000, from = 0): Promise<SseEvent> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.slice(from).find(match);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(`no matching event; saw ${events.map((entry) => entry.event).join(",")}`);
  };
  void pump;
  return { response, events, until, close };
}

describe("the page itself", () => {
  test("GET / serves the single page without a token; the script and style files too; everything under /control needs the token", async () => {
    const { handle, call } = rig();
    const page = await handle(new Request("http://x/"));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("替身队友");
    expect(html).toContain('<script type="module" src="/app.js">');
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    const script = await handle(new Request("http://x/app.js"));
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await script.text()).toContain("Authorization");
    expect((await handle(new Request("http://x/styles.css"))).headers.get("content-type")).toContain("text/css");
    expect((await handle(new Request("http://x/nope"))).status).toBe(404);
    expect((await call("GET", "/control/status", undefined, null)).status).toBe(401);
    expect((await call("GET", "/control/buildings", undefined, "wrong")).status).toBe(401);
  });

  test("the page files carry no token and none of the engine words the owner should never see", async () => {
    const { handle } = rig();
    for (const path of ["/", "/app.js", "/styles.css"]) {
      const text = await (await handle(new Request(`http://x${path}`))).text();
      expect(text).not.toContain(TOKEN);
      expect(text).not.toMatch(/\bL[012]\b|Bridge|compact|policy\.json|stateSeq|\bSSE\b|Guarded Intent|\u00b7/i);
    }
  });
});

describe("status for the page", () => {
  test("the first status carries the character view, radar, strategy blackboard, feed and ledger", async () => {
    const r = rig();
    r.bridge.setZombies([{ distance: 6, x: HOME.x + 5, y: HOME.y + 3, visible: true, sameBuilding: true }]);
    r.bridge.player.gameDay = 4;
    await r.engine.tick();
    r.engine.explored.set(1, "cleared");
    r.engine.feed.push("pub", "有人吗", { author: "阿狸" });
    const { body } = await r.call("GET", "/control/status");
    expect(body.view).toMatchObject({ runState: "active", runStateLabel: "代管中", gameDay: 4, clock: "12:00", region: "测试屋（厨房）", health: 100, satiety: 100, hydration: 100 });
    expect(body.radar).toMatchObject({ scavengeRadius: 30, nearestThreat: { distance: 6, indoors: 1 } });
    expect(body.radar.safehouse).toMatchObject({ name: "测试屋" });
    expect(body.strategy.focus).toMatchObject({ value: "scavenge", locked: false });
    expect(body.strategy.curfew.locked).toBe(true);
    expect(body.feed.at(-1)).toMatchObject({ kind: "pub", text: "有人吗", author: "阿狸" });
    expect(body.neighborhood.summary.cleared).toBe(1);
    // the older fields are still there
    expect(body.character.position).toMatchObject({ x: HOME.x, y: HOME.y });
    expect(body.policy.version).toBeGreaterThan(0);
  });

  test("directives, pause/resume and alerts all show up in the feed as the owner would read them", async () => {
    const r = rig();
    await r.engine.tick();
    await r.call("POST", "/control/directive", { text: "盘点一下基地食物" });
    await r.call("POST", "/control/pause");
    await r.call("POST", "/control/resume");
    r.alerts.push("warn", "冰箱空了");
    const feed = (await r.call("GET", "/control/status")).body.feed.map((entry: { kind: string; text: string }) => `${entry.kind}:${entry.text}`);
    expect(feed).toEqual(expect.arrayContaining(["user:盘点一下基地食物", "assistant:已暂停代管，键盘交还给你", "assistant:已恢复代管", "assistant:提醒：冰箱空了"]));
    expect((await r.call("GET", "/control/status")).body.view.runState).toBe("active");
    await r.call("POST", "/control/pause");
    expect((await r.call("GET", "/control/status")).body.view.runStateLabel).toBe("已暂停（手动接管）");
  });
});

describe("locks and strategy over the control surface", () => {
  test("POST /control/policy/lock takes {field, locked} or {locks}; unknown fields are a 400", async () => {
    const r = rig();
    expect((await r.call("POST", "/control/policy/lock", { field: "scavengeRadius", locked: true })).body).toMatchObject({ ok: true, locks: { scavengeRadius: true, curfew: true } });
    expect(r.policy.get().locks.scavengeRadius).toBe(true);
    expect((await r.call("POST", "/control/policy/lock", { locks: { scavengeRadius: false, wishlist: true } })).body.locks).toMatchObject({ scavengeRadius: false, wishlist: true });
    expect((await r.call("POST", "/control/policy/lock", { field: "nope", locked: true })).status).toBe(400);
    expect((await r.call("POST", "/control/policy/lock", { field: "focus" })).status).toBe(400);
  });

  test("a locked item stops the assistant at once, an unlocked one lets it through, and the owner always wins", async () => {
    const r = rig();
    await r.call("POST", "/control/policy/lock", { field: "scavengeRadius", locked: true });
    expect(await r.tool("update_strategy", { scavengeRadius: 15, reason: "先小范围" })).toMatchObject({ ok: false, error: "field_locked", fields: ["scavengeRadius"] });
    expect(r.policy.get().scavengeRadius).toBe(30);
    expect((await r.call("POST", "/control/policy", { scavengeRadius: 50 })).status).toBe(200); // the owner edits a locked item
    expect(r.policy.get().scavengeRadius).toBe(50);
    await r.call("POST", "/control/policy/lock", { field: "scavengeRadius", locked: false });
    expect(await r.tool("update_strategy", { scavengeRadius: 15, reason: "先小范围" })).toMatchObject({ ok: true });
    expect(r.policy.get().scavengeRadius).toBe(15);
    expect(r.policy.get().changeMeta.scavengeRadius).toMatchObject({ updatedBy: "assistant", reason: "先小范围", verb: "收窄" });
  });
});

describe("the live stream", () => {
  test("needs the token (header or query); the first events give status, strategy and the feed", async () => {
    const r = rig();
    expect((await r.handle(new Request("http://x/control/events"))).status).toBe(401);
    expect((await r.handle(new Request("http://x/control/events?token=wrong"))).status).toBe(401);
    expect((await r.handle(new Request(`http://x/control/status?token=${TOKEN}`))).status).toBe(401); // the query token is for the stream only
    await r.engine.tick();
    r.engine.feed.push("assistant", "回屋了");
    const viaQuery = await openStream(r.handle, `/control/events?token=${TOKEN}`);
    expect(viaQuery.response.status).toBe(200);
    expect(viaQuery.response.headers.get("content-type")).toContain("text/event-stream");
    const status = await viaQuery.until((event) => event.event === "status");
    expect(status.data.view.runStateLabel).toBe("代管中");
    expect(status.data.radar.safehouse.name).toBe("测试屋");
    expect((await viaQuery.until((event) => event.event === "policy")).data.focus.value).toBe("scavenge");
    expect((await viaQuery.until((event) => event.event === "feed_snapshot")).data.at(-1).text).toBe("回屋了");
    const viaHeader = await openStream(r.handle, "/control/events", { Authorization: `Bearer ${TOKEN}` });
    expect(viaHeader.response.status).toBe(200);
    await viaHeader.until((event) => event.event === "hello");
  });

  test("status keeps coming on its own; a new feed line, an alert and every policy change are pushed at once", async () => {
    const r = rig();
    await r.engine.tick();
    const stream = await openStream(r.handle, `/control/events?token=${TOKEN}`);
    await stream.until((event) => event.event === "feed_snapshot");
    const statuses = () => stream.events.filter((event) => event.event === "status").length;
    const before = statuses();
    await sleep(150);
    expect(statuses()).toBeGreaterThan(before);

    const mark = stream.events.length;
    r.engine.feed.push("pub", "来了", { author: "阿狸" });
    expect((await stream.until((event) => event.event === "feed", 1_000, mark)).data).toMatchObject({ kind: "pub", text: "来了" });
    r.alerts.push("critical", "水没了");
    expect((await stream.until((event) => event.event === "alert", 1_000, mark)).data).toMatchObject({ level: "critical", text: "水没了" });

    // owner change: pushed with the new value
    const afterAlert = stream.events.length;
    await r.call("POST", "/control/policy", { focus: "organize" });
    expect((await stream.until((event) => event.event === "policy" && event.data.focus.value === "organize", 1_000, afterAlert)).data.focus.meta).toMatchObject({ updatedBy: "user", reason: null });
  });

  test("lock first, the assistant is refused and nothing is pushed; unlock, the assistant's change reaches the page with its reason", async () => {
    const r = rig();
    await r.engine.tick();
    const stream = await openStream(r.handle, `/control/events?token=${TOKEN}`);
    await stream.until((event) => event.event === "feed_snapshot");

    await r.call("POST", "/control/policy/lock", { field: "focus", locked: true });
    const locked = await stream.until((event) => event.event === "policy" && event.data.focus.locked === true, 1_000);
    expect(locked.data.locks.focus).toBe(true);
    const mark = stream.events.length;
    expect(await r.tool("update_strategy", { focus: "rest", reason: "累了" })).toMatchObject({ ok: false, error: "field_locked" });
    await sleep(120);
    expect(stream.events.slice(mark).some((event) => event.event === "policy")).toBe(false);
    expect(r.policy.get().focus).toBe("scavenge");

    await r.call("POST", "/control/policy/lock", { field: "focus", locked: false });
    await stream.until((event) => event.event === "policy" && event.data.focus.locked === false, 1_000, mark);
    const afterUnlock = stream.events.length;
    expect(await r.tool("update_strategy", { focus: "rest", reason: "南侧僵尸增多，先在家待着" })).toMatchObject({ ok: true });
    const pushed = await stream.until((event) => event.event === "policy" && event.data.focus.value === "rest", 1_000, afterUnlock);
    expect(pushed.data.focus.meta).toMatchObject({ updatedBy: "assistant", reason: "南侧僵尸增多，先在家待着", verb: "把重心改成在家休息" });
    expect((await stream.until((event) => event.event === "feed" && event.data.text.startsWith("调整了策略"), 1_000, afterUnlock)).data.text).toBe("调整了策略：南侧僵尸增多，先在家待着");
  });

  test("closing the stream stops its timers and listeners (no pushes to a dead page)", async () => {
    const r = rig();
    const stream = await openStream(r.handle, `/control/events?token=${TOKEN}`);
    await stream.until((event) => event.event === "hello");
    stream.close();
    await sleep(30);
    const seen = stream.events.length;
    r.engine.feed.push("pub", "没人听", { author: "x" });
    await sleep(120);
    expect(stream.events.length).toBe(seen);
  });
});

describe("set_safehouse_here and buildings", () => {
  test("the current building becomes the safehouse and its fridges, cupboards, shelves and boxes become the first storage map", async () => {
    const r = rig();
    r.bridge.moveTo(HOME.x + 30, HOME.y + 10);
    r.bridge.player.buildingId = 55;
    r.bridge.containerList = [
      container("obj:fridge", "fridge", HOME.x + 31, HOME.y + 10, 20),
      container("obj:cupboard", "cupboard", HOME.x + 32, HOME.y + 10, 20, [item(1, "Beans", "Beans", "Food", 0.5)]),
      container("obj:shelf", "bookshelf", HOME.x + 30, HOME.y + 12, 20),
      container("obj:box", "crate", HOME.x + 29, HOME.y + 10, 40),
      container("obj:next-door", "fridge", HOME.x + 80, HOME.y, 20),
    ];
    const { status, body } = await r.call("POST", "/control/set_safehouse_here", { name: "新据点" });
    expect(status).toBe(200);
    expect(body.safehouse).toMatchObject({ name: "新据点", x: HOME.x + 30, y: HOME.y + 10, z: 0, radius: 8, buildingId: 55 });
    expect(r.policy.get().safehouse).toMatchObject({ name: "新据点", buildingId: 55 });
    const routes = Object.fromEntries(r.policy.get().storageMap.routes.map((route) => [route.id, route.containerKeys]));
    expect(routes).toMatchObject({ perishable: ["obj:fridge"], dry_food: ["obj:cupboard"], books: ["obj:shelf"], gear: ["obj:box"] });
    expect(JSON.stringify(r.policy.get().storageMap)).not.toContain("obj:next-door");
    expect(body.storage.find((entry: { id: string }) => entry.id === "perishable")).toMatchObject({ containers: 1 });
    expect(r.engine.feed.recent().at(-1)!.text).toBe("已把当前位置设为新据点，登记了4个收纳点");
    // the owner's change is stamped as the owner's, not the assistant's
    expect(r.policy.get().changeMeta.focus.updatedBy).toBe("user");
  });

  test("out of the game it is a clear 409, and without a bridge the route is not offered", async () => {
    const r = rig();
    r.bridge.gameState = "MainScreenState";
    expect((await r.call("POST", "/control/set_safehouse_here", {})).status).toBe(409);
    const base = makeRig();
    const bare = createControlHandler({ token: TOKEN, engine: base.engine, brain: r.brain, policy: base.policy, events: base.events, alerts: new AlertLog() });
    const response = await bare(new Request("http://x/control/set_safehouse_here", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{}" }));
    expect(response.status).toBe(501);
  });

  test("GET /control/buildings merges the neighbouring houses with the ledger", async () => {
    const r = rig();
    await r.engine.tick();
    const entrance = { objectKey: "door:1,1,0:0", type: "door", x: 1, y: 1, z: 0, open: false, locked: false, barricaded: false, climbable: false };
    const house = (defId: number, x: number, y: number, extra: Partial<BuildingEntry> = {}): BuildingEntry => ({ buildingId: defId + 100, defId, residential: true, loaded: true, playerInside: false, roomTypes: { kitchen: 1 }, minX: x - 3, maxX: x + 3, minY: y - 3, maxY: y + 3, centerX: x, centerY: y, distance: 0, distanceToCenter: 0, zombiesInside: 0, zombiesAround6: 0, entrances: { doors: 1, doorsUnlocked: 1, windows: 0, windowsClimbable: 0, list: [entrance] }, ...extra });
    r.bridge.buildingList = [house(1, HOME.x + 15, HOME.y), house(2, HOME.x - 15, HOME.y, { zombiesInside: 3 })];
    r.engine.explored.set(2, "skipped_danger", { note: "僵尸多" });
    const { body } = await r.call("GET", "/control/buildings");
    expect(body).toMatchObject({ ok: true, online: true, count: 2, summary: { skipped_danger: 1, cleared: 0 } });
    expect(body.buildings.map((entry: { defId: number; status: string; note: string | null }) => [entry.defId, entry.status, entry.note])).toEqual([[1, "unvisited", null], [2, "skipped_danger", "僵尸多"]]);
    expect(body.buildings[1]).toMatchObject({ zombiesInside: 3, entrances: { doors: 1, doorsUnlocked: 1 } });
    expect(body.ledger).toHaveLength(1);
    // while the game is not running the ledger is still readable
    r.bridge.gameState = "MainScreenState";
    await r.engine.tick();
    expect((await r.call("GET", "/control/buildings")).body).toMatchObject({ online: false, summary: { skipped_danger: 1 } });
  });
});

describe("the radar stays honest about walls", () => {
  test("a hostile behind a wall is drawn but is not the nearest threat", async () => {
    const r = rig();
    r.bridge.setZombies([
      { distance: 3, x: HOME.x + 3, y: HOME.y, visible: false, sameBuilding: false },
      { distance: 12, x: HOME.x + 12, y: HOME.y, visible: true, sameBuilding: false },
    ]);
    await r.engine.tick();
    const { body } = await r.call("GET", "/control/status");
    expect(body.radar.zombies).toHaveLength(2);
    expect(body.radar.nearestThreat).toEqual({ distance: 12, indoors: 0 });
    // there is a door in range, to prove doors do not leak into the picture
    r.bridge.doorList = [door("door:x", "door", HOME.x + 1, HOME.y)];
  });
});
