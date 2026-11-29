import { describe, expect, test } from "bun:test";
import { EventQueue } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import { PolicyStore } from "../src/policy";
import { safehouseFromState } from "../src/safehouse";
import { shelterAndLock } from "../src/skills/shelter";
import { inSafehouse } from "../src/world";
import { door, FakeBridge, HOME } from "./fake-bridge";
import { makeRig, until } from "./harness";

/**
 * P0-1: the safehouse is the inside of a building, never the yard behind it, and sheltering happens from the interior
 * side of every opening — including the front door, which a 12-tile radius scan used to miss.
 */

async function runShelter(rig: ReturnType<typeof makeRig>) {
  await rig.engine.tick();
  const started = await rig.engine.startTask("shelter_and_lock", (ctx) => shelterAndLock(ctx), { origin: "control" });
  expect(started.started).toBe(true);
  await until(() => rig.engine.status().task === null, 8_000, "shelter_and_lock");
  return rig.engine.status().recentTasks[0]!;
}

/** A rig that also keeps every runtime log line, for the cases whose proof is what the skill noticed on the way. */
function makeLoggingRig() {
  const bridge = new FakeBridge();
  const policy = new PolicyStore(null);
  policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 7 }, minZombieClearance: 8 });
  const events = new EventQueue();
  const lines: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const engine = new L1Engine({
    bridge,
    policy,
    events,
    log: (event, data) => lines.push({ event, data }),
    options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 },
  });
  return { bridge, policy, events, engine, lines, logged: (event: string) => lines.filter((line) => line.event === event) };
}

describe("inSafehouse: inside the building, not merely near it", () => {
  const policy = new PolicyStore(null);
  policy.update({ safehouse: { name: "家", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingId: 7 } });
  const home = policy.get().safehouse!;

  test("inside the recorded building counts; the yard behind it does not", () => {
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: 7, isOutside: false }, home)).toBe(true);
    // the same tile, but the character is outside (a yard or a doorway): not home
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: 7, isOutside: true }, home)).toBe(false);
  });

  test("with a known building the radius never decides: two tiles away behind the wall is outside", () => {
    expect(inSafehouse({ x: HOME.x + 2, y: HOME.y, z: 0, buildingId: null, isOutside: false }, home)).toBe(false);
    expect(inSafehouse({ x: HOME.x + 2, y: HOME.y, z: 0, buildingId: 9, isOutside: false }, home)).toBe(false); // the house next door
    expect(inSafehouse({ x: HOME.x + 2, y: HOME.y, z: 0, buildingId: 7, isOutside: false }, home)).toBe(true);
  });

  test("without a building id the recorded point and its radius still answer (older policy files)", () => {
    const loose = { ...home, buildingId: null };
    expect(inSafehouse({ x: HOME.x + 5, y: HOME.y, z: 0, buildingId: null, isOutside: false }, loose)).toBe(true);
    expect(inSafehouse({ x: HOME.x + 5, y: HOME.y, z: 0, buildingId: null, isOutside: true }, loose)).toBe(false);
  });

  test("set_safehouse_here keeps the building the character stood in", () => {
    const record = safehouseFromState({ x: HOME.x, y: HOME.y, z: 0, buildingId: 7 }, { name: "测试屋" });
    expect(record.buildingId).toBe(7);
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: 7, isOutside: false }, record)).toBe(true);
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: 8, isOutside: false }, record)).toBe(false);
  });
});

describe("shelter_and_lock: the whole building, always from the inside", () => {
  test("the front door 40 tiles away is in the list, closed and locked from its interior tile; other houses are left alone", async () => {
    const rig = makeRig();
    rig.policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 7 } });
    rig.bridge.doorList = [
      // the front door is beyond the old 12-tile scan, so only the building query can see it
      door("door:front", "door", HOME.x + 40, HOME.y, { open: true, buildingId: 7, insideSquare: { x: HOME.x + 2, y: HOME.y, z: 0 } }),
      door("window:back", "window", HOME.x - 20, HOME.y, { open: true, hasCurtain: true, curtainOpen: true, buildingId: 7, insideSquare: { x: HOME.x - 1, y: HOME.y, z: 0 } }),
      door("door:neighbour", "door", HOME.x + 3, HOME.y, { open: true, buildingId: 99, insideSquare: { x: HOME.x + 3, y: HOME.y, z: 0 } }),
    ];

    const task = await runShelter(rig);
    expect(task.status).toBe("done");

    const byKey = Object.fromEntries(rig.bridge.doorList.map((entry) => [entry.objectKey, entry]));
    expect(byKey["door:front"]).toMatchObject({ open: false, locked: true });
    expect(byKey["window:back"]).toMatchObject({ open: false, curtainOpen: false });
    expect(byKey["door:neighbour"]!.open).toBe(true); // not this building's business

    // the door list was asked for by building id …
    expect(rig.bridge.called("doors").some((call) => (call.args as { buildingId?: number }).buildingId === 7)).toBe(true);
    // … and every door action asked for the interior side
    const calls = rig.bridge.called("doorToggle").map((call) => call.args as { objectKey: string; op: string; preferSide?: string });
    for (const call of calls.filter((entry) => entry.objectKey !== "door:neighbour")) expect(call.preferSide).toBe("inside");
    // the character walked onto the interior tile before touching each opening
    expect(rig.bridge.called("walkTo").length).toBeGreaterThan(0);
    // and it finished inside its own building
    expect(rig.bridge.player.isOutside).toBe(false);
    expect(rig.bridge.player.buildingId).toBe(7);
  });

  test("a bridge that cannot tell the interior side never produces a done from the street", async () => {
    const rig = makeRig();
    rig.bridge.player.isOutside = true; // in the yard, the recorded point is reached
    rig.bridge.doorList = [door("door:front", "door", HOME.x + 1, HOME.y, { open: true })];

    const task = await runShelter(rig);
    expect(task.status).toBe("failed");
    expect(task.summary).toContain("outside");
    // nothing was closed from outside: the door is still open
    expect(rig.bridge.doorList[0]!.open).toBe(true);
  });

  /**
   * Live B42.22.2 (2026-11-28): the walk to a doorway tile counts a stop one tile short as arrived, which on an open
   * exterior door is the street side — the close then ran from outside and the task reported «at home but 1 opening
   * could not be closed» while /state said isOutside:true, with the front door locked behind the character.
   */
  test("a close that leaves the character on the street side is noticed and repaired, never reported from outside", async () => {
    const rig = makeLoggingRig();
    rig.bridge.doorList = [
      door("door:front", "door", HOME.x + 1, HOME.y, { open: true, buildingId: 7, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } }),
      door("window:side", "window", HOME.x, HOME.y + 1, { hasCurtain: true, curtainOpen: true, buildingId: 7, insideSquare: { x: HOME.x, y: HOME.y + 1, z: 0 } }),
    ];
    // the first close runs from the yard: the character ends up outside, as it did on the live client
    const toggle = rig.bridge.doorToggle.bind(rig.bridge);
    let closes = 0;
    rig.bridge.doorToggle = async (args) => {
      const reply = await toggle(args);
      if (args.op === "close" && ++closes === 1) {
        rig.bridge.player.isOutside = true;
        rig.bridge.player.buildingId = null;
      }
      return reply;
    };
    // … and walking back to the recorded point puts it inside again (it walks through the door it just opened)
    const walk = rig.bridge.walkTo.bind(rig.bridge);
    rig.bridge.walkTo = async (request) => {
      if (Math.floor(request.x) === HOME.x && Math.floor(request.y) === HOME.y) {
        rig.bridge.player.isOutside = false;
        rig.bridge.player.buildingId = 7;
      }
      return walk(request);
    };

    const task = await runShelter(rig);
    expect(task.status).toBe("done");
    expect(task.summary).not.toContain("outside");
    expect(rig.bridge.player.isOutside).toBe(false);
    expect(rig.bridge.player.buildingId).toBe(7);
    const byKey = Object.fromEntries(rig.bridge.doorList.map((entry) => [entry.objectKey, entry]));
    expect(byKey["door:front"]).toMatchObject({ open: false, locked: true });
    expect(byKey["window:side"]).toMatchObject({ curtainOpen: false });
    // the street-side close was noticed, and the house was swept again from the inside
    expect(rig.logged("shelter_drove_outside").length).toBeGreaterThan(0);
    expect(rig.logged("shelter_left_outside").length).toBeGreaterThan(0);
  });

  test("a door pushed open again while the curtains are drawn is closed by the last pass", async () => {
    const rig = makeRig();
    rig.policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 7 } });
    const front = door("door:front", "door", HOME.x + 1, HOME.y, { open: true, locked: false, buildingId: 7, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } });
    rig.bridge.doorList = [front, door("window:side", "window", HOME.x, HOME.y + 1, { hasCurtain: true, curtainOpen: true, buildingId: 7, insideSquare: { x: HOME.x, y: HOME.y + 1, z: 0 } })];
    // pathing through the front door on the way to a curtain leaves it open again (the game does exactly that)
    const toggle = rig.bridge.doorToggle.bind(rig.bridge);
    let reopened = 0;
    rig.bridge.doorToggle = async (args) => {
      const reply = await toggle(args);
      if (args.op === "curtain_toggle") {
        rig.bridge.doorList[0]!.open = true;
        reopened += 1;
      }
      return reply;
    };

    const task = await runShelter(rig);
    expect(reopened).toBeGreaterThan(0);
    expect(task.status).toBe("done");
    expect(rig.bridge.doorList[0]).toMatchObject({ open: false, locked: true });
    expect(rig.bridge.player.isOutside).toBe(false);
  });

  /**
   * Live B42.22.2, 2026-11-28 13:01: the locks ran before the curtains, a curtain walk pushed the character into the yard
   * and the house was now locked behind it — the recovery walk home failed «6.01 tiles short» and the task ended outside.
   * The locks therefore belong to the very last pass.
   */
  test("no door is locked while a curtain walk can still put the character in the yard", async () => {
    const rig = makeRig();
    rig.policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 7 } });
    rig.bridge.doorList = [
      door("door:front", "door", HOME.x + 1, HOME.y, { open: true, buildingId: 7, insideSquare: { x: HOME.x + 1, y: HOME.y, z: 0 } }),
      door("window:side", "window", HOME.x, HOME.y + 1, { hasCurtain: true, curtainOpen: true, buildingId: 7, insideSquare: { x: HOME.x, y: HOME.y + 1, z: 0 } }),
    ];
    // a curtain walk that leaves the character in the yard, exactly like the blocked-tile window in the live house
    const toggle = rig.bridge.doorToggle.bind(rig.bridge);
    let walkedOut = false;
    rig.bridge.doorToggle = async (args) => {
      if (args.op === "curtain_toggle" && !walkedOut) {
        walkedOut = true;
        rig.bridge.player.isOutside = true;
        rig.bridge.player.buildingId = null;
      }
      return toggle(args);
    };
    const walk = rig.bridge.walkTo.bind(rig.bridge);
    rig.bridge.walkTo = async (request) => {
      if (Math.floor(request.x) === HOME.x && Math.floor(request.y) === HOME.y) {
        rig.bridge.player.isOutside = false;
        rig.bridge.player.buildingId = 7;
      }
      return walk(request);
    };

    const task = await runShelter(rig);
    expect(walkedOut).toBe(true);
    expect(task.status).toBe("done");
    expect(rig.bridge.player.isOutside).toBe(false);
    // the only lock of the front door happened after the curtain phase
    const calls = rig.bridge.called("doorToggle").map((call) => call.args as { objectKey: string; op: string });
    const firstCurtain = calls.findIndex((call) => call.op === "curtain_toggle");
    const firstLock = calls.findIndex((call) => call.op === "lock");
    expect(firstCurtain).toBeGreaterThanOrEqual(0);
    expect(firstLock).toBeGreaterThan(firstCurtain);
    expect(Object.fromEntries(rig.bridge.doorList.map((entry) => [entry.objectKey, entry]))["door:front"]).toMatchObject({ open: false, locked: true });
  });
});
