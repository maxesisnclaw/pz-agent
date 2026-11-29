import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_ROOT } from "../src/config";
import * as ui from "../public/app.js";

const read = (name: string) => readFileSync(join(RUNTIME_ROOT, "public", name), "utf8");
const html = read("index.html");
const css = read("styles.css");
const js = read("app.js");

/** Words and marks the owner must never meet on this page. */
const BANNED = [/\bL[012]\b/, /Bridge/i, /compact/i, /policy\.json/i, /stateSeq/i, /\bSSE\b/, /Guarded Intent/i, /\u00b7/, /已同步给助手/, /按你的插话切换/, /保存生效/];

describe("page text: no engine words, no dotted fragments, no saved secrets", () => {
  for (const [name, text] of [["index.html", html], ["app.js", js], ["styles.css", css]] as const) {
    test(`${name} is clean`, () => {
      for (const banned of BANNED) expect(text).not.toMatch(banned);
      expect(text).not.toMatch(/PZ_CONTROL_TOKEN|Bearer [A-Za-z0-9_-]{8,}/);
    });
  }

  test("the real token from runtime/.env (when there is one) appears nowhere in the page files", () => {
    const envFile = join(RUNTIME_ROOT, ".env");
    if (!existsSync(envFile)) return;
    const token = /^PZ_CONTROL_TOKEN=(.+)$/m.exec(readFileSync(envFile, "utf8"))?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (!token) return;
    for (const text of [html, css, js]) expect(text).not.toContain(token);
  });
});

describe("page structure the owner asked for", () => {
  test("top bar: name, a plain status pill, game day and clock, area name, and the three buttons", () => {
    for (const id of ['id="char-name"', 'id="run-pill"', 'id="clock"', 'id="region"']) expect(html).toContain(id);
    for (const label of ["把当前位置设为安全屋", "暂停代管", "安全退服"]) expect(html).toContain(label);
    expect(ui.headerClock({ gameDay: 3, clock: "09:05" })).toBe("游戏第 3 天 09:05");
    // not in a match: no placeholder numbers, one plain sentence
    for (const view of [null, undefined, { gameDay: null, clock: null }, { gameDay: 3, clock: null }, { gameDay: null, clock: "09:05" }, { gameDay: 0, clock: "09:05" }, { gameDay: 3, clock: "--:--" }, { gameDay: 3, clock: "09:05", runState: "offline" }]) expect(ui.headerClock(view)).toBe("未在游戏对局中");
    expect(html).toContain(">未在游戏对局中<");
    expect(ui.headerClock({ gameDay: 3, clock: "09:05", runState: "logged_out" })).toBe("游戏第 3 天 09:05");
    // the pill is text only: no extra dot element in the markup or the style
    expect(html).not.toMatch(/pill-dot|status-dot|<i class="dot"/);
    expect(css).not.toMatch(/\.pill::before|\.dot\b/);
  });

  test("four cards with the asked-for titles; feed filter, quick lines and the input placeholder", () => {
    for (const title of ["行动与插话", "周边雷达", "角色状态", "当前策略"]) expect(html).toContain(`<h2>${title}</h2>`);
    for (const label of ["全部", "行动记录", "游戏公屏"]) expect(html).toContain(`>${label}</button>`);
    for (const label of ["立刻回安全屋", "卸下门口车上的货", "盘点基地食物", "回屋休息读书"]) expect(html).toContain(`>${label}</button>`);
    expect(html).toContain('placeholder="随时插话改计划或追问"');
    for (const label of ["生命", "饱食", "水分", "负重", "伤情", "当前动作"]) expect(html).toContain(`>${label}</span>`);
  });

  test("strategy: every item the brief lists, each with a one-line lock toggle that starts in the right state", () => {
    for (const title of ["当前重心", "搜刮半径", "心愿单", "宵禁", "游戏第 1–9 天，按播出时间看《生活与居住》", "遇锁门窗禁止砸玻璃"]) expect(html).toContain(title);
    expect(html).toContain("以安全屋为圆心");
    expect(html).toContain("回屋锁门");
    expect(html).toContain('id="curfew-on"'); // an independent switch next to the hours
    expect(html).toContain('id="curfew-start"');
    expect(html).toContain('id="curfew-end"');
    const toggles = [...html.matchAll(/data-lock="(\w+)">([^<]+)</g)].map((match) => [match[1], match[2]]);
    expect(toggles).toEqual([
      ["focus", "未锁，助手可改"],
      ["scavengeRadius", "未锁，助手可改"],
      ["wishlist", "未锁，助手可改"],
      ["curfew", "已锁，仅你可改"],
      ["tvSchedule", "未锁，助手可改"],
      ["noSmashGlass", "已锁，仅你可改"],
    ]);
    expect(css).toMatch(/\.lock-toggle\s*{[^}]*white-space:\s*nowrap/);
    // changes apply at once: there is no save button
    expect(html).not.toMatch(/保存|应用|提交/);
    expect(ui.lockLabel(true)).toBe("已锁，仅你可改");
    expect(ui.lockLabel(false)).toBe("未锁，助手可改");
  });

  test("desktop is two columns; at 740 px and below the order is status, feed, strategy, radar with a fixed emergency bar", () => {
    expect(css).toMatch(/\.layout\s*{[^}]*grid-template-columns/);
    const mobile = /@media \(max-width: 740px\)\s*{([\s\S]*)$/.exec(css)?.[1] ?? "";
    expect(mobile).toMatch(/#card-status\s*{\s*order:\s*1/);
    expect(mobile).toMatch(/#card-feed\s*{\s*order:\s*2/);
    expect(mobile).toMatch(/#card-strategy\s*{\s*order:\s*3/);
    expect(mobile).toMatch(/#card-radar\s*{\s*order:\s*4/);
    expect(mobile).toMatch(/\.col\s*{\s*display:\s*contents/);
    expect(mobile).toMatch(/\.emergency-bar\s*{[^}]*position:\s*fixed/);
    expect(html).toMatch(/<nav class="emergency-bar"[\s\S]*暂停代管[\s\S]*安全退服[\s\S]*<\/nav>/);
    // outside the phone layout the bar is not shown; the feed scrolls inside its card
    expect(css).toMatch(/\.emergency-bar\s*{\s*display:\s*none/);
    expect(css).toMatch(/\.feed-list\s*{[^}]*overflow-y:\s*auto/);
  });

  test("light and dark follow the system; the gate asks for the token and nothing is stored in the markup", () => {
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)/);
    expect(html).toContain('name="color-scheme" content="light dark"');
    expect(html).toContain('id="token-input"');
    expect(js).toContain("localStorage");
    expect(js).toContain("Authorization: `Bearer ${state.token}`");
    expect(js).toContain("/control/events?token=");
    expect(js).toContain("status === 401");
  });
});

describe("page logic", () => {
  test("health, satiety and hydration are plain percentages; the weight bar warns only past the return line and then names it", () => {
    expect(ui.weightView({ current: 10, max: 20, ratio: 0.5, returnLine: 0.75, over: false })).toEqual({ percent: 50, text: "10 / 20", over: false, markAt: 75 });
    expect(ui.weightView({ current: 16, max: 20, ratio: 0.8, returnLine: 0.75, over: true })).toMatchObject({ over: true, percent: 80 });
    expect(ui.weightView(null)).toMatchObject({ percent: 0, over: false });
    expect(js).toContain('markLabel.hidden = !weight.over');
    expect(html).toContain(">回巢线<");
    // all three vital bars share the one accent colour; only the weight bar has a warning variant
    expect(css).toMatch(/\.bar\s*>\s*i\s*{[^}]*background:\s*var\(--accent\)/);
    expect(css).toMatch(/\.bar\.warn\s*>\s*i\s*{[^}]*var\(--warn\)/);
    expect(html.match(/id="bar-(health|satiety|hydration)"/g)).toHaveLength(3);
  });

  test("the reason line appears only when the assistant changed the item, with its time and what it did", () => {
    const stamp = new Date(2026, 10, 28, 9, 19).toISOString(); // local 09:19
    expect(ui.reasonLine({ updatedBy: "assistant", updatedAt: stamp, reason: "南侧僵尸增多", verb: "收窄" })).toBe("09:19 助手收窄：南侧僵尸增多");
    expect(ui.reasonLine({ updatedBy: "user", updatedAt: stamp, reason: null })).toBe("");
    expect(ui.reasonLine({ updatedBy: "assistant", updatedAt: stamp, reason: null })).toBe("");
    expect(ui.reasonLine(undefined)).toBe("");
    expect(ui.reasonLine({ updatedBy: "assistant", updatedAt: stamp, reason: "天黑得早" })).toBe("09:19 助手调整：天黑得早");
  });

  test("threat readout, feed filters and speakers", () => {
    expect(ui.threatText({ distance: 12.4, indoors: 2 })).toBe("最近威胁 12 格（室内 2 只）");
    expect(ui.threatText(null)).toBe("最近威胁 无");
    const items = [{ id: 1, kind: "pub", text: "a" }, { id: 2, kind: "assistant", text: "b" }, { id: 3, kind: "user", text: "c" }];
    expect(ui.filterFeed(items, "all")).toHaveLength(3);
    expect(ui.filterFeed(items, "pub").map((item: { id: number }) => item.id)).toEqual([1]);
    expect(ui.filterFeed(items, "actions").map((item: { id: number }) => item.id)).toEqual([2, 3]);
    expect(ui.feedWho({ kind: "assistant" })).toBe("助手");
    expect(ui.feedWho({ kind: "user" })).toBe("你");
    expect(ui.feedWho({ kind: "pub", author: "阿狸" })).toBe("阿狸");
  });

  test("a wish typed in plain words becomes a safe pattern and keeps its words for display", () => {
    const wish = ui.wishFromText(" 汽油(罐) ", "3", 1700000000000)!;
    expect(wish).toMatchObject({ label: "汽油(罐)", maxCount: 3, mode: "auto_grab", addedBy: "user" });
    expect(new RegExp(wish.match, "i").test("汽油(罐)")).toBe(true);
    expect(ui.wishFromText("   ", 1)).toBeNull();
    expect(ui.wishFromText("x", 500)!.maxCount).toBe(99);
    expect(ui.wishLabel({ match: "Gas\\.Can", maxCount: 1, addedBy: "assistant" })).toBe("Gas.Can");
    expect(js).toContain("（助手添加）");
  });
});

describe("radar drawing", () => {
  const model = (zombies: Array<{ x: number; y: number; distance: number; hunting?: boolean }>, extra = {}) => ({
    player: { x: 108, y: 96, z: 0 },
    safehouse: { name: "安全屋", x: 100, y: 100, radius: 8 },
    scavengeRadius: 80,
    zombies: zombies.map((zombie) => ({ hunting: false, visible: true, sameBuilding: false, ...zombie })),
    buildings: [
      { id: 1, x: 120, y: 100, status: "unvisited", zombies: 0 },
      { id: 2, x: 80, y: 110, status: "cleared", zombies: 0 },
      { id: 3, x: 101, y: 90, status: "skipped_danger", zombies: 5 },
    ],
    nearestThreat: { distance: 6, indoors: 0 },
    ...extra,
  });
  const labelBoxes = (result: ReturnType<typeof ui.buildRadarSvg>) => result.placed;
  const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  test("four compass points, the dashed scavenge circle and its label, the safehouse and the character", () => {
    const { svg, placed } = ui.buildRadarSvg(model([{ x: 104, y: 103, distance: 5 }]));
    for (const point of ["北", "南", "东", "西"]) expect(svg).toContain(`>${point}</text>`);
    expect(svg).toContain('class="radar-ring"');
    expect(css).toMatch(/\.radar-ring\s*{[^}]*stroke-dasharray/);
    const texts = placed.map((label) => label.text);
    expect(texts).toEqual(expect.arrayContaining(["角色", "安全屋", "搜刮 80 格", "5 格"]));
    expect(svg).toContain('class="radar-zombie');
    expect(svg).toContain("radar-house todo");
    expect(svg).toContain("radar-house done");
  });

  test("the legend names exactly the five kinds of mark", () => {
    expect(ui.LEGEND.map((entry) => entry.text)).toEqual(["角色", "安全屋", "僵尸", "待搜", "已搜空"]);
  });

  test("labels never cover each other or a dot, even with a crowd of zombies on one spot", () => {
    const crowd = Array.from({ length: 15 }, (_, index) => ({ x: 110 + (index % 4) * 0.5, y: 102 + Math.floor(index / 4) * 0.5, distance: 10 + index * 0.1, hunting: index % 5 === 0 }));
    const result = ui.buildRadarSvg(model(crowd));
    const boxes = labelBoxes(result);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i]!, boxes[j]!)).toBe(false);
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(360);
      expect(box.y + box.h).toBeLessThanOrEqual(360);
      for (const dot of result.dots) expect(overlap(box, { x: dot.x - dot.r, y: dot.y - dot.r, w: dot.r * 2, h: dot.r * 2 })).toBe(false);
    }
    // the character and the safehouse always keep their names
    expect(boxes.map((box) => box.text)).toEqual(expect.arrayContaining(["角色", "安全屋"]));
  });

  test("placement is pure and drops a label that fits nowhere instead of overdrawing", () => {
    const bounds = { x: 0, y: 0, w: 60, h: 20 };
    const placed = ui.placeLabels([{ id: "a", text: "很长很长很长的名字", x: 30, y: 10, r: 4 }], [{ x: 30, y: 10, r: 4 }], bounds);
    expect(placed).toEqual([]);
    const fits = ui.placeLabels([{ id: "b", text: "近", x: 30, y: 10, r: 4 }], [{ x: 30, y: 10, r: 4 }], bounds);
    expect(fits).toHaveLength(1);
  });

  test("with no safehouse the character is the centre; far things are pinned to the rim instead of vanishing", () => {
    const noHome = ui.radarGeometry(model([], { safehouse: null }));
    expect(noHome.origin).toEqual({ x: 108, y: 96, z: 0 });
    const far = noHome.project(108 + 5000, 96);
    expect(far.clamped).toBe(true);
    expect(Math.hypot(far.x - noHome.centre, far.y - noHome.centre)).toBeLessThan(noHome.centre);
    expect(ui.buildRadarSvg(model([], { safehouse: null, player: null })).svg).toContain("radar-bg");
  });
});
