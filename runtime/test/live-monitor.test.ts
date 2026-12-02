import { describe, expect, test } from "bun:test";
import type { PlayerState, ZombieSighting } from "../src/bridge-types";
import { edges, emptySnapshot, LiveMonitor, LOW_ENDURANCE, PAIR_RADIUS, SIGHT_RADIUS, snapshotOf, TOUCH_RADIUS, type LiveSnapshot } from "../src/live-monitor";
import { FakeBridge } from "./fake-bridge";

/** A snapshot with only the given parts filled in. */
const snap = (parts: { pair?: number[]; touch?: number[]; chasing?: number[]; seen?: number[]; bleeding?: string[]; low?: boolean; heli?: boolean } = {}): LiveSnapshot => ({
  pairIds: new Set(parts.pair ?? []),
  touchIds: new Set(parts.touch ?? []),
  chasingIds: new Set(parts.chasing ?? []),
  seenIds: new Set(parts.seen ?? []),
  bleedingParts: new Set(parts.bleeding ?? []),
  lowEndurance: parts.low ?? false,
  helicopterActive: parts.heli ?? false,
});

describe("edges: only what is new since the baseline", () => {
  test("nothing changed is no event, whatever the picture holds", () => {
    const busy = snap({ pair: [1, 2], touch: [1], chasing: [1, 2], seen: [1, 2, 3], bleeding: ["Neck"], low: true });
    expect(edges(busy, busy)).toEqual([]);
    expect(edges(emptySnapshot(), emptySnapshot())).toEqual([]);
  });

  describe("zombie_2plus", () => {
    test("fewer than two before, two now", () => {
      expect(edges(snap({ pair: [1] }), snap({ pair: [1, 2] }))).toEqual(["zombie_2plus"]);
      expect(edges(snap(), snap({ pair: [1, 2] }))).toEqual(["zombie_2plus"]);
    });
    test("a third that steps in, or a new one replacing an old one, fires again; the same two do not", () => {
      expect(edges(snap({ pair: [1, 2] }), snap({ pair: [1, 2, 3] }))).toEqual(["zombie_2plus"]);
      expect(edges(snap({ pair: [1, 2] }), snap({ pair: [1, 3] }))).toEqual(["zombie_2plus"]);
      expect(edges(snap({ pair: [1, 2] }), snap({ pair: [2, 1] }))).toEqual([]);
    });
    test("one of two leaving is no edge; the pair re-forming is", () => {
      expect(edges(snap({ pair: [1, 2] }), snap({ pair: [1] }))).toEqual([]);
      expect(edges(snap({ pair: [1] }), snap({ pair: [1, 2] }))).toEqual(["zombie_2plus"]);
    });
  });

  describe("zombie_1", () => {
    test("exactly one on the character, and it is a new one", () => {
      expect(edges(snap(), snap({ touch: [4] }))).toEqual(["zombie_1"]);
      expect(edges(snap({ touch: [4] }), snap({ touch: [4] }))).toEqual([]);
    });
    test("two touching is the crowd's business, not zombie_1; one of two leaving is not new", () => {
      expect(edges(snap(), snap({ touch: [4, 5] }))).toEqual([]);
      expect(edges(snap({ touch: [4, 5] }), snap({ touch: [5] }))).toEqual([]);
    });
    test("it steps out of reach and back in: news again", () => {
      expect(edges(snap({ touch: [4] }), snap())).toEqual([]);
      expect(edges(snap(), snap({ touch: [4] }))).toEqual(["zombie_1"]);
    });
  });

  describe("bleeding", () => {
    test("a part that was not bleeding is news; the ones already bleeding are not", () => {
      expect(edges(snap({ bleeding: ["Neck"] }), snap({ bleeding: ["Neck"] }))).toEqual([]);
      expect(edges(snap({ bleeding: ["Neck"] }), snap({ bleeding: ["Neck", "Head"] }))).toEqual(["bleeding"]);
      expect(edges(snap(), snap({ bleeding: ["Hand_L"] }))).toEqual(["bleeding"]);
    });
    test("a wound that was dressed and opens again is news; one that heals is not", () => {
      expect(edges(snap({ bleeding: ["Neck"] }), snap())).toEqual([]);
      expect(edges(snap(), snap({ bleeding: ["Neck"] }))).toEqual(["bleeding"]);
    });
  });

  describe("spotted / zombie_unaware", () => {
    test("a new zombie after the character is spotted; the ones already chasing are not", () => {
      expect(edges(snap({ chasing: [1], seen: [1] }), snap({ chasing: [1], seen: [1] }))).toEqual([]);
      expect(edges(snap({ chasing: [1], seen: [1] }), snap({ chasing: [1, 2], seen: [1, 2] }))).toEqual(["spotted"]);
      expect(edges(snap({ seen: [1] }), snap({ chasing: [1], seen: [1] }))).toEqual(["spotted"]);
    });
    test("a new zombie in view while nobody chases is unaware; while one chases it is not", () => {
      expect(edges(snap(), snap({ seen: [7] }))).toEqual(["zombie_unaware"]);
      expect(edges(snap({ seen: [7] }), snap({ seen: [7] }))).toEqual([]);
      expect(edges(snap({ chasing: [1], seen: [1] }), snap({ chasing: [1], seen: [1, 8] }))).toEqual([]);
    });
    test("everything gone and coming back is news again", () => {
      expect(edges(snap({ chasing: [1], seen: [1] }), snap())).toEqual([]);
      expect(edges(snap(), snap({ chasing: [1], seen: [1] }))).toEqual(["spotted"]);
    });
  });

  describe("low_endurance", () => {
    test("only the fall below the threshold, not the staying there", () => {
      expect(edges(snap({ low: false }), snap({ low: true }))).toEqual(["low_endurance"]);
      expect(edges(snap({ low: true }), snap({ low: true }))).toEqual([]);
      expect(edges(snap({ low: true }), snap({ low: false }))).toEqual([]);
    });
    test("rested and tired again is a new edge", () => {
      const monitor = new LiveMonitor();
      monitor.rebase(snap({ low: false }));
      expect(monitor.step(snap({ low: true }))).toEqual(["low_endurance"]);
      expect(monitor.step(snap({ low: true }))).toEqual([]);
      expect(monitor.step(snap({ low: false }))).toEqual([]);
      expect(monitor.step(snap({ low: true }))).toEqual(["low_endurance"]);
    });
  });

  test("several at once come out most urgent first", () => {
    expect(edges(snap(), snap({ pair: [1, 2], touch: [1], chasing: [1, 2], seen: [1, 2], bleeding: ["Neck"], low: true }))).toEqual(["zombie_2plus", "zombie_1", "bleeding", "spotted", "low_endurance"]);
  });
});

describe("LiveMonitor: baseline, rebase, step", () => {
  test("without a baseline the first look is only the baseline", () => {
    const monitor = new LiveMonitor();
    expect(monitor.step(snap({ touch: [1], chasing: [1], seen: [1], bleeding: ["Neck"], low: true }))).toEqual([]);
    expect(monitor.step(snap({ touch: [1], chasing: [1], seen: [1], bleeding: ["Neck"], low: true }))).toEqual([]);
  });

  test("a rebase makes everything standing old news and only what comes after fires; a repeated look fires nothing", () => {
    const monitor = new LiveMonitor();
    monitor.rebase(snap({ chasing: [1], seen: [1], bleeding: ["Neck"], low: true }));
    expect(monitor.step(snap({ chasing: [1], seen: [1], bleeding: ["Neck"], low: true }))).toEqual([]);
    const news = snap({ chasing: [1, 2], seen: [1, 2], bleeding: ["Neck", "Head"], low: true });
    expect(monitor.step(news)).toEqual(["bleeding", "spotted"]);
    expect(monitor.step(news)).toEqual([]); // reported once: the baseline moved on, no ten-millisecond self-cut loop
  });

  test("rebase() without a picture takes the next look as the baseline", () => {
    const monitor = new LiveMonitor();
    monitor.step(snap());
    monitor.rebase();
    expect(monitor.step(snap({ touch: [1], chasing: [1], seen: [1] }))).toEqual([]);
    expect(monitor.step(snap({ touch: [1], chasing: [1, 2], seen: [1, 2] }))).toEqual(["spotted"]);
  });

  test("a rebase in the middle forgets the old baseline: the same thing that was news before is now known", () => {
    const monitor = new LiveMonitor();
    monitor.rebase(snap());
    expect(monitor.step(snap({ touch: [1] }))).toEqual(["zombie_1"]);
    monitor.rebase(snap({ touch: [1] }));
    expect(monitor.step(snap({ touch: [1] }))).toEqual([]);
  });

  test("everything cleared, then back: fires again (clear and reappear)", () => {
    const monitor = new LiveMonitor();
    const crowded = snap({ pair: [1, 2], touch: [1], chasing: [1, 2], seen: [1, 2], bleeding: ["Neck"], low: true });
    monitor.rebase(crowded);
    expect(monitor.step(emptySnapshot())).toEqual([]);
    expect(monitor.step(crowded)).toEqual(["zombie_2plus", "zombie_1", "bleeding", "spotted", "low_endurance"]);
  });
});

describe("snapshotOf: the picture of one instant", () => {
  const base = (): PlayerState => structuredClone(new FakeBridge({ multiplayer: false }).player);
  const zombie = (id: number | undefined, distance: number, extra: Partial<ZombieSighting> = {}): ZombieSighting => ({ ...(id === undefined ? {} : { id }), distance, x: 0, y: 0, floor: 0, targetsPlayer: false, meleeReachable: true, ...extra });

  test("radii: touch, pair and sight are what the plan's branches mean", () => {
    const state = { ...base(), nearestZombies: [zombie(1, TOUCH_RADIUS - 0.1, { targetsPlayer: true }), zombie(2, PAIR_RADIUS - 0.1), zombie(3, SIGHT_RADIUS - 0.1), zombie(4, SIGHT_RADIUS + 1, { targetsPlayer: true })] };
    const picture = snapshotOf(state);
    expect([...picture.touchIds]).toEqual([1]);
    expect([...picture.pairIds].sort()).toEqual([1, 2]);
    expect([...picture.seenIds].sort()).toEqual([1, 2, 3]);
    expect([...picture.chasingIds]).toEqual([1]);
  });

  test("a zombie on the ground is not part of the crowd; one the swing cannot reach is neither touching nor pairing", () => {
    const picture = snapshotOf({ ...base(), nearestZombies: [zombie(1, 1, { knockedDown: true }), zombie(2, 1.5, { meleeReachable: false }), zombie(3, 3)] });
    expect([...picture.pairIds]).toEqual([3]);
    expect([...picture.touchIds]).toEqual([1]);
    expect([...picture.seenIds].sort()).toEqual([1, 2, 3]);
  });

  test("another floor and walled-off zombies do not count", () => {
    const picture = snapshotOf({ ...base(), nearestZombies: [zombie(1, 1, { floor: 1 }), zombie(2, 3, { visible: false, sameBuilding: false })] });
    expect(picture).toEqual(emptySnapshot());
  });

  test("bleeding parts and the endurance threshold", () => {
    const hurt = { ...base(), injuries: [{ part: "Neck", bleeding: true }, { part: "Hand_L", scratched: true }] };
    expect([...snapshotOf(hurt).bleedingParts]).toEqual(["Neck"]);
    expect(snapshotOf({ ...base(), endurance: LOW_ENDURANCE - 0.01 }).lowEndurance).toBe(true);
    expect(snapshotOf({ ...base(), endurance: LOW_ENDURANCE }).lowEndurance).toBe(false);
  });

  test("a bridge that gives no zombie ids still tells them apart by their place in the list", () => {
    const picture = snapshotOf({ ...base(), nearestZombies: [zombie(undefined, 1), zombie(undefined, 2.5)] });
    expect(picture.pairIds.size).toBe(2);
    expect(picture.touchIds.size).toBe(1);
  });
});
