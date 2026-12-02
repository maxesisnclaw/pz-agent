import { plainWords } from "../src/l2-brain";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertLog } from "../src/alerts";
import { ChatOutbox } from "../src/chat";
import { createGameTools } from "../src/l2-tools";
import { DEFAULT_POLICY, FieldLockedError, PolicyError, PolicyStore, STRATEGY_FIELDS, activeCurfew } from "../src/policy";
import { makeRig } from "./harness";

const fixedClock = (iso: string) => () => new Date(iso);

describe("shared strategy blackboard: defaults", () => {
  test("focus, radius, curfew, TV schedule and the glass rule start the way the brief asks", () => {
    expect(DEFAULT_POLICY.focus).toBe("scavenge");
    expect(DEFAULT_POLICY.scavengeRadius).toBe(260);
    expect(DEFAULT_POLICY.wishlist).toEqual([]);
    expect(DEFAULT_POLICY.curfew).toEqual({ enabled: true, startHour: 20, endHour: 6 });
    expect(DEFAULT_POLICY.tvSchedule.enabled).toBe(true);
    expect(DEFAULT_POLICY.tvSchedule.untilDay).toBe(9);
    expect(DEFAULT_POLICY.noSmashGlass).toBe(true);
    // curfew and the glass rule are locked out of the box, everything else is open to the assistant
    expect(DEFAULT_POLICY.locks).toEqual({ focus: false, scavengeRadius: false, wishlist: false, curfew: true, tvSchedule: false, noSmashGlass: true });
    expect(Object.keys(DEFAULT_POLICY.changeMeta).sort()).toEqual([...STRATEGY_FIELDS].sort());
    for (const meta of Object.values(DEFAULT_POLICY.changeMeta)) expect(meta).toMatchObject({ updatedBy: "user", reason: null });
  });

  test("curfew can be switched off independently of its hours, and a disabled curfew never fires", () => {
    const store = new PolicyStore(null);
    expect(activeCurfew(store.get(), 22)).toMatchObject({ startHour: 20, endHour: 6 });
    store.update({ curfew: { enabled: false } }, "control");
    expect(store.get().curfew).toEqual({ enabled: false, startHour: 20, endHour: 6 });
    expect(activeCurfew(store.get(), 22)).toBeNull();
  });
});

describe("assistant edits: reason, author stamp and locks", () => {
  test("an unlocked item changes at once and records who, when and why", () => {
    const store = new PolicyStore(null, fixedClock("2026-11-28T09:19:00.000Z"));
    const seen: string[] = [];
    store.onChange((change) => seen.push(`${change.source}/${change.by}:${change.changedKeys.join(",")}`));
    const change = store.updateStrategy({ scavengeRadius: 40 }, "南侧僵尸增多");
    expect(store.get().scavengeRadius).toBe(40);
    expect(change.by).toBe("assistant");
    expect(store.get().changeMeta.scavengeRadius).toEqual({ updatedBy: "assistant", updatedAt: "2026-11-28T09:19:00.000Z", reason: "南侧僵尸增多", verb: "收窄" });
    // untouched items keep their stamp; the stamp itself is bookkeeping, not a change of its own
    expect(store.get().changeMeta.focus.updatedBy).toBe("user");
    expect(seen).toEqual(["l2/assistant:scavengeRadius"]);
  });

  test("a locked item is refused as a whole with field_locked and nothing changes", () => {
    const store = new PolicyStore(null);
    const before = JSON.stringify(store.get());
    expect(() => store.updateStrategy({ curfew: { enabled: false, startHour: 20, endHour: 6 } }, "不想宵禁了")).toThrow(FieldLockedError);
    // one locked field poisons the whole call: the unlocked one is not applied either
    try {
      store.updateStrategy({ focus: "rest", noSmashGlass: false }, "x");
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(FieldLockedError);
      expect((error as FieldLockedError).fields).toEqual(["noSmashGlass"]);
    }
    expect(JSON.stringify(store.get())).toBe(before);
  });

  test("setting a locked item to the value it already has is not an edit and goes through", () => {
    const store = new PolicyStore(null);
    expect(() => store.updateStrategy({ noSmashGlass: true }, "确认一下")).not.toThrow();
  });

  test("the assistant may only touch strategy items, never the safehouse, storage map or safety rules", () => {
    const store = new PolicyStore(null);
    expect(() => store.update({ minZombieClearance: 1 }, "l2")).toThrow(PolicyError);
    expect(() => store.update({ locks: { curfew: false } }, "l2")).toThrow(PolicyError);
    expect(() => store.update({ hardSafety: { banMicrowave: false } }, "l2")).toThrow(PolicyError);
    expect(store.get().minZombieClearance).toBe(DEFAULT_POLICY.minZombieClearance);
    expect(store.get().locks.curfew).toBe(true);
  });

  test("the owner edits any item, locked or not; the edit takes the reason line away", () => {
    const store = new PolicyStore(null, fixedClock("2026-11-28T10:00:00.000Z"));
    store.updateStrategy({ scavengeRadius: 40 }, "南侧僵尸增多");
    store.update({ scavengeRadius: 60, noSmashGlass: false }, "control");
    expect(store.get().scavengeRadius).toBe(60);
    expect(store.get().noSmashGlass).toBe(false);
    expect(store.get().changeMeta.scavengeRadius).toMatchObject({ updatedBy: "user", reason: null, verb: null, updatedAt: "2026-11-28T10:00:00.000Z" });
    expect(store.get().changeMeta.noSmashGlass.updatedBy).toBe("user");
  });

  test("locking and unlocking is the owner's switch and takes effect on the very next assistant edit", () => {
    const store = new PolicyStore(null);
    store.setLocks({ focus: true });
    expect(store.get().locks.focus).toBe(true);
    expect(() => store.updateStrategy({ focus: "rest" }, "累了")).toThrow(FieldLockedError);
    store.setLocks({ focus: false, curfew: false });
    store.updateStrategy({ focus: "rest" }, "累了");
    expect(store.get().focus).toBe("rest");
    expect(store.get().changeMeta.focus.verb).toBe("把重心改成在家休息");
    expect(() => store.setLocks({ nonsense: true } as never)).toThrow(PolicyError);
    expect(() => store.setLocks({ focus: "yes" } as never)).toThrow(PolicyError);
  });

  test("wishlist entries carry their author: assistant adds are marked, owner adds are not", () => {
    const store = new PolicyStore(null);
    store.update({ wishlist: [{ id: "bandage", match: "Bandage", maxCount: 4, mode: "auto_grab" }] }, "control");
    store.updateStrategy({ wishlist: [...store.get().wishlist, { id: "gas", match: "PetrolCan", maxCount: 1, mode: "ask_l2", addedBy: "assistant" }] }, "车快没油了");
    expect(store.get().wishlist.map((entry) => [entry.id, entry.addedBy])).toEqual([["bandage", "user"], ["gas", "assistant"]]);
    expect(store.get().changeMeta.wishlist.verb).toBe("添加心愿");
  });

  test("locks, meta and a legacy policy file survive a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-strategy-"));
    try {
      const file = join(dir, "policy.json");
      const store = new PolicyStore(file, fixedClock("2026-11-28T11:00:00.000Z"));
      store.setLocks({ tvSchedule: true });
      store.updateStrategy({ focus: "organize" }, "先整理再说");
      const reloaded = new PolicyStore(file);
      expect(reloaded.get().locks.tvSchedule).toBe(true);
      expect(reloaded.get().changeMeta.focus).toMatchObject({ updatedBy: "assistant", reason: "先整理再说" });
      // a pre-M2.5 file with a curfew array and a wishlist without authors still loads
      const legacy = JSON.parse(readFileSync(file, "utf8"));
      legacy.curfew = [{ startHour: 21, endHour: 5, action: "shelter" }];
      legacy.wishlist = [{ id: "x", match: "x", maxCount: 1, mode: "auto_grab" }];
      delete legacy.locks;
      delete legacy.changeMeta;
      delete legacy.focus;
      writeFileSync(file, JSON.stringify(legacy), "utf8");
      const migrated = new PolicyStore(file);
      expect(migrated.get().curfew).toEqual({ enabled: true, startHour: 21, endHour: 5 });
      expect(migrated.get().wishlist[0]!.addedBy).toBe("user");
      expect(migrated.get().locks.curfew).toBe(true);
      expect(migrated.get().focus).toBe("scavenge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function toolRig() {
  const rig = makeRig();
  const alerts = new AlertLog();
  const outbox = new ChatOutbox(rig.bridge, () => rig.engine.actionBlock(), { typing: { baseMs: 1, perCharMs: 1, jitterMs: 0, maxMs: 10 } });
  const tools = createGameTools({ engine: rig.engine, bridge: rig.bridge, policy: rig.policy, outbox, alerts, viewSeq: () => 0 });
  const run = async (name: string, params: Record<string, unknown> = {}) => {
    if (!rig.engine.isOnline) await rig.engine.tick();
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute("call-1", params as never, undefined, undefined, undefined as never);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { ...rig, run, alerts };
}

describe("L2 tool update_strategy", () => {
  test("narrows the radius with a reason; the owner's feed gets a line and the item shows the reason", async () => {
    const { run, policy, engine } = toolRig();
    const reply = await run("update_strategy", { scavengeRadius: 20, reason: "南侧僵尸增多，先收窄" });
    expect(reply).toMatchObject({ ok: true, applied: ["scavengeRadius"] });
    expect(policy.get().scavengeRadius).toBe(20);
    expect(policy.get().changeMeta.scavengeRadius).toMatchObject({ updatedBy: "assistant", reason: "南侧僵尸增多，先收窄", verb: "收窄" });
    expect(engine.feed.recent().at(-1)).toMatchObject({ kind: "assistant", text: "调整了策略：南侧僵尸增多，先收窄" });
  });

  test("a reason that slips in a code name reaches the owner and the stream in plain Chinese", async () => {
    const { run, policy, engine } = toolRig();
    const reply = await run("update_strategy", { focus: "rest", reason: "天快黑了，focus 改成 rest，不再 scavenge" });
    expect(reply).toMatchObject({ ok: true });
    expect(policy.get().changeMeta.focus.reason).toBe("天快黑了，重心改成在家休息，不再搜刮");
    expect(engine.feed.recent().at(-1)!.text).toBe("调整了策略：天快黑了，重心改成在家休息，不再搜刮");
    expect(engine.feed.recent().at(-1)!.text).not.toMatch(/\b(rest|scavenge|organize)\b/);
  });

  test("a locked item answers field_locked and the policy is untouched", async () => {
    const { run, policy } = toolRig();
    const before = JSON.stringify(policy.get());
    const reply = await run("update_strategy", { curfew: { enabled: false }, reason: "不想宵禁" });
    expect(reply).toMatchObject({ ok: false, error: "field_locked", fields: ["curfew"] });
    expect(JSON.stringify(policy.get())).toBe(before);
    const glass = await run("update_strategy", { noSmashGlass: false, reason: "想砸窗" });
    expect(glass).toMatchObject({ ok: false, error: "field_locked" });
  });

  test("an item the owner unlocked can then be changed; relocking blocks the next try", async () => {
    const { run, policy } = toolRig();
    policy.setLocks({ curfew: false });
    expect(await run("update_strategy", { curfew: { startHour: 21, endHour: 5 }, reason: "天黑得晚" })).toMatchObject({ ok: true });
    expect(policy.get().curfew).toEqual({ enabled: true, startHour: 21, endHour: 5 });
    policy.setLocks({ curfew: true });
    expect(await run("update_strategy", { curfew: { endHour: 7 }, reason: "再晚一点" })).toMatchObject({ ok: false, error: "field_locked" });
  });

  test("focus, TV switch and wishlist edits work; the reason is mandatory; bad values are reported", async () => {
    const { run, policy } = toolRig();
    expect(await run("update_strategy", { focus: "rest", reason: "受伤了先养着" })).toMatchObject({ ok: true });
    expect(policy.get().focus).toBe("rest");
    policy.update({ tvSchedule: { enabled: true } }, "control"); // the rig starts with the TV schedule off
    expect(await run("update_strategy", { tvEnabled: false, reason: "第9天已过" })).toMatchObject({ ok: true });
    expect(policy.get().tvSchedule.enabled).toBe(false);
    expect(policy.get().changeMeta.tvSchedule.verb).toBe("关掉看电视");
    await run("update_strategy", { wishlistAdd: [{ id: "bandage", match: "Bandage", maxCount: 4, mode: "auto_grab" }], reason: "绷带不够" });
    expect(policy.get().wishlist[0]).toMatchObject({ id: "bandage", addedBy: "assistant" });
    await run("update_strategy", { wishlistRemoveIds: ["bandage"], reason: "已经够了" });
    expect(policy.get().wishlist).toEqual([]);
    expect(await run("update_strategy", { focus: "rest", reason: "  " })).toMatchObject({ ok: false, error: "reason_required" });
    expect(await run("update_strategy", { reason: "什么都不改" })).toMatchObject({ ok: false, error: "nothing_to_change" });
    expect(await run("update_strategy", { scavengeRadius: -3, reason: "手滑" })).toMatchObject({ ok: false, error: "invalid" });
  });

  test("update_wishlist is the same locked item: refused while locked, entries marked as assistant's when allowed", async () => {
    const { run, policy } = toolRig();
    policy.setLocks({ wishlist: true });
    expect(await run("update_wishlist", { add: [{ id: "g", match: "Gas", maxCount: 1, mode: "ask_l2" }] })).toMatchObject({ ok: false, error: "field_locked" });
    policy.setLocks({ wishlist: false });
    expect(await run("update_wishlist", { add: [{ id: "g", match: "Gas", maxCount: 1, mode: "ask_l2" }], reason: "遇到就告诉我" })).toMatchObject({ ok: true });
    expect(policy.get().wishlist[0]).toMatchObject({ id: "g", addedBy: "assistant" });
  });
});

test("engine layer names in the model's closing remark never reach the feed or the stream", () => {
  expect(plainWords("出门搜刮被 L1 挡了回来，还在被 L0 的回家任务占着，L2 稍后再试")).toBe("出门搜刮被自动流程挡了回来，还在被自动反射的回家任务占着，助手稍后再试");
});
