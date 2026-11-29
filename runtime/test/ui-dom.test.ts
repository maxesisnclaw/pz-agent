import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { RUNTIME_ROOT } from "../src/config";
import { sleep } from "./harness";

/**
 * Runs the real page script against a DOM (happy-dom) with a scripted server behind fetch and the live stream:
 * the gate, the first paint, pushed updates, and what every control sends. No browser, no window on the desktop.
 */

const indexHtml = readFileSync(join(RUNTIME_ROOT, "public", "index.html"), "utf8");
const bodyHtml = /<body>([\s\S]*)<\/body>/.exec(indexHtml)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");

const TOKEN = "dom-test-token";
const meta = { updatedBy: "user", updatedAt: "1970-01-01T00:00:00.000Z", reason: null, verb: null };

const strategy = (overrides: Record<string, unknown> = {}) => ({
  version: 3,
  safehouse: { name: "测试屋", radius: 8 },
  focus: { value: "scavenge", locked: false, meta },
  scavengeRadius: { value: 80, locked: false, meta },
  wishlist: {
    value: [
      { id: "a", match: "Bandage", label: "绷带", maxCount: 3, mode: "auto_grab", addedBy: "user" },
      { id: "b", match: "Petrol\\.Can", maxCount: 1, mode: "ask_l2", addedBy: "assistant" },
    ],
    locked: false,
    meta,
  },
  curfew: { value: { enabled: true, startHour: 20, endHour: 6 }, locked: true, meta },
  tvSchedule: { value: { enabled: true, untilDay: 9, volume: 0.15, channel: "Life and Living" }, locked: false, meta },
  noSmashGlass: { value: true, locked: true, meta },
  ...overrides,
});

const view = (overrides: Record<string, unknown> = {}) => ({
  name: "Test Survivor",
  runState: "active",
  runStateLabel: "代管中",
  gameDay: 3,
  clock: "09:05",
  region: "测试屋（厨房）",
  health: 87,
  satiety: 63,
  hydration: 40,
  weight: { current: 16, max: 20, ratio: 0.8, returnLine: 0.75, over: true },
  injuries: ["左手出血（未包扎）"],
  action: "空闲",
  ...overrides,
});

const radar = () => ({
  player: { x: 108, y: 96, z: 0 },
  safehouse: { name: "测试屋", x: 100, y: 100, radius: 8 },
  scavengeRadius: 80,
  zombies: [{ x: 104, y: 103, distance: 5, hunting: true, visible: true, sameBuilding: false }],
  buildings: [{ id: 1, x: 120, y: 100, status: "unvisited", zombies: 0 }, { id: 2, x: 80, y: 100, status: "cleared", zombies: 0 }],
  nearestThreat: { distance: 5, indoors: 0 },
});

const feedItems = [
  { id: 1, at: new Date(2026, 10, 28, 9, 5).toISOString(), kind: "pub", text: "有人吗", author: "阿狸" },
  { id: 2, at: new Date(2026, 10, 28, 9, 6).toISOString(), kind: "assistant", text: "开始：出门逐栋搜刮附近民宅" },
  { id: 3, at: new Date(2026, 10, 28, 9, 7).toISOString(), kind: "user", text: "先回屋" },
];

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Array<(event: { data: string }) => void>>();
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, handler: (event: { data: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]);
  }
  close() {
    this.closed = true;
  }
  emit(name: string, data: unknown) {
    for (const handler of this.listeners.get(name) ?? []) handler({ data: JSON.stringify(data) });
  }
}

interface Sent {
  method: string;
  path: string;
  body: any;
  authorization: string | null;
}

const globals = ["document", "localStorage", "fetch", "EventSource", "confirm"] as const;
const saved: Record<string, unknown> = {};
let counter = 0;

afterEach(() => {
  for (const name of globals) {
    if (name in saved) (globalThis as any)[name] = saved[name];
    else delete (globalThis as any)[name];
    delete saved[name];
  }
  FakeEventSource.instances.length = 0;
});

async function mount(options: { token?: string | null; acceptedToken?: string; confirmAnswer?: boolean } = {}) {
  const window = new Window({ url: "http://localhost:18899/", settings: { disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true, disableCSSFileLoading: true } });
  window.document.body.innerHTML = bodyHtml;
  if (options.token !== null && options.token !== undefined) window.localStorage.setItem("pz-control-token", options.token);
  const sent: Sent[] = [];
  const accepted = options.acceptedToken ?? TOKEN;
  const fakeFetch = async (input: string, init: RequestInit = {}) => {
    const authorization = (init.headers as Record<string, string> | undefined)?.Authorization ?? null;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ method: init.method ?? "GET", path: input, body, authorization });
    if (authorization !== `Bearer ${accepted}`) return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
    if (input === "/control/status") return new Response(JSON.stringify({ ok: true, view: view(), radar: radar(), strategy: strategy(), feed: feedItems }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  for (const name of globals) saved[name] = (globalThis as any)[name];
  Object.assign(globalThis, { document: window.document, localStorage: window.localStorage, fetch: fakeFetch, EventSource: FakeEventSource, confirm: () => options.confirmAnswer ?? true });
  counter += 1;
  const path = join(RUNTIME_ROOT, "public", "app.js");
  await import(`${path}?dom=${counter}`);
  const $ = (id: string): any => window.document.getElementById(id)!;
  const click = (el: any) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  const change = (el: any) => el.dispatchEvent(new window.Event("change", { bubbles: true }));
  const submit = (el: any) => el.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  const live = () => FakeEventSource.instances.at(-1)!;
  const posts = () => sent.filter((entry) => entry.method === "POST");
  return { window, $, click, change, submit, sent, live, posts };
}

describe("token gate", () => {
  test("without a saved token only the token box is shown; typing a good token opens the page and keeps the token in localStorage", async () => {
    const ui = await mount({ token: null });
    await sleep(320);
    expect(ui.$("gate").hidden).toBe(false);
    expect(ui.$("app").hidden).toBe(true);
    (ui.$("token-input") as HTMLInputElement).value = TOKEN;
    ui.submit(ui.$("gate-form"));
    await sleep(350);
    expect(ui.$("app").hidden).toBe(false);
    expect(ui.$("gate").hidden).toBe(true);
    expect(ui.window.localStorage.getItem("pz-control-token")).toBe(TOKEN);
    // every request carries the bearer header; the live stream carries the token in its address
    expect(ui.sent.every((entry) => entry.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(ui.live().url).toBe(`/control/events?token=${TOKEN}`);
  });

  test("a wrong token is turned away with a short message and nothing is saved", async () => {
    const ui = await mount({ token: null, acceptedToken: "something-else" });
    await sleep(320);
    (ui.$("token-input") as HTMLInputElement).value = "nope";
    ui.submit(ui.$("gate-form"));
    await sleep(350);
    expect(ui.$("gate").hidden).toBe(false);
    expect(ui.$("app").hidden).toBe(true);
    expect(ui.$("gate-error").textContent).toBe("令牌不对，请重新输入");
    expect(ui.window.localStorage.getItem("pz-control-token")).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  test("a saved token the server no longer accepts drops back to the gate and is forgotten", async () => {
    const ui = await mount({ token: "stale", acceptedToken: TOKEN });
    await sleep(350);
    expect(ui.$("gate").hidden).toBe(false);
    expect(ui.$("app").hidden).toBe(true);
    expect(ui.window.localStorage.getItem("pz-control-token")).toBeNull();
  });

  test("a 401 on a later action smoothly returns to the gate", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(60);
    expect(ui.$("app").hidden).toBe(false);
    ui.window.localStorage.setItem("pz-control-token", TOKEN);
    // the server now rejects: rebuild fetch to answer 401 for everything
    (globalThis as any).fetch = async () => new Response("{}", { status: 401 });
    ui.click(ui.$("btn-pause"));
    await sleep(350);
    expect(ui.$("gate").hidden).toBe(false);
    expect(ui.$("app").hidden).toBe(true);
    expect(ui.$("gate-error").textContent).toContain("令牌");
    expect(ui.live().closed).toBe(true);
  });
});

describe("first paint and pushed updates", () => {
  test("header, status card, strategy and radar are filled from the first status", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    expect(ui.$("char-name").textContent).toBe("Test Survivor");
    expect(ui.$("run-pill").textContent).toBe("代管中");
    expect(ui.$("run-pill").className).toBe("pill active");
    expect(ui.$("clock").textContent).toBe("游戏第 3 天 09:05");
    expect(ui.$("region").textContent).toBe("测试屋（厨房）");
    expect(ui.$("val-health").textContent).toBe("87%");
    expect(ui.$("val-satiety").textContent).toBe("63%");
    expect(ui.$("val-hydration").textContent).toBe("40%");
    expect((ui.$("bar-satiety").firstElementChild as any).style.width).toBe("63%");
    // weight is past the 75 % line: warning colour and the line is named
    expect(ui.$("bar-weight").classList.contains("warn")).toBe(true);
    expect(ui.$("mark-label").hidden).toBe(false);
    expect(ui.$("val-weight").textContent).toBe("16 / 20");
    expect(ui.$("injuries").textContent).toContain("左手出血（未包扎）");
    expect(ui.$("threat").textContent).toBe("最近威胁 5 格（室内 0 只）");
    expect(ui.$("radar").innerHTML).toContain("radar-ring");
    expect(ui.$("legend").textContent).toBe("角色安全屋僵尸待搜已搜空");
    // the strategy blackboard
    expect(ui.$("radius-sub").textContent).toBe("以安全屋为圆心 80 格");
    expect((ui.$("radius-range") as HTMLInputElement).value).toBe("80");
    expect((ui.$("curfew-on") as HTMLInputElement).checked).toBe(true);
    expect((ui.$("curfew-start") as HTMLSelectElement).value).toBe("20");
    expect((ui.$("tv-on") as HTMLInputElement).checked).toBe(true);
    expect((ui.$("glass-on") as HTMLInputElement).checked).toBe(true);
    const toggles = [...ui.window.document.querySelectorAll("[data-lock]")].map((el) => `${el.getAttribute("data-lock")}:${el.textContent}`);
    expect(toggles).toEqual(["focus:未锁，助手可改", "scavengeRadius:未锁，助手可改", "wishlist:未锁，助手可改", "curfew:已锁，仅你可改", "tvSchedule:未锁，助手可改", "noSmashGlass:已锁，仅你可改"]);
    // no reason lines when nobody but the owner has touched anything
    expect([...ui.window.document.querySelectorAll("[data-note]")].every((el) => (el as any).hidden)).toBe(true);
    // wishlist: the assistant's entry is marked and highlighted
    const wishes = [...ui.window.document.querySelectorAll("#wish-list li")];
    expect(wishes.map((el) => el.firstElementChild!.textContent)).toEqual(["绷带 ×3", "Petrol.Can ×1（助手添加）"]);
    expect(wishes[1]!.className).toContain("assistant");
    expect(wishes[0]!.className).not.toContain("assistant");
  });

  test("the feed lists everything, filters to actions or to the game chat, and takes new lines from the stream", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    const rows = () => [...ui.window.document.querySelectorAll("#feed-list .feed-item")].map((el) => `${el.className.split(" ")[1]}:${el.querySelector(".who")!.textContent}:${el.querySelector(".text")!.textContent}`);
    expect(rows()).toEqual(["pub:阿狸:有人吗", "assistant:助手:开始：出门逐栋搜刮附近民宅", "user:你:先回屋"]);
    ui.click(ui.window.document.querySelector('[data-filter="actions"]')!);
    expect(rows()).toEqual(["assistant:助手:开始：出门逐栋搜刮附近民宅", "user:你:先回屋"]);
    ui.click(ui.window.document.querySelector('[data-filter="pub"]')!);
    expect(rows()).toEqual(["pub:阿狸:有人吗"]);
    expect(ui.window.document.querySelector('[data-filter="pub"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(ui.window.document.querySelector('[data-filter="all"]')!.getAttribute("aria-pressed")).toBe("false");
    ui.click(ui.window.document.querySelector('[data-filter="all"]')!);
    ui.live().emit("feed", { id: 4, at: new Date(2026, 10, 28, 9, 8).toISOString(), kind: "assistant", text: "调整了策略：南侧僵尸增多" });
    ui.live().emit("feed", { id: 4, at: new Date(2026, 10, 28, 9, 8).toISOString(), kind: "assistant", text: "调整了策略：南侧僵尸增多" }); // a repeat changes nothing
    expect(rows()).toHaveLength(4);
    expect(rows().at(-1)).toBe("assistant:助手:调整了策略：南侧僵尸增多");
    expect(ui.window.document.querySelector("#feed-list .feed-item .time")!.textContent).toBe("09:05");
  });

  test("the action list sits on the newest line, follows new lines only while it is at the bottom, and stops following once the owner scrolls up", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    const list: any = ui.$("feed-list");
    let height = 500;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });

    // at the bottom: a new line keeps the newest row in view
    list.scrollTop = 300;
    ui.live().emit("feed", { id: 7, at: new Date(2026, 10, 28, 9, 9).toISOString(), kind: "assistant", text: "卸货完成" });
    expect(list.scrollTop).toBe(500);

    // the owner scrolls up to read back: a new line must not yank the list away from him
    list.scrollTop = 120;
    list.dispatchEvent(new ui.window.Event("scroll"));
    height = 560;
    ui.live().emit("feed", { id: 8, at: new Date(2026, 10, 28, 9, 10).toISOString(), kind: "assistant", text: "又一条" });
    expect(list.scrollTop).toBe(120);

    // back at the bottom it follows again
    list.scrollTop = 360; // 560 - 360 - 200 = 0
    list.dispatchEvent(new ui.window.Event("scroll"));
    height = 620;
    ui.live().emit("feed", { id: 9, at: new Date(2026, 10, 28, 9, 11).toISOString(), kind: "assistant", text: "再一条" });
    expect(list.scrollTop).toBe(620);
  });

  test("a pushed policy shows the assistant's reason under that item, in its own words, and nowhere else", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    const stamp = new Date(2026, 10, 28, 9, 19).toISOString();
    ui.live().emit(
      "policy",
      strategy({
        scavengeRadius: { value: 40, locked: false, meta: { updatedBy: "assistant", updatedAt: stamp, reason: "南侧僵尸增多", verb: "收窄" } },
        focus: { value: "rest", locked: true, meta },
        wishlist: { value: [], locked: false, meta },
      }),
    );
    const notes = Object.fromEntries([...ui.window.document.querySelectorAll("[data-note]")].map((el) => [el.getAttribute("data-note"), (el as any).hidden ? "" : el.textContent]));
    expect(notes.scavengeRadius).toBe("09:19 助手收窄：南侧僵尸增多");
    expect(Object.entries(notes).filter(([, text]) => text !== "")).toHaveLength(1);
    expect(ui.$("radius-sub").textContent).toBe("以安全屋为圆心 40 格");
    expect(ui.window.document.querySelector('[data-lock="focus"]')!.textContent).toBe("已锁，仅你可改");
    expect(ui.window.document.querySelector('[data-focus="rest"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(ui.window.document.querySelectorAll("#wish-list li")).toHaveLength(0);
    const text = ui.window.document.body.textContent!;
    expect(text).not.toContain("已同步给助手");
    expect(text).not.toContain("按你的插话切换");
  });

  test("pause and safe logout show in the pill and on both pause buttons", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    ui.live().emit("status", { view: view({ runState: "paused", runStateLabel: "已暂停（手动接管）" }), radar: radar() });
    expect(ui.$("run-pill").textContent).toBe("已暂停（手动接管）");
    expect(ui.$("run-pill").className).toBe("pill paused");
    expect(ui.$("btn-pause").textContent).toBe("恢复代管");
    expect(ui.$("btn-pause-m").textContent).toBe("恢复代管");
    ui.live().emit("status", { view: view({ runState: "logged_out", runStateLabel: "已安全退服", weight: { current: 5, max: 20, ratio: 0.25, returnLine: 0.75, over: false } }), radar: radar() });
    expect(ui.$("run-pill").textContent).toBe("已安全退服");
    expect(ui.$("btn-pause").textContent).toBe("暂停代管");
    expect(ui.$("bar-weight").classList.contains("warn")).toBe(false);
    expect(ui.$("mark-label").hidden).toBe(true);
    ui.live().emit("alert", { level: "warn", text: "冰箱空了" });
    expect(ui.$("toast").textContent).toBe("提醒：冰箱空了");
  });
});

describe("what the controls send", () => {
  test("lock toggles, focus, radius, curfew, TV and glass switches change the shared strategy at once (no save button)", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    ui.click(ui.window.document.querySelector('[data-lock="focus"]')!);
    ui.click(ui.window.document.querySelector('[data-lock="curfew"]')!);
    ui.click(ui.window.document.querySelector('[data-focus="rest"]')!);
    const range = ui.$("radius-range") as HTMLInputElement;
    range.value = "55";
    ui.change(range);
    const number = ui.$("radius-number") as HTMLInputElement;
    number.value = "62";
    ui.change(number);
    const curfew = ui.$("curfew-on") as HTMLInputElement;
    curfew.checked = false;
    ui.change(curfew);
    const start = ui.$("curfew-start") as HTMLSelectElement;
    start.value = "21";
    ui.change(start);
    const tv = ui.$("tv-on") as HTMLInputElement;
    tv.checked = false;
    ui.change(tv);
    const glass = ui.$("glass-on") as HTMLInputElement;
    glass.checked = false;
    ui.change(glass);
    await sleep(60);
    expect(ui.posts().map((entry) => [entry.path, entry.body])).toEqual([
      ["/control/policy/lock", { field: "focus", locked: true }],
      ["/control/policy/lock", { field: "curfew", locked: false }],
      ["/control/policy", { focus: "rest" }],
      ["/control/policy", { scavengeRadius: 55 }],
      ["/control/policy", { scavengeRadius: 62 }],
      ["/control/policy", { curfew: { enabled: false } }],
      ["/control/policy", { curfew: { startHour: 21 } }],
      ["/control/policy", { tvSchedule: { enabled: false } }],
      ["/control/policy", { noSmashGlass: false }],
    ]);
    expect(ui.posts().every((entry) => entry.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("wishlist: add keeps the old entries and brands the new one with the owner's words; delete sends the rest", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    (ui.$("wish-text") as HTMLInputElement).value = "汽油罐";
    (ui.$("wish-count") as HTMLInputElement).value = "2";
    ui.submit(ui.$("wish-form"));
    await sleep(40);
    const added = ui.posts().at(-1)!.body.wishlist;
    expect(added).toHaveLength(3);
    expect(added[2]).toMatchObject({ label: "汽油罐", match: "汽油罐", maxCount: 2, mode: "auto_grab", addedBy: "user" });
    expect(added[0].id).toBe("a");
    ui.click(ui.window.document.querySelector("#wish-list li button")!);
    await sleep(40);
    expect(ui.posts().at(-1)!.body.wishlist.map((entry: { id: string }) => entry.id)).toEqual(["b"]);
    // an empty box sends nothing
    const before = ui.posts().length;
    ui.submit(ui.$("wish-form"));
    await sleep(20);
    expect(ui.posts()).toHaveLength(before);
  });

  test("interjections: the box, Enter and the quick lines all go to the same place; an empty box does nothing", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    (ui.$("say-input") as HTMLInputElement).value = "  先别出门  ";
    ui.submit(ui.$("say-form"));
    await sleep(30);
    expect((ui.$("say-input") as HTMLInputElement).value).toBe("");
    ui.submit(ui.$("say-form"));
    ui.click(ui.window.document.querySelector('[data-say*="回屋休息"]')!);
    await sleep(30);
    expect(ui.posts().map((entry) => [entry.path, entry.body])).toEqual([
      ["/control/directive", { text: "先别出门" }],
      ["/control/directive", { text: "回屋休息，有书就读书" }],
    ]);
    const quick = [...ui.window.document.querySelectorAll("#quick button")].map((el) => el.textContent);
    expect(quick).toEqual(["立刻回安全屋", "卸下门口车上的货", "盘点基地食物", "回屋休息读书"]);
    expect((ui.$("say-input") as HTMLInputElement).placeholder).toBe("随时插话改计划或追问");
  });

  test("pause toggles to resume; safe logout and the safehouse button ask first; declining sends nothing", async () => {
    const ui = await mount({ token: TOKEN });
    await sleep(80);
    ui.click(ui.$("btn-pause"));
    await sleep(30);
    ui.live().emit("status", { view: view({ runState: "paused", runStateLabel: "已暂停（手动接管）" }), radar: radar() });
    ui.click(ui.$("btn-pause-m"));
    ui.click(ui.$("btn-logout-m"));
    ui.click(ui.$("btn-safehouse"));
    await sleep(40);
    expect(ui.posts().map((entry) => entry.path)).toEqual(["/control/pause", "/control/resume", "/control/safe_logout", "/control/set_safehouse_here"]);

    const declined = await mount({ token: TOKEN, confirmAnswer: false });
    await sleep(80);
    declined.click(declined.$("btn-logout"));
    declined.click(declined.$("btn-safehouse"));
    await sleep(30);
    expect(declined.posts()).toHaveLength(0);
  });
});
