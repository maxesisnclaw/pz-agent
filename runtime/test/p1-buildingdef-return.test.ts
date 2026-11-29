import { describe, expect, test } from "bun:test";
import { BridgeError } from "../src/bridge-client";
import { PolicyStore } from "../src/policy";
import { safehouseFromState } from "../src/safehouse";
import { shelterAndLock } from "../src/skills/shelter";
import { inSafehouse } from "../src/world";
import { door, FakeBridge, HOME } from "./fake-bridge";
import { makeRig, until } from "./harness";

/**
 * The two live closing defects of the 2026-11-28 retest:
 *
 * 1. `IsoBuilding.getID()` is a runtime handle (the same house answered 4, 14, 13, 19, 20 in five client sessions), so
 *    "home" is compared against `BuildingDef.getID()` — the map's own id, carried as a decimal string — the moment the
 *    policy has one.
 * 2. `shelter_and_lock` locks the safehouse's front door; a returning scavenger then stood in front of it with the key
 *    in its pack and reported «could not get back to home». The way back in now unlocks that door with the key, and
 *    falls back to an unlocked window — never to the glass.
 */

const DEF_ID = "5911077590138929";
const STALE_BUILDING_ID = 4; // written by a session before the restart
const LIVE_BUILDING_ID = 20; // the id the same house has in the next session

describe("inSafehouse: the map-stable buildingDefId decides, the runtime buildingId is only the fallback", () => {
  const restarted = (state: Parameters<typeof inSafehouse>[0], safehouse: ReturnType<typeof safehouseFromState>) => inSafehouse(state, safehouse);

  test("a restart that renumbers the building still recognises home by buildingDefId", () => {
    const safehouse = safehouseFromState({ x: HOME.x, y: HOME.y, z: 0, buildingId: STALE_BUILDING_ID, buildingDefId: DEF_ID }, { name: "家" });
    expect(safehouse.buildingDefId).toBe(DEF_ID);
    expect(safehouse.buildingId).toBe(STALE_BUILDING_ID);
    // next session: same house, different IsoBuilding handle
    expect(restarted({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, buildingDefId: DEF_ID, isOutside: false }, safehouse)).toBe(true);
    // the old buildingId alone would have failed here
    expect(restarted({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, isOutside: false }, safehouse)).toBe(false);
  });

  test("a different building with a recycled-looking buildingId is not home", () => {
    const safehouse = safehouseFromState({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, buildingDefId: DEF_ID }, { name: "家" });
    expect(restarted({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, buildingDefId: "1234", isOutside: false }, safehouse)).toBe(false);
    // …and the yard in front of it is never home either
    expect(restarted({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, buildingDefId: DEF_ID, isOutside: true }, safehouse)).toBe(false);
  });

  test("a policy without buildingDefId keeps the old buildingId rule (older files still work)", () => {
    const legacy = safehouseFromState({ x: HOME.x, y: HOME.y, z: 0, buildingId: STALE_BUILDING_ID }, { name: "家" });
    expect(legacy.buildingDefId).toBeUndefined();
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: STALE_BUILDING_ID, isOutside: false }, legacy)).toBe(true);
    expect(inSafehouse({ x: HOME.x, y: HOME.y, z: 0, buildingId: LIVE_BUILDING_ID, isOutside: false }, legacy)).toBe(false);
  });

  test("the policy only accepts a decimal string for safehouse.buildingDefId", () => {
    const policy = new PolicyStore(null);
    expect(() => policy.update({ safehouse: { name: "家", x: HOME.x, y: HOME.y, z: 0, radius: 6, buildingDefId: DEF_ID as unknown as number } })).not.toThrow();
    expect(policy.get().safehouse!.buildingDefId).toBe(DEF_ID);
  });
});

const safehouseAt = (policy: PolicyStore) =>
  policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6, buildingId: 7, buildingDefId: DEF_ID }, minZombieClearance: 8 });

/** A safehouse whose only exterior door is locked, with the character standing in the street in front of it. */
function lockedHomeRig() {
  const rig = makeRig();
  safehouseAt(rig.policy);
  rig.bridge.player.x = HOME.x - 3;
  rig.bridge.player.y = HOME.y;
  rig.bridge.player.isOutside = true;
  rig.bridge.player.buildingId = null;
  rig.bridge.player.buildingDefId = null;
  const front = door("door:front", "door", HOME.x + 1, HOME.y, {
    locked: true,
    open: false,
    buildingId: 7,
    buildingDefId: DEF_ID,
    insideSquare: { x: HOME.x + 2, y: HOME.y, z: 0 },
  });
  rig.bridge.doorList = [front];
  // the path finder cannot pass the locked door: the plain walk home ends in the street, only the interior tile arrives
  const walk = rig.bridge.walkTo.bind(rig.bridge);
  rig.bridge.walkTo = async (request) => {
    const reply = await walk(request);
    if (request.x === HOME.x + 2.5 && request.y === HOME.y + 0.5) {
      rig.bridge.player.isOutside = false;
      rig.bridge.player.buildingId = 7;
      rig.bridge.player.buildingDefId = DEF_ID;
    }
    return reply;
  };
  return { rig, front };
}

async function runShelter(rig: ReturnType<typeof makeRig>) {
  await rig.engine.tick();
  const started = await rig.engine.startTask("shelter_and_lock", (ctx) => shelterAndLock(ctx), { origin: "control" });
  expect(started.started).toBe(true);
  await until(() => rig.engine.status().task === null, 8_000, "shelter_and_lock");
  return rig.engine.status().recentTasks[0]!;
}

describe("a locked safehouse door no longer shuts the character out", () => {
  test("coming home to a locked front door: unlock with the key, open, walk in — then shelter closes and locks it again", async () => {
    const { rig, front } = lockedHomeRig();
    const task = await runShelter(rig);

    expect(task.status).toBe("done");
    expect(rig.bridge.player.isOutside).toBe(false);
    expect(rig.bridge.player.buildingDefId).toBe(DEF_ID);
    // the key did the work: unlock first, then open, both from the street because that is where the character stood
    const ops = rig.bridge
      .called("doorToggle")
      .map((call) => call.args as { objectKey: string; op: string; preferSide?: string })
      .filter((call) => call.objectKey === front.objectKey);
    expect(ops.map((call) => call.op).slice(0, 2)).toEqual(["unlock", "open"]);
    expect(ops[0]!.preferSide).toBe("any");
    expect(ops[1]!.preferSide).toBe("any");
    // …and the house ends sealed: the door shut and locked from the inside
    expect(front).toMatchObject({ open: false, locked: true });
  });

  test("no key: an unlocked window is climbed, the locked door is left alone and no glass is broken", async () => {
    const { rig, front } = lockedHomeRig();
    const window = door("window:side", "window", HOME.x, HOME.y - 1, {
      climbable: true,
      buildingId: 7,
      buildingDefId: DEF_ID,
      insideSquare: { x: HOME.x, y: HOME.y, z: 0 },
    });
    rig.bridge.doorList.push(window);
    rig.bridge.windowDestinations.set(window.objectKey, { x: HOME.x, y: HOME.y, buildingId: 7, buildingDefId: DEF_ID });
    // the character carries no key for this door: the game refuses the unlock
    const toggle = rig.bridge.doorToggle.bind(rig.bridge);
    rig.bridge.doorToggle = async (args) => {
      if (args.objectKey === front.objectKey && args.op === "unlock") throw new BridgeError("http", "/action/door_toggle", "no key for this door", 409, "no_key");
      return toggle(args);
    };

    const task = await runShelter(rig);
    expect(task.status).toBe("done");
    expect(rig.bridge.player.isOutside).toBe(false);
    expect(rig.bridge.player.buildingDefId).toBe(DEF_ID);
    // the door was tried (no key) and never opened; the way in was the window
    expect(front.locked).toBe(true);
    expect(front.open).toBe(false);
    expect(rig.bridge.called("climbWindow").map((call) => call.args)).toContain(window.objectKey);
    // nothing in the run broke a window: no smash/break call at all
    expect(rig.bridge.calls.filter((call) => /smash|break/i.test(call.name))).toEqual([]);
  });
});
