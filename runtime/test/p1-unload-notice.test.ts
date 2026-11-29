import { describe, expect, test } from "bun:test";
import { planUnload, unloadToBase } from "../src/skills/unload";
import type { Policy } from "../src/policy";
import { container, HOME, item } from "./fake-bridge";
import { makeRig, until } from "./harness";

/**
 * P1-4: a class of goods the base has no box for is said out loud — 「家里还没有书架，13 本书暂放进兜底收纳箱」 —
 * instead of disappearing silently into the catch-all box.
 */

const book = (id: number) => item(id, "Book", "Book", "Literature", 0.8, { book: { pages: 220 } });
/** Bandages are kept on the character (carryKeepPatterns), so the medical class needs something else to be carried home. */
const antibiotics = (id: number) => item(id, "Antibiotics", "Antibiotics", "FirstAid", 0.1, { medical: { canBandage: false } });

describe("planUnload: what the base is missing", () => {
  test("books with no bookcase in the base are reported as a missing class, with their count", () => {
    const rig = makeRig();
    const policy: Policy = rig.policy.get();
    const boxes = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 40)];
    const plan = planUnload([book(1), book(2), book(3)], boxes, { policy, sourceKey: "inventory" });
    expect(plan.missing).toEqual([{ itemClass: "book", count: 3 }]);
    expect(plan.moves.every((move) => move.route === "fallback")).toBe(true);
  });

  test("a class that has its own box in reach is not reported", () => {
    const rig = makeRig();
    const policy: Policy = rig.policy.get();
    const boxes = [container("obj:bookcase", "bookshelf", HOME.x + 1, HOME.y, 40), container("obj:crate", "crate", HOME.x + 2, HOME.y, 40)];
    const plan = planUnload([book(4)], boxes, { policy, sourceKey: "inventory" });
    expect(plan.missing).toEqual([]);
    expect(plan.moves[0]).toMatchObject({ route: "books", destination: { containerKey: "obj:bookcase" } });
  });
});

describe("unload_to_base tells the owner in the action feed", () => {
  test("thirteen books with no bookcase land in the catch-all box and the feed says so", async () => {
    const rig = makeRig();
    rig.bridge.player.maxWeight = 40;
    rig.bridge.inventoryItems = [...Array.from({ length: 13 }, (_, index) => book(100 + index)), antibiotics(200)];
    rig.bridge.containerList = [container("obj:crate", "crate", HOME.x + 1, HOME.y, 60)];

    await rig.engine.tick();
    const started = await rig.engine.startTask("unload_to_base", (ctx) => unloadToBase(ctx), { origin: "control" });
    expect(started.started).toBe(true);
    await until(() => rig.engine.status().task === null, 20_000, "unload_to_base");

    const task = rig.engine.status().recentTasks[0]!;
    expect(task.status).toBe("done");
    const lines = rig.engine.feed
      .recent()
      .filter((entry) => entry.kind === "assistant")
      .map((entry) => entry.text);
    expect(lines).toContain("家里还没有书架，13 本书暂放进兜底收纳箱");
    expect(lines).toContain("家里还没有药箱，1 件医疗暂放进兜底收纳箱");
    // the books really are in the catch-all box
    expect(rig.bridge.find("obj:crate")!.items.filter((entry) => entry.name === "Book")).toHaveLength(13);
  });
});
