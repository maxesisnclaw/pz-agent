import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import * as overlay from "../public/overlay.js";
import { buildBroadcast } from "../src/broadcast";
import { DEFAULT_CHANGELOG_FILE, loadChangelog, parseChangelog } from "../src/changelog";
import { RUNTIME_ROOT } from "../src/config";
import { ExploredBuildings } from "../src/explored";
import { ShiftTracker } from "../src/shift";
import { makeRig } from "./harness";

const publicFile = (name: string) => readFileSync(join(RUNTIME_ROOT, "public", name), "utf8");
const bodyOf = (html: string) => /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");

describe("changelog.json: the release notes in the viewer's words", () => {
  const view = loadChangelog(DEFAULT_CHANGELOG_FILE, 1_000)!;

  test("the newest release is v0.8.6 (the little actions, the main objective and the helicopter), and the card recaps v0.8.5", () => {
    expect(view.version).toBe("v0.8.6");
    expect(view.date).toBe("12/02");
    expect(view.items).toEqual([
      "画面左下新增实时小操作淡出提示，拿了什么、做了什么一眼看清",
      "右上角角色卡多一行当前主线，还会标出周边城镇地标和值得跑一趟的物资",
      "直升机盘旋时会报警提醒进屋关门拉帘避险，不再在室外乱走",
    ]);
    expect(view.items).toHaveLength(3);
    expect(view.prev).toEqual({ version: "v0.8.5", summary: "加了五条不受伤的本能，鞋和伤口的真实状态也看得见了" });
    expect(view.startedAt).toBe(1_000);
  });

  test("no technical words anywhere in it: no latin letters beyond the version number and no engine terms", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_CHANGELOG_FILE, "utf8")) as { releases: Array<{ version: string; date: string; items: string[]; summary: string }> };
    expect(raw.releases.length).toBeGreaterThanOrEqual(2);
    for (const release of raw.releases) {
      expect(release.version).toMatch(/^v\d+\.\d+\.\d+$/);
      expect(release.date).toMatch(/^\d{2}\/\d{2}$/);
      for (const line of [...release.items, release.summary]) {
        expect(line).not.toMatch(/[A-Za-z]/);
        expect(line).not.toMatch(/小脑|60\s*Hz|寻路算法|接口|桥|执行器|计划图|L[012]|API|租约/);
      }
    }
  });

  test("a missing or damaged file is no card (never a stopped daemon); a release without lines is skipped", () => {
    expect(loadChangelog(join(RUNTIME_ROOT, "no-such-changelog.json"), 1)).toBeNull();
    expect(parseChangelog("{ nope", 1)).toBeNull();
    expect(parseChangelog(JSON.stringify({ releases: [] }), 1)).toBeNull();
    const skipped = parseChangelog(JSON.stringify({ releases: [{ version: "v9", date: "1/1", items: [] }, { version: "v8.0.0", date: "01/02", items: ["一条", "两条", "三条", "四条"], summary: "回顾" }] }), 5)!;
    expect(skipped).toMatchObject({ version: "v8.0.0", items: ["一条", "两条", "三条"], startedAt: 5 });
    expect(skipped.prev).toBeUndefined();
  });

  test("the broadcast carries it (and null without a file)", async () => {
    const rig = makeRig({ playerOverrides: { multiplayer: false } });
    await rig.engine.tick();
    const input = { status: rig.engine.status(), state: rig.engine.latestState(), policy: rig.policy.get(), feed: [], explored: new ExploredBuildings(null), shift: new ShiftTracker(null).summary() };
    expect(buildBroadcast({ ...input, changelog: view }).changelog).toEqual(view);
    expect(buildBroadcast(input).changelog).toBeNull();
  });
});

describe("overlay: the version card (approved v3)", () => {
  const css = publicFile("overlay.css");
  const html = publicFile("overlay.html");

  test("it sits in the right-bottom stack right above the AI card, in the danmaku card's slot", () => {
    const stack = /<div class="br-stack" id="br-stack">([\s\S]*?)<\/main>/.exec(html)![1]!;
    expect(stack.indexOf('id="dm-card"')).toBeLessThan(stack.indexOf('id="cl-card"'));
    expect(stack.indexOf('id="cl-card"')).toBeLessThan(stack.indexOf('id="panel-ai"'));
    expect(html).toMatch(/<section class="cl-card" id="cl-card"[^>]*hidden>/);
    // the stack's own 1.2rem gap is the 18 px between the cards, whichever of the two is up
    expect(css).toMatch(/\.br-stack\s*{[^}]*gap:\s*1\.2rem/);
  });

  test("the look of v3: 760 px wide, dark plate, thin border, a 20 px bold pair of lines, a 16 px grey recap — no badge, no dot, no divider", () => {
    const card = /\.cl-card\s*{([^}]*)}/.exec(css)![1]!;
    expect(card).toContain("width: 50.6667rem");
    expect(card).toContain("background: rgba(9, 13, 15, 0.88)");
    expect(card).toContain("border: 1px solid rgba(255, 255, 255, 0.18)");
    expect(card).toContain("box-sizing: border-box");
    const item = /\.cl-item\s*{([^}]*)}/.exec(css)![1]!;
    expect(item).toContain("font-size: 1.3333rem");
    expect(1.3333 * 15).toBeCloseTo(20, 0);
    expect(item).toContain("font-weight: 700");
    const prev = /\.cl-prev\s*{([^}]*)}/.exec(css)![1]!;
    expect(prev).toContain("font-size: 1.0667rem");
    expect(1.0667 * 15).toBeCloseTo(16, 0);
    expect(prev).toMatch(/color:\s*#9aa7a1/);
    const head = /\.cl-head\s*{([^}]*)}/.exec(css)![1]!;
    expect(head).toContain("font-size: 1.0667rem");
    for (const rule of ["cl-card", "cl-head", "cl-items", "cl-item", "cl-prev"]) {
      const block = new RegExp(`\\.${rule}\\s*{([^}]*)}`).exec(css)![1]!;
      expect(block).not.toMatch(/border-(top|bottom|left|right)|list-style|border-radius:\s*999px|#3ee09c/);
    }
    expect(css).not.toMatch(/\.cl-[a-z]+::(before|after)/);
    expect(css).not.toMatch(/\.cl-item[^{]*\bli\b/);
  });

  const broadcast = (extra: Record<string, unknown> = {}) =>
    ({ mode: "ai", header: { paused: false, name: "测试", statusLabel: "AI 操作中", gameDay: 3, clock: "09:05", region: "厨房" }, vitals: [], zombie: { brief: "近距无僵尸（安全）", level: "safe" }, goal: { label: "搜刮周边民宅", brief: "周边搜刮", radiusMeters: 60, clearedToday: 0 }, plan: null, action: { label: "空闲", idle: true, steps: [] }, decision: null, evolution: null, cost24h: null, generation: null, danmakuReply: null, changelog: { version: "v0.7.0", date: "12/01", items: ["第一条要点", "第二条要点"], prev: { version: "v0.6.2", summary: "接入直播间实时弹幕回复，换代提速到 1 分钟内" }, startedAt: 1_000_000 }, ...extra }) as never;

  test("the schedule: up for the first 25 s after the daemon started, then 20 s out of every 15 minutes, hidden between", () => {
    const at = 1_000_000;
    expect(overlay.CHANGELOG_FIRST_MS).toBe(25_000);
    expect(overlay.CHANGELOG_EVERY_MS).toBe(15 * 60_000);
    expect(overlay.CHANGELOG_SHOWN_MS).toBe(20_000);
    expect(overlay.changelogScheduled(at, at)).toBe(true);
    expect(overlay.changelogScheduled(at, at + 24_999)).toBe(true);
    expect(overlay.changelogScheduled(at, at + 25_000)).toBe(false);
    expect(overlay.changelogScheduled(at, at + 14 * 60_000)).toBe(false);
    expect(overlay.changelogScheduled(at, at + 15 * 60_000)).toBe(true);
    expect(overlay.changelogScheduled(at, at + 15 * 60_000 + 19_999)).toBe(true);
    expect(overlay.changelogScheduled(at, at + 15 * 60_000 + 20_000)).toBe(false);
    expect(overlay.changelogScheduled(at, at + 30 * 60_000 + 5_000)).toBe(true);
    expect(overlay.changelogScheduled(at, at + 45 * 60_000 + 21_000)).toBe(false);
    expect(overlay.changelogScheduled(undefined, at)).toBe(false);
    expect(overlay.changelogScheduled(at, at - 1)).toBe(false);
  });

  test("it fills with the plain text of v3 and goes away on schedule; a hot restart (a new start time) brings it back", () => {
    const win = new Window();
    win.document.body.innerHTML = bodyOf(html);
    const doc = win.document as unknown as Document;
    const card = doc.getElementById("cl-card")!;
    overlay.renderOverlay(doc, broadcast(), 1_000_000 + 3_000);
    expect(card.hasAttribute("hidden")).toBe(false);
    expect(doc.getElementById("cl-head")!.textContent).toBe("v0.7.0\u300012/01");
    const items = [...doc.querySelectorAll("#cl-items .cl-item")].map((node) => node.textContent);
    expect(items).toEqual(["第一条要点", "第二条要点"]);
    expect(doc.getElementById("cl-prev")!.textContent).toBe("上一版 v0.6.2\u3000接入直播间实时弹幕回复，换代提速到 1 分钟内");
    // plain text only: no badge, no dot, no list marker, no image anywhere in the card
    expect(card.querySelector("img, svg, ul, ol, li, hr, i, em")).toBeNull();
    expect(card.parentElement!.id).toBe("br-stack");
    expect(card.nextElementSibling!.id).toBe("panel-ai");

    overlay.renderOverlay(doc, broadcast(), 1_000_000 + 25_000);
    expect(card.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast(), 1_000_000 + 15 * 60_000 + 1_000);
    expect(card.hasAttribute("hidden")).toBe(false);
    overlay.renderOverlay(doc, broadcast(), 1_000_000 + 15 * 60_000 + 21_000);
    expect(card.hasAttribute("hidden")).toBe(true);
    // a restart of the daemon shows it again at once
    overlay.renderOverlay(doc, broadcast({ changelog: { version: "v0.7.1", date: "12/02", items: ["新要点"], startedAt: 9_000_000 } }), 9_000_000 + 2_000);
    expect(card.hasAttribute("hidden")).toBe(false);
    expect(doc.getElementById("cl-head")!.textContent).toBe("v0.7.1\u300012/02");
    expect(doc.getElementById("cl-prev")!.hasAttribute("hidden")).toBe(true); // no earlier release: no recap line
  });

  test("a danmaku reply has the slot: while it is up the version card steps aside, and it returns when the reply is gone — never both", () => {
    const win = new Window();
    win.document.body.innerHTML = bodyOf(html);
    const doc = win.document as unknown as Document;
    const card = doc.getElementById("cl-card")!;
    const dm = doc.getElementById("dm-card")!;
    const at = 1_000_000 + 3_000;
    const reply = { user: "小明", question: "你怕不怕僵尸", reply: "怕啊 所以先躲着走", at };
    overlay.renderOverlay(doc, broadcast(), at);
    expect(card.hasAttribute("hidden")).toBe(false);
    expect(dm.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast({ danmakuReply: reply }), at + 1_000);
    expect(dm.hasAttribute("hidden")).toBe(false);
    expect(card.hasAttribute("hidden")).toBe(true);
    // the reply is older than 30 s: it is gone, and inside the schedule the card is back (a fresh start time)
    overlay.renderOverlay(doc, broadcast({ danmakuReply: reply, changelog: { ...(broadcast() as unknown as { changelog: object }).changelog, startedAt: at + 25_000 } }), at + 31_000);
    expect(dm.hasAttribute("hidden")).toBe(true);
    expect(card.hasAttribute("hidden")).toBe(false);
    for (const now of [at, at + 1_000, at + 29_999, at + 31_000]) {
      overlay.renderOverlay(doc, broadcast({ danmakuReply: reply }), now);
      expect(!card.hasAttribute("hidden") && !dm.hasAttribute("hidden")).toBe(false);
    }
  });

  test("?preview=1&changelog=1 keeps it up for a screenshot — except under a danmaku reply; standby and a missing changelog hide it", () => {
    const win = new Window();
    win.document.body.innerHTML = bodyOf(html);
    const doc = win.document as unknown as Document;
    const card = doc.getElementById("cl-card")!;
    const late = 1_000_000 + 3 * 60 * 60_000 + 7 * 60_000; // far outside the schedule (seven minutes into a quiet stretch)
    overlay.renderOverlay(doc, broadcast(), late);
    expect(card.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast(), late, { forceChangelog: true });
    expect(card.hasAttribute("hidden")).toBe(false);
    overlay.renderOverlay(doc, broadcast({ danmakuReply: { user: "甲", question: "问", reply: "答", at: late } }), late, { forceChangelog: true });
    expect(card.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast({ mode: "standby" }), late, { forceChangelog: true });
    expect(card.hasAttribute("hidden")).toBe(true);
    overlay.renderOverlay(doc, broadcast({ changelog: null }), 1_000_000 + 1_000, { forceChangelog: true });
    expect(card.hasAttribute("hidden")).toBe(true);
    // markup in a release line is text, never HTML
    overlay.renderOverlay(doc, broadcast({ changelog: { version: "v1", date: "1/1", items: ["<img src=x onerror=alert(1)>要点"], startedAt: late } }), late);
    expect(card.querySelector("img")).toBeNull();
    expect(doc.querySelector("#cl-items .cl-item")!.textContent).toBe("<img src=x onerror=alert(1)>要点");
  });
});
