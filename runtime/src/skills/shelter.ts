import { BridgeError } from "../bridge-client";
import type { DoorEntry, PlayerState, PreferredSide } from "../bridge-types";
import type { Safehouse } from "../policy";
import { inSafehouse, zombiesWithin } from "../world";
import { checkAborted, homeOpenings, MAX_WALK_DISTANCE, returnToSafehouse, waitForActionsIdle, walkTo, type SkillContext, type SkillResult } from "./context";

type DoorOpName = "close" | "lock" | "curtain_toggle";

/** Exterior openings that still let the outside in. */
const openings = (doors: DoorEntry[]): DoorEntry[] => doors.filter((door) => door.exterior !== false && !door.barricaded && door.open);

/** In the safehouse: inside a building, and — when the house knows its building — inside that one. The yard does not count. */
const atHome = (state: { x: number; y: number; z: number; isOutside: boolean; buildingId: number | null }, safehouse: Safehouse): boolean =>
  inSafehouse(state, safehouse);

/** Where a door/window action has to stand: the interior tile, otherwise the square the opening sits on. */
const standOf = (door: DoorEntry): { x: number; y: number; z: number } => door.insideSquare ?? { x: door.x, y: door.y, z: door.z };

/** Standing *on* the tile, not next to it: the bridge's walk_to counts 1.6 tiles as arrived, which on an open doorway
 *  can be the street side of the wall. */
const onTile = (state: { x: number; y: number; z: number }, tile: { x: number; y: number; z: number }): boolean =>
  Math.floor(state.x) === tile.x && Math.floor(state.y) === tile.y && state.z === tile.z;

/**
 * shelter_and_lock — go back inside the safehouse, close every open exterior door/window *from the inside*, lock the
 * doors, and only then draw the curtains (a convenience that stops as soon as a zombie is inside the warning distance).
 *
 * Retreat walks use clearance 0: the zombie we are running from must not abort the walk. Closing and locking is always
 * done with `preferSide:"inside"`, so the bridge walks onto the interior tile first — a shut door can never be locked
 * from the street. The house is asked for *all* its openings by building id, so the front door is in the list even when
 * it is farther from the character than the previous 12-tile radius reached.
 *
 * The task is never reported from the street, and every pass is followed by a check of that: walking through an open
 * door leaves it open in the game (and a walk that ends one tile short of the door tile is on the street side of the
 * wall), so the last thing this skill does is sweep again after the curtains and, if the character did end up outside,
 * walk back in and sweep once more. «At home but an opening is left» and «outside the house» are different results:
 * only the first can be escalated.
 */
export async function shelterAndLock(ctx: SkillContext): Promise<SkillResult> {
  const safehouse = ctx.policy().safehouse;
  if (!safehouse) return { status: "escalate", summary: "no safehouse configured in policy", detail: { reason: "no_safehouse" } };

  const entry = await enterSafehouse(ctx, safehouse);
  if (!entry.ok) return entry.result;

  const notes: string[] = [];
  /**
   * One attempt budget per pass, not one for the whole task: a door that a curtain walk pushed open again has to be
   * closable in the next pass; a task-wide cap left later passes reporting doors they never touched as unclosable.
   */
  const newBudget = () => new Map<string, number>();
  const toggle = async (door: DoorEntry, op: DoorOpName, preferSide: PreferredSide, attempts: Map<string, number>): Promise<boolean> => {
    const key = `${door.objectKey}:${op}`;
    if ((attempts.get(key) ?? 0) >= 2) return false;
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    checkAborted(ctx);
    try {
      // the character has to be on the interior tile while the action runs: walk there first, then act
      const stand = standOf(door);
      let here = await ctx.refresh();
      if (!onTile(here, stand)) {
        const outcome = await walkTo(ctx, { x: stand.x + 0.5, y: stand.y + 0.5, z: stand.z }, { clearance: 0, timeoutMs: 20_000 });
        here = await ctx.refresh();
        if (!outcome.arrived && !onTile(here, stand)) {
          ctx.log("shelter_stand_failed", { key: door.objectKey, op, move: outcome.move.status });
          notes.push(`${op} ${door.objectKey}: could not step to the interior tile`);
          return false;
        }
        if (!onTile(here, stand)) {
          // the walk stopped next to the tile (walk_to accepts 1.6 tiles): the bridge's own inside-side walk has to do it
          ctx.log("shelter_stand_off", { key: door.objectKey, op, stand, at: { x: here.x, y: here.y, z: here.z }, isOutside: here.isOutside });
        }
      }
      const reply = await ctx.bridge.doorToggle({ objectKey: door.objectKey, op, preferSide });
      await waitForActionsIdle(ctx, 20_000);
      const after = await ctx.refresh();
      ctx.log("shelter_toggle", {
        key: door.objectKey,
        op,
        preferSide,
        accepted: reply.accepted,
        note: reply.note,
        at: { x: after.x, y: after.y },
        isOutside: after.isOutside,
        buildingId: after.buildingId,
      });
      return true;
    } catch (error) {
      if (error instanceof BridgeError && error.kind === "http" && !error.notInGame) {
        ctx.log("shelter_toggle_refused", { key: door.objectKey, op, preferSide, code: error.code, message: error.message });
        notes.push(`${op} ${door.objectKey}: ${error.code ?? error.message}`);
        return false;
      }
      throw error;
    }
  };

  const exteriorDoors = () => homeOpenings(ctx, safehouse);

  /**
   * One pass: close every open exterior opening, and — when `lockDoors` is set — lock the doors. Runs inside, so every
   * action starts from its interior tile. The locks come last, in their own pass: as long as nothing is locked the
   * character can walk back in through a door after a curtain walk has pushed it into the yard, which is exactly what a
   * lock placed too early used to make impossible.
   */
  const sweep = async (lockDoors: boolean): Promise<void> => {
    const attempts = newBudget();
    for (let round = 0; round < 3; round++) {
      const exterior = await exteriorDoors();
      const todo: Array<[DoorEntry, DoorOpName]> = [
        ...exterior.filter((door) => door.open).map((door): [DoorEntry, DoorOpName] => [door, "close"]),
        ...(lockDoors ? exterior.filter((door) => !door.open && door.type === "door" && !door.locked).map((door): [DoorEntry, DoorOpName] => [door, "lock"]) : []),
      ];
      if (todo.length === 0) return;
      let progress = false;
      for (const [door, op] of todo) {
        progress = (await toggle(door, op, "inside", attempts)) || progress;
        // acting from the street must not go on: hand the recovery to the phase-level check below
        if ((await ctx.refresh()).isOutside) {
          ctx.log("shelter_drove_outside", { key: door.objectKey, op });
          notes.push(`${op} ${door.objectKey}: ended up outside, went back in and swept again`);
          return;
        }
      }
      if (!progress) return;
    }
  };

  /**
   * The house has to be the place the task ends: when the character is outside (a walk that stopped a tile short of a
   * door tile, a door pushed open by pathing through it), walk back in and close what the walk opened. One recovery per
   * call; the locks are handled by the final pass, never here.
   */
  const backInside = async (phase: string): Promise<PlayerState | null> => {
    let state = await ctx.refresh();
    if (atHome(state, safehouse)) return state;
    ctx.log("shelter_left_outside", { phase, isOutside: state.isOutside, buildingId: state.buildingId, expected: safehouse.buildingId ?? null });
    notes.push(`${phase}: ended up outside, walked back in`);
    const again = await enterSafehouse(ctx, safehouse);
    if (!again.ok) return null;
    await sweep(false);
    state = await ctx.refresh();
    if (!atHome(state, safehouse)) {
      ctx.log("shelter_left_outside", { phase, again: true, isOutside: state.isOutside, buildingId: state.buildingId });
      return null;
    }
    return state;
  };

  // phase 1: seal what lets the dead in (closed, not locked yet — the character may still have to step out and back)
  ctx.report("closing the exterior openings");
  await sweep(false);
  if (!(await backInside("after closing the openings"))) {
    return outside(safehouse, await ctx.refresh(), notes);
  }

  // phase 2: curtains, only while nothing is hunting near
  let curtainsSkippedForThreat = false;
  const curtainBudget = newBudget();
  ctx.report("drawing curtains");
  for (let round = 0; round < 2 && !curtainsSkippedForThreat; round++) {
    const withCurtain = (await exteriorDoors()).filter((door) => door.type === "window" && door.hasCurtain && door.curtainOpen);
    if (withCurtain.length === 0) break;
    let progress = false;
    for (const door of withCurtain) {
      const fresh = await ctx.refresh();
      if (zombiesWithin(fresh, ctx.policy().minZombieClearance).length > 0) {
        curtainsSkippedForThreat = true;
        break;
      }
      progress = (await toggle(door, "curtain_toggle", "inside", curtainBudget)) || progress;
      // a curtain walk can end in the street (the window tile is not always standable from inside): draw it again from
      // the interior tile instead of leaving the character — and the job — outside
      if ((await ctx.refresh()).isOutside) {
        ctx.log("shelter_curtain_outside", { key: door.objectKey });
        notes.push(`curtain ${door.objectKey}: ended up outside, walked back in`);
        const back = await backInside(`while drawing the curtain of ${door.objectKey}`);
        if (!back) return outside(safehouse, await ctx.refresh(), notes);
        progress = (await toggle(door, "curtain_toggle", "inside", curtainBudget)) || progress;
      }
      // accepted is not drawn: a window whose only free tile is behind a bed ends up with the curtain still open
      const now = (await exteriorDoors()).find((entry) => entry.objectKey === door.objectKey);
      if (now && now.curtainOpen) {
        ctx.log("shelter_curtain_not_drawn", { key: door.objectKey, insideSquare: door.insideSquare ?? null });
        notes.push(`curtain ${door.objectKey}: accepted but still open (no free interior tile in front of it)`);
      }
    }
    if (!progress) break;
  }

  // phase 3: back inside first, then close whatever a walk opened and only then lock the doors — from the interior side
  ctx.report("closing and locking the doors");
  let state = await backInside("after drawing curtains");
  if (!state) return outside(safehouse, await ctx.refresh(), notes);
  await sweep(true);
  state = await ctx.refresh();
  if (!atHome(state, safehouse)) {
    // locking must never leave the character on the street: get back in and lock again, once
    const recovered = await backInside("after locking the doors");
    if (!recovered) return outside(safehouse, await ctx.refresh(), notes);
    await sweep(true);
    state = await ctx.refresh();
    if (!atHome(state, safehouse)) return outside(safehouse, state, notes);
  }

  const finalDoors = await exteriorDoors();
  const stillOpen = openings(finalDoors);
  const unlocked = finalDoors.filter((door) => door.type === "door" && !door.open && !door.locked);
  const curtainsOpen = finalDoors.filter((door) => door.type === "window" && door.hasCurtain && door.curtainOpen);
  const detail = {
    stillOpen: stillOpen.map((door) => door.objectKey),
    unlockedDoors: unlocked.map((door) => door.objectKey),
    curtainsOpen: curtainsOpen.map((door) => door.objectKey),
    curtainsSkippedForThreat,
    atHome: { isOutside: state.isOutside, buildingId: state.buildingId },
    notes,
  };
  if (stillOpen.length > 0) return { status: "escalate", summary: `at ${safehouse.name} but ${stillOpen.length} opening(s) could not be closed`, detail: { ...detail, reason: "openings_left" } };

  const extras = [
    unlocked.length ? `${unlocked.length} door(s) unlocked` : "",
    curtainsOpen.length ? `${curtainsOpen.length} curtain(s) open${curtainsSkippedForThreat ? " (skipped: zombies near)" : ""}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return { status: "done", summary: `sheltered at ${safehouse.name}, doors/windows closed${extras ? ` (${extras})` : ""}`, detail };
}

/** The character is not in the house: that is a failure, never an "at home but …" escalation. */
function outside(safehouse: Safehouse, state: PlayerState, notes: string[]): SkillResult {
  return {
    status: "failed",
    summary: `could not get back into ${safehouse.name}: the character is still outside`,
    detail: {
      reason: "left_outside",
      isOutside: state.isOutside,
      buildingId: state.buildingId,
      buildingDefId: state.buildingDefId ?? null,
      expectedBuildingId: safehouse.buildingId ?? null,
      expectedBuildingDefId: safehouse.buildingDefId ?? null,
      notes,
    },
  };
}

type EntryResult = { ok: true } | { ok: false; result: SkillResult };

/**
 * Walks back into the safehouse and verifies it: inside a building, in the safehouse's own building when it has one.
 * The way in is the shared {@link returnToSafehouse} — plain walk, the house's own door (unlocked with the key from the
 * street when `shelter_and_lock` has locked it), then a climbable window; never the glass.
 */
async function enterSafehouse(ctx: SkillContext, safehouse: Safehouse): Promise<EntryResult> {
  const outcome = await returnToSafehouse(ctx, safehouse, { clearance: 0 });
  if (outcome.ok) return { ok: true };
  if (outcome.reason === "too_far") {
    return { ok: false, result: { status: "escalate", summary: `${safehouse.name} is more than ${MAX_WALK_DISTANCE} tiles away, outside the loaded map; not walking`, detail: { reason: "safehouse_too_far" } } };
  }
  return {
    ok: false,
    result: {
      status: "failed",
      summary: `standing outside ${safehouse.name}: its interior was not reached`,
      detail: {
        reason: "left_outside",
        isOutside: outcome.state.isOutside,
        buildingId: outcome.state.buildingId,
        expectedBuildingId: safehouse.buildingId ?? null,
        expectedBuildingDefId: safehouse.buildingDefId ?? null,
        attempts: outcome.attempts,
      },
    },
  };
}
