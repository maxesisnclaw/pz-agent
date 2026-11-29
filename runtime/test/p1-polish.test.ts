import { describe, expect, test } from "bun:test";
import * as live from "../public/live.js";
import { plainWords } from "../src/plain";

/** P1: the three small polish items — a readable shift duration, no stray space after a code name, newest feed line. */

describe("how long the shift lasted", () => {
  test("minutes under an hour, whole hours above it, rounded to the minute and without a trailing 0 分", () => {
    expect(live.formatDuration(0)).toBe("不足 1 分钟");
    expect(live.formatDuration(30_000)).toBe("不足 1 分钟");
    expect(live.formatDuration(25 * 60_000)).toBe("25 分钟");
    expect(live.formatDuration(59 * 60_000 + 20_000)).toBe("59 分钟");
    expect(live.formatDuration(59 * 60_000 + 40_000)).toBe("1 小时"); // rounds up instead of reading "59 分钟"
    expect(live.formatDuration(60 * 60_000)).toBe("1 小时"); // no "1 小时 0 分"
    expect(live.formatDuration((2 * 60 + 15) * 60_000)).toBe("2 小时 15 分");
    expect(live.formatDuration(2 * 60 * 60_000)).toBe("2 小时");
  });
});

describe("plain words", () => {
  test("the space a replaced code name left inside Chinese text is closed up", () => {
    expect(plainWords("改成 scavenge")).toBe("改成搜刮");
    expect(plainWords("先 shelter_and_lock 再 unload_to_base")).toBe("先回屋锁门再整理入库");
    // a space between Chinese and Latin is real text and stays
    expect(plainWords("打开 fridge 看看")).toBe("打开 fridge 看看");
  });
});
