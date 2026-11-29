import { describe, expect, test } from "bun:test";
import { BridgeClient } from "../src/bridge-client";
import { buildBroadcast } from "../src/broadcast";
import { ChatDeduper, isSystemChat } from "../src/chat-filter";
import { ExploredBuildings } from "../src/explored";
import { plainWords } from "../src/plain";
import { SYSTEM_PROMPT } from "../src/prompt";
import { ShiftTracker } from "../src/shift";
import { makeRig } from "./harness";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("bridge client: the two UI endpoints", () => {
  test("GET /ui/windows and POST /ui/dismiss with only the white-listed target", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const client = new BridgeClient({
      baseUrl: "http://bridge/",
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method!, body: init.body as string | undefined });
        return reply(200, { ok: true, windows: [], dismissed: true });
      }) as unknown as typeof fetch,
    });
    await client.uiWindows();
    await client.uiDismiss("survival_guide");
    await client.uiDismiss("survival_guide", { persist: true });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual(["GET http://bridge/ui/windows", "POST http://bridge/ui/dismiss", "POST http://bridge/ui/dismiss"]);
    expect(JSON.parse(seen[1]!.body!)).toEqual({ target: "survival_guide", persist: false });
    expect(JSON.parse(seen[2]!.body!)).toEqual({ target: "survival_guide", persist: true });
  });
});

describe("Survival Guide: closed once per session through the white-listed dismiss", () => {
  test("the first tick in the game asks once; later ticks do not; a new session asks again", async () => {
    const rig = makeRig();
    rig.bridge.survivalGuideVisible = true;
    await rig.engine.tick();
    expect(rig.bridge.called("uiDismiss")).toHaveLength(1);
    expect(rig.bridge.called("uiDismiss")[0]!.args).toEqual({ target: "survival_guide" });
    expect(rig.bridge.survivalGuideVisible).toBe(false);
    expect(rig.bridge.showSurvivalGuideOption).toBe(false);
    await rig.engine.tick();
    await rig.engine.tick();
    expect(rig.bridge.called("uiDismiss")).toHaveLength(1);
    // the character leaves to the menu and comes back: a new session, the tutorial window may pop up again
    rig.bridge.gameState = "MainScreenState";
    await rig.engine.tick();
    rig.bridge.gameState = "IngameState";
    rig.bridge.survivalGuideVisible = true;
    await rig.engine.tick();
    expect(rig.bridge.called("uiDismiss")).toHaveLength(2);
    expect(rig.bridge.survivalGuideVisible).toBe(false);
  });

  test("nothing is asked on a menu screen, while a person has the keyboard, or when the bridge is too old to know the route", async () => {
    const menu = makeRig();
    menu.bridge.gameState = "MainScreenState";
    await menu.engine.tick();
    expect(menu.bridge.called("uiDismiss")).toHaveLength(0);

    const human = makeRig();
    await human.engine.pause();
    await human.engine.tick();
    expect(human.bridge.called("uiDismiss")).toHaveLength(0);

    const old = makeRig();
    old.bridge.uiDismissMissing = true;
    await old.engine.tick();
    expect(old.bridge.called("uiDismiss")).toHaveLength(1);
    expect(old.engine.status().online).toBe(true); // a 404 costs a log line, not the session
    await old.engine.tick();
    expect(old.bridge.called("uiDismiss")).toHaveLength(1);
  });

  test("the runtime offers no other dismiss target: the only name in the type and the client is survival_guide", async () => {
    const client = new BridgeClient({ fetchImpl: (async () => reply(200, { ok: true })) as unknown as typeof fetch });
    // @ts-expect-error nothing but "survival_guide" type-checks
    void client.uiDismiss("spawn_selection");
    expect(true).toBe(true);
  });
});

describe("the game's own announcements are not teammates", () => {
  test("which lines count as the system's", () => {
    expect(isSystemChat({ author: "Server", text: "Welcome to Project Zomboid" })).toBe(true);
    expect(isSystemChat({ author: " server ", text: "hi" })).toBe(true);
    expect(isSystemChat({ author: "", text: "anything" })).toBe(true);
    expect(isSystemChat({ author: "谁", text: "Welcome to Project Zomboid, survivor!" })).toBe(true);
    expect(isSystemChat({ author: "阿狸", text: "在吗" })).toBe(false);
    expect(isSystemChat({ author: "阿狸", text: "我刚看了 welcome to project zomboid 的欢迎语" })).toBe(false);
  });

  test("a repeat within the window is one line, later it is a new one", () => {
    const dedupe = new ChatDeduper(5_000);
    const line = { channel: "all", author: "阿狸", text: "1" };
    expect(dedupe.isDuplicate(line, 1_000)).toBe(false);
    expect(dedupe.isDuplicate(line, 2_000)).toBe(true);
    expect(dedupe.isDuplicate({ ...line, author: "老周" }, 2_100)).toBe(false);
    expect(dedupe.isDuplicate(line, 20_000)).toBe(false);
  });

  test("a Server welcome never reaches the feed, the stream pages or the assistant; a teammate's repeated line counts once", async () => {
    const rig = makeRig();
    await rig.engine.tick(); // attaches to the chat log: whatever was there before is history
    rig.bridge.say("Server", "Welcome to Project Zomboid");
    rig.bridge.say("Server", "Welcome to Project Zomboid");
    rig.bridge.say("", "some system line");
    rig.bridge.say("阿狸", "在吗");
    rig.bridge.say("阿狸", "在吗");
    await rig.engine.tick();
    const pub = rig.engine.feed.recent().filter((item) => item.kind === "pub");
    expect(pub.map((item) => `${item.author}:${item.text}`)).toEqual(["阿狸:在吗"]);
    const chats = rig.events.peek().filter((event) => event.kind === "CHAT");
    expect(chats.map((event) => event.text)).toEqual(["阿狸: 在吗"]);
    expect(chats.some((event) => /Server/.test(event.text))).toBe(false);

    const broadcast = buildBroadcast({ status: rig.engine.status(), state: rig.engine.latestState(), policy: rig.policy.get(), feed: rig.engine.feed.recent(), explored: new ExploredBuildings(null), shift: new ShiftTracker(null).summary() });
    expect(broadcast.chat.map((line) => line.tag)).toEqual(["队友 阿狸"]);
    expect(JSON.stringify(broadcast)).not.toContain("Server");
  });

  test("lines already sitting in the feed under the author Server are kept off the broadcast too", () => {
    const rig = makeRig();
    rig.engine.feed.push("pub", "Welcome to Project Zomboid", { author: "Server" });
    rig.engine.feed.push("pub", "晚点去北边吗", { author: "阿狸" });
    const broadcast = buildBroadcast({ status: rig.engine.status(), state: null, policy: rig.policy.get(), feed: rig.engine.feed.recent(), explored: new ExploredBuildings(null), shift: new ShiftTracker(null).summary() });
    expect(broadcast.chat.map((line) => line.text)).toEqual(["晚点去北边吗"]);
    expect(broadcast.human.lastChat?.tag).toBe("队友 阿狸");
  });
});

describe("words: the assistant's reasons are plain Chinese", () => {
  test("internal code names become words", () => {
    expect(plainWords("focus 改成 rest，scavenge 先停")).toBe("重心改成在家休息，搜刮先停");
    expect(plainWords("先 organize 再 scavenge_neighborhood")).toBe("先整理基地再逐栋搜刮");
    expect(plainWords("被 L0 叫回来，L2 再试")).toBe("被自动反射叫回来，助手再试");
    expect(plainWords("restore 和 restful 不动")).toBe("restore 和 restful 不动");
    expect(plainWords("南侧僵尸多，先收窄范围")).toBe("南侧僵尸多，先收窄范围");
  });

  test("the system prompt writes the silence-first law down", () => {
    for (const must of ["公屏静默优先", "只有下面 4 种情况", "队友在公屏向你提问", "高价值目标", "卸完货", "遇险求救", "即将退服", "明确指示", "严禁在没人发问时", "日常走动、卡门、绕路、宵禁回屋", "被系统喊回来", "L0", "L1", "L2", "纯中文", "scavenge"]) expect(SYSTEM_PROMPT).toContain(must);
    expect(SYSTEM_PROMPT).toContain("update_strategy 的 reason");
    expect(SYSTEM_PROMPT).toContain("服务器欢迎语");
    // still constant: no dates, clock times or long numbers
    expect(SYSTEM_PROMPT).not.toMatch(/\d{3,}/);
  });
});

describe("a new session starts clean", () => {
  test("the engine tells the pages where this session's feed begins", async () => {
    const rig = makeRig();
    await rig.engine.tick();
    const first = rig.engine.status().sessionStartFeedId;
    rig.engine.feed.push("assistant", "退服已确认", { tag: "decision" });
    rig.bridge.gameState = "MainScreenState";
    await rig.engine.tick();
    expect(rig.engine.status().sessionStartFeedId).toBe(first);
    rig.bridge.gameState = "IngameState";
    await rig.engine.tick();
    expect(rig.engine.status().sessionStartFeedId).toBe(rig.engine.feed.lastId);
  });
});
