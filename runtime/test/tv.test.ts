import { describe, expect, test } from "bun:test";
import type { TvEntry } from "../src/bridge-types";
import { DEFAULT_POLICY, PolicyStore } from "../src/policy";
import { currentTvSlot, pickTv, TV_SLOTS, tvDue } from "../src/skills/tv";
import { HOME } from "./fake-bridge";
import { makeRig, until } from "./harness";

const tvSet = (extra: Partial<TvEntry> = {}): TvEntry => ({
  objectKey: "tv:102,100,0:3",
  name: "Television",
  x: HOME.x + 2,
  y: HOME.y,
  z: 0,
  distance: 0,
  on: false,
  powered: true,
  volume: 0.5,
  frequency: 200,
  channelName: "Triple-N",
  channels: [
    { frequency: 200, name: "Triple-N" },
    { frequency: 201, name: "WBLN News" },
    { frequency: 203, name: "Life and Living TV" },
  ],
  ...extra,
});

const state = (timeOfDay: number, gameDay?: number) => ({ timeOfDay, gameDay, daysSurvived: 0 });

describe("first-days TV schedule (pure)", () => {
  test("three slots around 06:00, 12:00 and 18:00 (05:50-06:35, 11:50-12:35, 17:50-18:35)", () => {
    expect(TV_SLOTS.map((slot) => [slot.start.toFixed(3), slot.end.toFixed(3)])).toEqual([["5.833", "6.583"], ["11.833", "12.583"], ["17.833", "18.583"]]);
    expect(currentTvSlot(5.8)).toBeUndefined();
    expect(currentTvSlot(5.84)?.index).toBe(0);
    expect(currentTvSlot(12.2)?.index).toBe(1);
    expect(currentTvSlot(18.58)?.index).toBe(2);
    expect(currentTvSlot(18.6)).toBeUndefined();
    expect(currentTvSlot(0)).toBeUndefined();
  });

  test("due only while the schedule is on, in game days 1-9, inside a slot with time left", () => {
    const policy = new PolicyStore(null).get();
    expect(DEFAULT_POLICY.tvSchedule.enabled).toBe(true);
    expect(tvDue(policy, state(12, 1))).toMatchObject({ day: 1, key: "tv:1:1" });
    expect(tvDue(policy, state(6.0, 9))).toMatchObject({ day: 9, key: "tv:9:0" });
    expect(tvDue(policy, state(12, 10))).toBeNull(); // after day 9
    expect(tvDue(policy, state(9, 3))).toBeNull(); // between slots
    expect(tvDue(policy, state(12.5, 3))).toBeNull(); // not worth starting with 5 minutes left
    const off = new PolicyStore(null);
    off.update({ tvSchedule: { enabled: false } }, "control");
    expect(tvDue(off.get(), state(12, 1))).toBeNull();
    // older bridges only know daysSurvived: day = daysSurvived + 1
    expect(tvDue(policy, { timeOfDay: 12, daysSurvived: 8 })?.day).toBe(9);
    expect(tvDue(policy, { timeOfDay: 12, daysSurvived: 9 })).toBeNull();
  });

  test("only a TV inside the safehouse counts, nearest first", () => {
    const home = { ...HOME, radius: 6 };
    const picked = pickTv([tvSet({ objectKey: "far", x: HOME.x + 40, distance: 40 }), tvSet({ objectKey: "b", distance: 4 }), tvSet({ objectKey: "a", distance: 2 }), tvSet({ objectKey: "upstairs", z: 1, distance: 1 })], home);
    expect(picked?.objectKey).toBe("a");
    expect(pickTv([tvSet({ x: HOME.x + 40, distance: 40 })], home)).toBeUndefined();
  });
});

describe("watch_tv through the engine", () => {
  test("at a slot the character tunes the set to Life and Living at low volume, stays until the slot ends, then switches it off", async () => {
    const rig = makeRig({ tv: true });
    rig.bridge.tvList = [tvSet()];
    rig.bridge.player.gameDay = 3;
    rig.bridge.setHour(12);
    await rig.engine.tick();
    await until(() => rig.bridge.tvList[0]!.on && rig.bridge.tvList[0]!.frequency === 203, 3_000, "TV tuned");
    expect(rig.bridge.tvList[0]).toMatchObject({ on: true, frequency: 203, channelName: "Life and Living TV", volume: 0.15 });
    expect(rig.engine.status().task).toMatchObject({ kind: "watch_tv", origin: "l0" });
    rig.bridge.setHour(12.6); // slot over
    await until(() => rig.engine.status().task === null, 4_000, "viewing to end");
    expect(rig.bridge.tvList[0]!.on).toBe(false);
    const calls = rig.bridge.called("tv").map((call) => call.args as { objectKey?: string; power?: boolean; channel?: string; volume?: number });
    expect(calls[0]).toMatchObject({ power: true, channel: "Life and Living", volume: 0.15 });
    expect(calls.at(-1)).toEqual({ objectKey: "tv:102,100,0:3", power: false });
    // one viewing per slot: the next tick does not start another
    await rig.engine.tick();
    expect(rig.engine.status().task).toBeNull();
    const feed = rig.engine.feed.recent().filter((entry) => entry.kind === "assistant").map((entry) => entry.text);
    expect(feed).toContain("自动：看电视《生活与居住》");
    expect(feed).toContain("看电视《生活与居住》完成");
  });

  test("from outside the safehouse the character walks home first", async () => {
    const rig = makeRig({ tv: true });
    rig.bridge.tvList = [tvSet()];
    rig.bridge.player.gameDay = 2;
    rig.bridge.moveTo(HOME.x + 30, HOME.y);
    rig.bridge.setHour(12);
    await rig.engine.tick();
    await until(() => rig.bridge.tvList[0]!.on, 3_000, "TV on");
    expect(rig.bridge.player.x).toBe(HOME.x);
    rig.bridge.setHour(12.6);
    await until(() => rig.engine.status().task === null, 4_000, "viewing to end");
  });

  test("it preempts an L2 errand (higher priority) but never an escape: a zombie in the warning distance keeps the TV off", async () => {
    const calm = makeRig({ tv: true });
    calm.bridge.tvList = [tvSet()];
    calm.bridge.player.gameDay = 4;
    await calm.engine.tick();
    await calm.engine.startTask("scavenge_nearby", async (ctx) => {
      await ctx.clock.sleep(5_000, ctx.signal);
      return { status: "done", summary: "x" };
    }, { origin: "l2" });
    await calm.engine.tick();
    await until(() => calm.engine.status().task?.kind === "watch_tv", 3_000, "TV to preempt the errand");
    calm.bridge.setHour(12.6);
    await until(() => calm.engine.status().task === null, 4_000, "viewing to end");

    const hunted = makeRig({ tv: true });
    hunted.bridge.tvList = [tvSet()];
    hunted.bridge.player.gameDay = 4;
    hunted.bridge.setZombies([{ distance: 3 }]);
    await hunted.engine.tick();
    expect(hunted.bridge.called("tv")).toHaveLength(0);
    expect(hunted.engine.status().task?.kind).not.toBe("watch_tv");
  });

  test("after day 9, with the schedule off, or without a TV in the safehouse nothing happens (and a missing TV is not retried all slot long)", async () => {
    const late = makeRig({ tv: true });
    late.bridge.tvList = [tvSet()];
    late.bridge.player.gameDay = 10;
    await late.engine.tick();
    expect(late.engine.status().task).toBeNull();
    expect(late.bridge.called("tv")).toHaveLength(0);

    const off = makeRig({ tv: false });
    off.bridge.tvList = [tvSet()];
    off.bridge.player.gameDay = 2;
    await off.engine.tick();
    expect(off.engine.status().task).toBeNull();

    const none = makeRig({ tv: true });
    none.bridge.player.gameDay = 2;
    await none.engine.tick();
    await until(() => none.engine.status().recentTasks.length === 1, 3_000, "failed viewing");
    expect(none.engine.status().recentTasks[0]).toMatchObject({ kind: "watch_tv", status: "failed" });
    for (let i = 0; i < 3; i++) await none.engine.tick();
    expect(none.engine.status().recentTasks).toHaveLength(1);
    expect(none.engine.feed.recent().at(-1)!.text).toBe("看电视《生活与居住》没做成：安全屋里没有电视");
  });

  test("a set without electricity is reported, not forced", async () => {
    const rig = makeRig({ tv: true });
    rig.bridge.tvList = [tvSet({ powered: false })];
    rig.bridge.player.gameDay = 2;
    await rig.engine.tick();
    await until(() => rig.engine.status().recentTasks.length === 1, 3_000, "failed viewing");
    expect(rig.engine.status().recentTasks[0]).toMatchObject({ status: "failed" });
    expect(rig.bridge.called("tv")).toHaveLength(0);
    expect(rig.engine.feed.recent().at(-1)!.text).toContain("电视没有电");
  });
});
