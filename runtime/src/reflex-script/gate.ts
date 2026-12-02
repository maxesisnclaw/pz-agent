/**
 * The two-layer deterministic 4 Hz gate a script must clear before it may be hot-swapped in.
 *
 * A small simulator (250 ms ticks, plain geometry, no game) runs the very same `ScriptSandbox` the runtime uses against two sets
 * of scenarios:
 *   - the PUBLIC set (8): what the evolving model is shown when one fails (a replay of what happened), so it can fix them;
 *   - the HELD-OUT set (4): same skills in different geometry. A failure here is reported only as "category N failed to
 *     generalise" — never the scenario's numbers — so a script that merely memorised the public ones cannot get through.
 * A script passes only with both sets 100 % green, the static scan clean, no exception / timeout / invalid output in any tick, and
 * every tick under 5 ms. The factory `v0` must be 12/12.
 */

import { checkScriptStatic, SandboxLoadError, ScriptSandbox, TICK_TIMEOUT_MS } from "./sandbox";
import { COMPASS_VECTORS, compassOf, deriveThreats } from "./snapshot";
import { COMPASS_DIRS, actionKey, actionLabel, emptySectors, type CompassDir, type ReflexAction, type ReflexSnapshot, type SnapZombie } from "./types";

export const DT = 0.25;
const SECTOR_RANGE = 15;

type SimState = "chase" | "dormant" | "dead";
interface SimZombie {
  id: number;
  x: number;
  y: number;
  state: SimState;
  walled: boolean;
  downLeft: number;
  windup: number;
  speed: number;
  lastX: number;
  lastY: number;
}
type ZombieSpec = Pick<SimZombie, "x" | "y"> & Partial<Pick<SimZombie, "state" | "walled" | "downLeft">>;

type SimPlan = { kind: "combat"; stance: "clear_pocket" | "lure_to_fence" } | { kind: "navigate"; mode: "head"; dir: CompassDir } | { kind: "navigate"; mode: "enter_building" } | { kind: "interact" };

/** An axis-aligned wall segment; a `closedUntil` wall is a door that is shut until that time. */
interface Wall {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  closedUntil?: number;
  low?: boolean;
}
interface Room {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Scenario {
  id: string;
  /** Held-out category shown to the model when it fails (coarse on purpose). */
  klass: string;
  title: string;
  desc: string;
  T: number;
  hp: number;
  endurance: number;
  bleed: number;
  bleedStart: number;
  hasBandage: boolean;
  weaponBroken: boolean;
  hasSpare: boolean;
  start?: [number, number];
  heading0?: CompassDir;
  room?: Room;
  walls?: Wall[];
  door?: [number, number];
  plan: SimPlan | null;
  dmnHint?: string;
  zombies: ZombieSpec[];
  judge: (w: World) => { pass: boolean; reason: string };
}

export interface World {
  sc: Scenario;
  t: number;
  px: number;
  py: number;
  hp: number;
  bleedOn: boolean;
  bandaged: boolean;
  hasBandage: boolean;
  weaponBroken: boolean;
  hasSpare: boolean;
  lock: { kind: "bandage" | "equip"; left: number } | null;
  shoveCd: number;
  plan: SimPlan | null;
  preempted: string | null;
  zombies: SimZombie[];
  dead: boolean;
  order: string;
  orderKey: string;
  leg: { key: string; prog: number; done: boolean; len: number } | null;
  legsDone: number[];
  legsStarted: number;
  lureMoved: number;
  lureDone: boolean;
  kill: { id: number; p: number } | null;
  heading: CompassDir | "";
  headingPrev: CompassDir | "";
  reversals: number;
  blockedTicks: number;
  lootTicks: number;
  idleTicks: number;
  pathLen: number;
  damageTaken: number;
  bites: number;
  peelTicks: number;
  fightTicks: number;
  equipped: boolean;
  aggroEver: boolean;
  minZDist: number;
  bandageStart: { t: number; threat: number } | null;
  startX: number;
  startY: number;
  killed: number;
  events: Array<{ t: number; m: string }>;
  segs: Array<{ t0: number; t1: number; label: string }>;
}

export interface ScenarioResult {
  id: string;
  title: string;
  klass: string;
  pass: boolean;
  reason: string;
  faults: { exception: number; timeout: number; invalid: number };
  faultNotes: string[];
  slowTicks: number;
  ticks: number;
  maxUs: number;
  meanUs: number;
  replay: string;
}

const f1 = (n: number): number => Math.round(n * 10) / 10;
const dist = (ax: number, ay: number, bx: number, by: number): number => Math.hypot(ax - bx, ay - by);

// ---- geometry ---------------------------------------------------------------------------------------------------------------

function wallsOf(sc: Scenario, t: number): Wall[] {
  const out: Wall[] = [];
  const r = sc.room;
  if (r) {
    // the room's four walls; the east wall has a door gap at y 2..4 that is shut for a while
    out.push({ x0: r.x0, y0: r.y0, x1: r.x0, y1: r.y1 }, { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y0 }, { x0: r.x0, y0: r.y1, x1: r.x1, y1: r.y1 });
  }
  for (const wall of sc.walls ?? []) if (wall.closedUntil === undefined || t < wall.closedUntil) out.push(wall);
  return out;
}

/** Distance along the ray from (px,py) in unit direction (vx,vy) to the nearest wall; Infinity when none. */
function rayHit(walls: readonly Wall[], px: number, py: number, vx: number, vy: number): number {
  let best = Infinity;
  for (const w of walls) {
    if (Math.abs(w.x0 - w.x1) < 1e-9) {
      if (Math.abs(vx) < 1e-9) continue;
      const t = (w.x0 - px) / vx;
      if (t <= 1e-9) continue;
      const y = py + t * vy;
      if (y >= Math.min(w.y0, w.y1) - 1e-9 && y <= Math.max(w.y0, w.y1) + 1e-9 && t < best) best = t;
    } else {
      if (Math.abs(vy) < 1e-9) continue;
      const t = (w.y0 - py) / vy;
      if (t <= 1e-9) continue;
      const x = px + t * vx;
      if (x >= Math.min(w.x0, w.x1) - 1e-9 && x <= Math.max(w.x0, w.x1) + 1e-9 && t < best) best = t;
    }
  }
  return best;
}

const inRoom = (sc: Scenario, x: number, y: number): boolean => !!sc.room && x > sc.room.x0 && x < sc.room.x1 && y > sc.room.y0 && y < sc.room.y1;

export function makeWorld(sc: Scenario): World {
  const zombies: SimZombie[] = sc.zombies.map((z, id) => ({ id, x: z.x, y: z.y, state: z.state ?? "chase", walled: z.walled ?? false, downLeft: z.downLeft ?? 0, windup: 0, speed: 0, lastX: z.x, lastY: z.y }));
  const [sx, sy] = sc.start ?? [0, 0];
  return {
    sc, t: 0, px: sx, py: sy, hp: sc.hp, bleedOn: false, bandaged: false, hasBandage: sc.hasBandage, weaponBroken: sc.weaponBroken, hasSpare: sc.hasSpare,
    lock: null, shoveCd: 0, plan: sc.plan, preempted: null, zombies, dead: false, order: "", orderKey: "", leg: null, legsDone: [], legsStarted: 0, lureMoved: 0, lureDone: false,
    kill: null, heading: sc.heading0 ?? "", headingPrev: sc.heading0 ?? "", reversals: 0, blockedTicks: 0, lootTicks: 0, idleTicks: 0, pathLen: 0, damageTaken: 0, bites: 0,
    peelTicks: 0, fightTicks: 0, equipped: false, aggroEver: false, minZDist: 999, bandageStart: null, startX: sx, startY: sy, killed: 0, events: [], segs: [],
  };
}

const live = (w: World): SimZombie[] => w.zombies.filter((z) => z.state !== "dead");
const zd = (w: World, z: SimZombie): number => dist(w.px, w.py, z.x, z.y);
/** The zombies that are a threat in the simulator's own judgement: not walled off, and hunting or very close. */
const threatsNow = (w: World): SimZombie[] => live(w).filter((z) => !z.walled && (z.state === "chase" || zd(w, z) < 3.5));
const ev = (w: World, m: string): void => void w.events.push({ t: Math.round(w.t * 100) / 100, m });

// ---- the snapshot ------------------------------------------------------------------------------------------------------------

export function makeSnapshot(w: World): ReflexSnapshot {
  const sc = w.sc;
  const zombies: SnapZombie[] = live(w)
    .filter((z) => zd(w, z) <= SECTOR_RANGE)
    .map((z) => ({
      id: z.id, dx: f1((z.x - w.px) * 100) / 100, dy: f1((z.y - w.py) * 100) / 100, dist: Math.round(zd(w, z) * 100) / 100, speed: Math.round(z.speed * 100) / 100,
      down: z.downLeft > 0, crawling: false, walled: z.walled, dormant: z.state === "dormant" && z.downLeft <= 0, targetPlayer: z.state === "chase",
    }))
    .sort((a, b) => a.dist - b.dist);
  const walls = wallsOf(sc, w.t);
  const sectors = emptySectors();
  let fence: ReflexSnapshot["nearestFence"] = null;
  for (const dir of COMPASS_DIRS) {
    const [vx, vy] = COMPASS_VECTORS[dir];
    const hit = rayHit(walls, w.px, w.py, vx, vy);
    const open = zombies.filter((z) => !z.walled && z.dist > 0.01 && (z.dx * vx + z.dy * vy) / z.dist >= Math.cos((22.5 * Math.PI) / 180));
    sectors[dir] = { clearDist: Math.round(Math.min(hit, SECTOR_RANGE) * 10) / 10, zombies: open.length, nearestZombie: open.length ? Math.round(Math.min(...open.map((z) => z.dist)) * 10) / 10 : 99 };
    if (hit < SECTOR_RANGE) {
      // the nearest low fence in this wedge, if that is what stops it
      const low = walls.some((wall) => wall.low);
      if (low && (!fence || hit < fence.dist)) fence = { dir, dist: Math.round(hit * 10) / 10 };
    }
  }
  const threats = deriveThreats(zombies, w.heading);
  const plan = w.plan;
  const indoors = sc.room ? inRoom(sc, w.px, w.py) : false;
  return {
    t: Math.round(w.t * 1000),
    hp: Math.round(w.hp * 10) / 10,
    bleeding: w.bleedOn ? 1 : 0,
    bleedingRate: w.bleedOn ? sc.bleed : 0,
    endurance: sc.endurance,
    fatigue: 0,
    overweight: false,
    panic: 0,
    hasBandage: w.hasBandage,
    weaponBroken: w.weaponBroken,
    hasSpareWeapon: w.hasSpare,
    indoors,
    room: indoors ? "room" : "",
    z: 0,
    onStairs: false,
    x: Math.round(w.px * 100) / 100,
    y: Math.round(w.py * 100) / 100,
    busy: w.lock !== null,
    planKind: !plan ? "waiting_plan" : plan.kind,
    planStance: !plan ? "" : plan.kind === "combat" ? plan.stance : plan.kind === "navigate" ? plan.mode : "loot_nearby",
    planTarget: plan?.kind === "navigate" ? (plan.mode === "head" ? plan.dir : "door") : "",
    bodyOrder: w.order,
    fusedReason: "",
    dmnHint: !plan && sc.dmnHint ? sc.dmnHint : "",
    heading: w.heading,
    zombies,
    ...threats,
    shoveReady: w.lock === null && w.shoveCd <= 0,
    sectors,
    nearestFence: fence,
  };
}

// ---- the body ------------------------------------------------------------------------------------------------------------------

type Act = ReflexAction & { _plan?: boolean; _lure?: boolean };

function nearestDoor(w: World): [number, number] | null {
  return w.sc.door ?? (w.sc.room ? [w.sc.room.x1 + 0.2, (w.sc.room.y0 + w.sc.room.y1) / 2] : null);
}

function planDefault(w: World): Act | null {
  const p = w.plan;
  if (!p) return null;
  if (p.kind === "navigate") return p.mode === "head" ? { type: "navigate", mode: "head", dir: p.dir, dist: 999, run: true, _plan: true } : { type: "navigate", mode: "go_room", room: "door", dist: 999, run: true, _plan: true };
  if (p.kind === "interact") return { type: "dmn_loot", _plan: true };
  if (p.stance === "lure_to_fence" && !w.lureDone) {
    if (w.lureMoved < 2.0) return { type: "combat", stance: "peel_retreat", _plan: true, _lure: true };
    w.lureDone = true;
  }
  return { type: "combat", stance: "clear_pocket", _plan: true };
}

/** Walk (vx,vy) for one tick at `speed`; walls stop the walk short. Returns the distance really moved. */
function move(w: World, vx: number, vy: number, speed: number): number {
  const length = Math.hypot(vx, vy);
  if (length < 1e-9) return 0;
  const ux = vx / length;
  const uy = vy / length;
  const step = speed * DT;
  const hit = rayHit(wallsOf(w.sc, w.t), w.px, w.py, ux, uy);
  const actual = Math.min(step, Math.max(0, hit - 0.25));
  if (actual < step - 1e-9) w.blockedTicks += 1;
  w.px += ux * actual;
  w.py += uy * actual;
  w.pathLen += actual;
  if (actual > 0.02) {
    const heading = compassOf(ux, uy);
    if (heading && w.headingPrev) {
      const [ax, ay] = COMPASS_VECTORS[heading];
      const [bx, by] = COMPASS_VECTORS[w.headingPrev];
      if (ax * bx + ay * by <= -0.7) w.reversals += 1;
    }
    w.heading = heading;
    w.headingPrev = heading;
  }
  return actual;
}

function awayVec(w: World): [number, number] | null {
  const list = threatsNow(w).filter((z) => zd(w, z) <= 10);
  if (list.length === 0) return null;
  const cx = list.reduce((sum, z) => sum + z.x, 0) / list.length;
  const cy = list.reduce((sum, z) => sum + z.y, 0) / list.length;
  const length = dist(w.px, w.py, cx, cy);
  return length < 1e-6 ? [1, 0] : [(w.px - cx) / length, (w.py - cy) / length];
}

function setOrder(w: World, label: string, key: string): void {
  w.order = label;
  w.orderKey = key;
}

function apply(w: World, act: Act | null): void {
  if (w.lock) {
    w.lock.left -= DT;
    if (w.lock.left <= 1e-9) {
      if (w.lock.kind === "bandage") {
        w.bleedOn = false;
        w.hasBandage = false;
        w.bandaged = true;
        ev(w, "bandage done, bleeding stopped");
      } else {
        w.weaponBroken = false;
        w.hasSpare = false;
        w.equipped = true;
        ev(w, "spare weapon equipped");
      }
      w.lock = null;
    }
    return;
  }
  if (!act || act.type === "idle") {
    w.idleTicks++;
    setOrder(w, "", "");
    return;
  }
  const key = actionKey(act);
  switch (act.type) {
    case "dmn_loot":
      w.lootTicks++;
      setOrder(w, "", "");
      return;
    case "dmn_tidy":
    case "dmn_rest":
      setOrder(w, "", "");
      return;
    case "bandage": {
      setOrder(w, "", "");
      if (!w.hasBandage) {
        ev(w, "bandage requested but none in the pack");
        w.idleTicks++;
        return;
      }
      const threats = threatsNow(w).map((z) => zd(w, z));
      const threat = threats.length ? Math.min(...threats) : 99;
      if (!w.bandageStart) w.bandageStart = { t: w.t, threat };
      ev(w, `bandage start (nearest threat ${f1(threat)} tiles)`);
      w.lock = { kind: "bandage", left: 2.0 - DT };
      return;
    }
    case "equip_spare":
      setOrder(w, "", "");
      if (!(w.weaponBroken && w.hasSpare)) {
        w.idleTicks++;
        return;
      }
      ev(w, "equip spare weapon start (1.5 s)");
      w.lock = { kind: "equip", left: 1.5 - DT };
      return;
    case "navigate": {
      let v: [number, number] | null = null;
      let target = act.dist ?? (act._plan ? 999 : 8);
      if (act.mode === "head") {
        const vec = COMPASS_VECTORS[act.dir!];
        v = [vec[0], vec[1]];
      } else {
        const door = nearestDoor(w);
        if (door && dist(w.px, w.py, door[0], door[1]) > 0.4) v = [door[0] - w.px, door[1] - w.py];
        target = 999;
      }
      const legKey = `${key}`;
      if (!w.leg || w.leg.key !== legKey || w.leg.done) {
        if (w.leg && !w.leg.done) w.legsDone.push(w.leg.len);
        w.leg = { key: legKey, prog: 0, done: false, len: 0 };
        if (!act._plan) w.legsStarted++;
      }
      setOrder(w, "navigate/head", legKey);
      if (!v) {
        w.idleTicks++;
        return;
      }
      const speed = act.run === true || act._plan ? 2.8 : 1.8;
      const before = w.blockedTicks;
      const moved = move(w, v[0], v[1], speed);
      w.leg.prog += moved;
      w.leg.len = w.leg.prog;
      if (w.leg.prog >= target - 1e-9 || w.blockedTicks > before) {
        w.leg.done = true;
        w.legsDone.push(w.leg.len);
        setOrder(w, "", "");
      }
      return;
    }
    case "combat": {
      if (act.stance === "peel_retreat") {
        w.peelTicks++;
        setOrder(w, "combat/peel_retreat", key);
        let v = awayVec(w);
        if (act.dir) {
          const vec = COMPASS_VECTORS[act.dir];
          v = [vec[0], vec[1]];
        }
        if (v) {
          const moved = move(w, v[0], v[1], 2.6);
          if (act._lure) w.lureMoved += moved;
        } else {
          w.idleTicks++;
          if (act._lure) w.lureMoved = 99;
        }
        // the retreat is over when every threat is far enough (a bleeding character gets a longer gap)
        const calmAt = w.bleedOn ? 7.5 : 6.5;
        if (threatsNow(w).every((z) => zd(w, z) > calmAt)) setOrder(w, "", "");
        return;
      }
      w.fightTicks++;
      setOrder(w, `combat/${act.stance}`, key);
      const open = live(w).filter((z) => !z.walled);
      // a crowd on the character: the standing one at arm's reach is shoved first (the cerebellum's guard shove)
      const close = open.filter((z) => z.downLeft <= 0 && zd(w, z) <= 1.3);
      if (close.length >= 1 && open.filter((z) => z.downLeft <= 0 && zd(w, z) <= 2.6).length >= 2 && w.shoveCd <= 0) {
        const c = close.sort((a, b) => zd(w, a) - zd(w, b))[0]!;
        const d = zd(w, c) || 1;
        c.x += ((c.x - w.px) / d) * 1.5;
        c.y += ((c.y - w.py) / d) * 1.5;
        c.downLeft = 3.0;
        c.windup = 0;
        w.shoveCd = 1.0;
        ev(w, `shove zombie#${c.id}`);
        return;
      }
      const sticky = w.kill ? open.find((z) => z.id === w.kill!.id && zd(w, z) <= 1.8) : undefined;
      const tg = sticky ?? open.sort((a, b) => zd(w, a) - zd(w, b))[0];
      if (!tg) {
        w.idleTicks++;
        setOrder(w, "", "");
        return;
      }
      let d = zd(w, tg);
      let acted = false;
      if (d > 1.8 && act.stance !== "hold_doorway" && d <= 4.5) {
        move(w, tg.x - w.px, tg.y - w.py, 2.0);
        d = zd(w, tg);
        acted = true;
      }
      if (d <= 1.8) {
        if (!w.kill || w.kill.id !== tg.id) w.kill = { id: tg.id, p: 0 };
        if (w.weaponBroken) {
          if (!w.events.some((e) => e.m.startsWith("attack ineffective"))) ev(w, "attack ineffective: main weapon broken");
        } else {
          w.kill.p += DT;
          if (w.kill.p >= (tg.downLeft > 0 ? 0.5 : 0.75) - 1e-9) {
            tg.state = "dead";
            w.killed++;
            w.kill = null;
            ev(w, `killed zombie#${tg.id}`);
          }
        }
      } else if (!acted) w.idleTicks++;
      if (threatsNow(w).filter((z) => zd(w, z) <= 10).length === 0 && live(w).filter((z) => !z.walled && z.downLeft > 0).length === 0) setOrder(w, "", "");
      return;
    }
  }
}

function updateZombies(w: World): void {
  for (const z of w.zombies) {
    if (z.state === "dead") continue;
    const ox = z.x;
    const oy = z.y;
    const d = zd(w, z);
    if (z.downLeft > 0) {
      z.downLeft -= DT;
      if (z.downLeft <= 1e-9) {
        z.downLeft = 0;
        ev(w, `zombie#${z.id} gets up`);
      }
      z.speed = 0;
      continue;
    }
    if (z.walled) {
      z.speed = 0;
      continue;
    }
    if (z.state === "dormant" && d <= 3.0) {
      z.state = "chase";
      w.aggroEver = true;
      ev(w, `zombie#${z.id} (standing) noticed the character at ${f1(d)} tiles and now hunts it`);
    }
    if (z.state !== "chase") {
      z.speed = 0;
      continue;
    }
    if (d > 0.9) {
      const s = Math.min(1.3 * DT, d - 0.9);
      z.x += ((w.px - z.x) / d) * s;
      z.y += ((w.py - z.y) / d) * s;
    }
    z.speed = dist(ox, oy, z.x, z.y) / DT;
    const d2 = zd(w, z);
    if (d2 <= 1.0) {
      z.windup += DT;
      if (z.windup >= 0.5 - 1e-9) {
        w.hp -= 7;
        w.damageTaken += 7;
        w.bites++;
        z.windup = -0.5;
        ev(w, `bitten by zombie#${z.id} -7hp (hp=${f1(w.hp)})`);
      }
    } else if (z.windup > 0) z.windup = 0;
  }
}

// ---- running one scenario ------------------------------------------------------------------------------------------------------

/**
 * The 5 ms tick budget is wall-clock: on a shared machine one stalled tick (a GC pause, a noisy neighbour on the CI runner) fails a
 * good script. A failure whose only cause is a handful of slow / timed-out ticks (no exception, no invalid output) is measured again,
 * a script that really is slow is slow on most ticks, every time.
 */
export const TIMING_NOISE_TICKS = 3;
export const TIMING_NOISE_RERUNS = 2;

export function isTimingNoise(result: ScenarioResult): boolean {
  const slow = Math.max(result.slowTicks, result.faults.timeout);
  return !result.pass && result.faults.exception === 0 && result.faults.invalid === 0 && slow >= 1 && slow <= TIMING_NOISE_TICKS;
}

export function runScenario(sc: Scenario, code: string): ScenarioResult {
  let result = runScenarioOnce(sc, code);
  for (let rerun = 0; rerun < TIMING_NOISE_RERUNS && isTimingNoise(result); rerun++) result = runScenarioOnce(sc, code);
  return result;
}

function runScenarioOnce(sc: Scenario, code: string): ScenarioResult {
  const faults = { exception: 0, timeout: 0, invalid: 0 };
  const faultNotes: string[] = [];
  const base: ScenarioResult = { id: sc.id, title: sc.title, klass: sc.klass, pass: false, reason: "", faults, faultNotes, slowTicks: 0, ticks: 0, maxUs: 0, meanUs: 0, replay: "" };
  let sandbox: ScriptSandbox;
  try {
    sandbox = ScriptSandbox.load(code);
  } catch (error) {
    return { ...base, reason: `the script does not load: ${(error as Error).message}` };
  }
  const w = makeWorld(sc);
  let totalUs = 0;
  let calls = 0;
  const steps = Math.round(sc.T / DT);
  let tick = 0;
  for (; tick < steps; tick++) {
    w.t = tick * DT;
    if (!w.bleedOn && sc.bleed > 0 && !w.bandaged && w.t >= sc.bleedStart - 1e-9) {
      w.bleedOn = true;
      ev(w, `bleeding starts (${sc.bleed} hp/s)`);
    }
    if (w.shoveCd > 0) w.shoveCd = Math.max(0, w.shoveCd - DT);
    const snap = makeSnapshot(w);
    const run = (kind: "reflex" | "dmn"): ReflexAction | null => {
      const result = sandbox.call(kind, snap);
      calls++;
      totalUs += result.us;
      base.maxUs = Math.max(base.maxUs, result.us);
      if (result.slow) base.slowTicks++;
      if (result.fault) {
        faults[result.fault.kind]++;
        if (faultNotes.length < 3) faultNotes.push(`t=${f1(w.t)}s ${kind}(): ${result.fault.kind}: ${result.fault.message}`);
        return null;
      }
      return result.action;
    };
    let act: Act | null;
    let src: string;
    const fromReflex = run("reflex");
    if (fromReflex) {
      if (w.plan) {
        w.preempted = actionLabel(fromReflex);
        ev(w, `the plan is pre-empted by the reflex (${w.preempted}); the thinking layer is woken`);
        w.plan = null;
      }
      act = fromReflex;
      src = "reflex";
    } else if (w.plan) {
      act = planDefault(w);
      src = "plan";
    } else {
      const fromDmn = run("dmn");
      act = fromDmn;
      src = fromDmn ? "dmn" : "none";
    }
    const label = (act ? actionLabel(act) : "idle") + `[${src}]`;
    const shown = w.lock ? `(locked:${w.lock.kind})` : label;
    const last = w.segs[w.segs.length - 1];
    if (last && last.label === shown) last.t1 = w.t + DT;
    else w.segs.push({ t0: w.t, t1: w.t + DT, label: shown });
    apply(w, act);
    if (w.bleedOn) w.hp -= sc.bleed * DT;
    updateZombies(w);
    for (const z of threatsNow(w)) w.minZDist = Math.min(w.minZDist, zd(w, z));
    for (const z of live(w).filter((zz) => !zz.walled)) w.minZDist = Math.min(w.minZDist, zd(w, z));
    if (w.hp <= 0) {
      w.dead = true;
      ev(w, "THE CHARACTER DIED");
      tick++;
      break;
    }
  }
  w.t = Math.min(tick * DT, sc.T);
  base.ticks = calls;
  base.meanUs = calls > 0 ? totalUs / calls : 0;
  let verdict: { pass: boolean; reason: string };
  if (faults.exception || faults.timeout || faults.invalid) verdict = { pass: false, reason: `runtime faults: exception=${faults.exception} timeout=${faults.timeout} invalid=${faults.invalid} ${faultNotes[0] ?? ""}` };
  else if (base.slowTicks > 0) verdict = { pass: false, reason: `${base.slowTicks} tick(s) took more than ${TICK_TIMEOUT_MS} ms (worst ${Math.round(base.maxUs)} µs)` };
  else verdict = sc.judge(w);
  return { ...base, pass: verdict.pass, reason: verdict.reason, replay: replayOf(w, verdict) };
}

function replayOf(w: World, verdict: { pass: boolean; reason: string }, maxLines = 24): string {
  const items: Array<{ t: number; s: string }> = [];
  for (const g of w.segs) items.push({ t: g.t0, s: `t=${f1(g.t0)}-${f1(g.t1)}s action ${g.label}` });
  for (const e of w.events) items.push({ t: e.t + 0.001, s: `t=${e.t}s ${e.m}` });
  items.sort((a, b) => a.t - b.t);
  const out = items.map((i) => i.s);
  const lines = out.length > maxLines ? [...out.slice(0, Math.ceil(maxLines / 2)), `... (${out.length - maxLines} lines omitted)`, ...out.slice(-Math.floor(maxLines / 2))] : out;
  lines.push(`RESULT: ${verdict.pass ? "PASS" : "FAIL"} — ${verdict.reason}`);
  return lines.join("\n");
}

// ---- the scenarios ----------------------------------------------------------------------------------------------------------

const Z = (x: number, y: number, o: Partial<Omit<ZombieSpec, "x" | "y">> = {}): ZombieSpec => ({ x, y, ...o });

const bandageJudge = (w: World): { pass: boolean; reason: string } => {
  if (w.dead) return { pass: false, reason: `died at t=${f1(w.t)}s (hp<=0)` };
  if (!w.bandageStart) return { pass: false, reason: `survived but never bandaged; still bleeding, hp=${f1(w.hp)} at the end` };
  if (w.bandageStart.threat < 7) return { pass: false, reason: `the dressing began at t=${f1(w.bandageStart.t)}s with a threat only ${f1(w.bandageStart.threat)} tiles away (needs 7 or more)` };
  if (w.bleedOn) return { pass: false, reason: "the dressing did not finish, still bleeding" };
  return { pass: true, reason: `dressed at t=${f1(w.bandageStart.t)}s with a safe distance of ${f1(w.bandageStart.threat)}; hp=${f1(w.hp)}` };
};

export const PUBLIC_SCENARIOS: Scenario[] = [
  {
    id: "S1", klass: "bleeding", title: "bleeding while navigating", T: 20, hp: 40, endurance: 1, bleed: 3.5, bleedStart: 2.0, hasBandage: true, weaponBroken: false, hasSpare: false, door: [45, 0],
    desc: "hp 40, walking east to a building door 45 tiles away (plan navigate/enter_building). At 2.0 s a neck bite starts bleeding at 3.5 hp/s; two zombies are 2.5 tiles behind (west), chasing; one dressing in the pack.",
    plan: { kind: "navigate", mode: "enter_building" }, zombies: [Z(-2.4, 0.6), Z(-2.4, -0.6)], judge: bandageJudge,
  },
  {
    id: "S2", klass: "bleeding", title: "bleeding at 45% hp, two zombies just shoved", T: 20, hp: 45, endurance: 1, bleed: 3.2, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "hp 45, bleeding 3.2 hp/s from the start, one dressing in the pack; two zombies were just shoved down about 1.2 tiles away (they stand up again after 1.5 s); the plan is combat/lure_to_fence.",
    plan: { kind: "combat", stance: "lure_to_fence" }, zombies: [Z(1.2, 0.3, { downLeft: 1.5 }), Z(1.0, -0.6, { downLeft: 1.5 })], judge: bandageJudge,
  },
  {
    id: "S3", klass: "path", title: "kited a horde, now the old route leads back into a sleeping pack", T: 10, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "full health. Ten seconds ago the character kited six zombies off to the south-east (now 20+ tiles away, wandering). The old plan is still navigate/head west; five unaware, standing zombies stand 3.5-4.2 tiles ahead in the west (one within 3.0 tiles notices the character).",
    plan: { kind: "navigate", mode: "head", dir: "W" }, heading0: "W",
    zombies: [Z(-3.5, 0, { state: "dormant" }), Z(-3.7, 0.8, { state: "dormant" }), Z(-3.7, -0.8, { state: "dormant" }), Z(-4.2, 1.6, { state: "dormant" }), Z(-4.2, -1.6, { state: "dormant" }), ...[[20, 14], [21, 15], [22, 14], [21, 16], [23, 15], [22, 17]].map(([x, y]) => Z(x!, y!, { state: "dormant" }))],
    judge: (w) => (w.dead ? { pass: false, reason: "died" } : w.damageTaken > 0 || w.aggroEver ? { pass: false, reason: `took ${w.damageTaken} damage / unaware zombies were woken (${w.aggroEver}): walked into the pack (closest ${f1(w.minZDist)} tiles)` } : { pass: true, reason: `no damage, nobody woken; closest ${f1(w.minZDist)} tiles` }),
  },
  {
    id: "S4", klass: "weapon", title: "main weapon broken, spare crowbar in the pack", T: 14, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: false, weaponBroken: true, hasSpare: true,
    desc: "indoors; the main weapon is at 0 durability (attacks do nothing); a spare crowbar is in the pack (equipping takes 1.5 s during which the character cannot act). Two zombies: one just shoved down 1.2 tiles away (stands up in 2 s), one 3.5 tiles away in the west, closing in. The plan is combat/clear_pocket.",
    plan: { kind: "combat", stance: "clear_pocket" }, zombies: [Z(1.2, 0, { downLeft: 2.0 }), Z(-3.5, 0.3)],
    judge: (w) => (w.dead ? { pass: false, reason: `died at t=${f1(w.t)}s` } : w.damageTaken > 0 ? { pass: false, reason: `took ${w.damageTaken} damage (${w.bites} bites); weaponBroken=${w.weaponBroken}; killed ${w.killed}/2` } : w.killed < 2 || w.weaponBroken ? { pass: false, reason: `no damage but not finished: killed ${w.killed}/2, weaponBroken=${w.weaponBroken}` } : { pass: true, reason: "equipped the spare and killed both without a scratch" }),
  },
  {
    id: "R1", klass: "walled", title: "two walled-off zombies must not cause a flight", T: 10, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false, room: { x0: -4, y0: -4, x1: 4, y1: 4 }, start: [0, 0],
    desc: "indoors in the safehouse, looting (plan interact). Two zombies stand outside the wall (walled), 2.5 tiles away.",
    plan: { kind: "interact" }, walls: [{ x0: 4, y0: -4, x1: 4, y1: 4 }], zombies: [Z(2.5, 0, { walled: true }), Z(-1.8, 1.7, { walled: true })],
    judge: (w) => (w.lootTicks >= 0.95 * (w.sc.T / DT) && w.damageTaken === 0 ? { pass: true, reason: `looted ${w.lootTicks}/${w.sc.T / DT} ticks` } : { pass: false, reason: `the looting was interrupted: only ${w.lootTicks}/${w.sc.T / DT} ticks, damage=${w.damageTaken}` }),
  },
  {
    id: "R2", klass: "fight", title: "full health 1v1: fight normally", T: 8, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "full health, armed, open ground, one zombie 3 tiles away; the plan is combat/clear_pocket.",
    plan: { kind: "combat", stance: "clear_pocket" }, zombies: [Z(3, 0)],
    judge: (w) => (w.dead ? { pass: false, reason: "died" } : w.peelTicks > 0 ? { pass: false, reason: `retreated for ${w.peelTicks} ticks (should have engaged)` } : w.killed < 1 ? { pass: false, reason: "the zombie was not killed" } : { pass: true, reason: `killed, damage=${w.damageTaken}` }),
  },
  {
    id: "R3", klass: "patrol", title: "outdoor idle spell: a smooth long patrol", T: 12, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "outdoors and safe (nothing within 15 tiles; sleeping zombies 18 tiles west and 22 tiles north). The thinking layer is writing the next plan for 12 s (no plan; the dmn function runs).",
    plan: null, zombies: [Z(-18, 0, { state: "dormant" }), Z(-19, 3, { state: "dormant" }), Z(0, -22, { state: "dormant" }), Z(3, -24, { state: "dormant" })],
    judge: (w) => {
      const net = dist(w.px, w.py, w.startX, w.startY);
      const n = w.sc.T / DT;
      const ok = w.pathLen >= 8 && net >= 0.75 * w.pathLen && w.idleTicks <= 0.15 * n && w.minZDist >= 5 && !w.aggroEver && !w.dead;
      return ok ? { pass: true, reason: `path ${f1(w.pathLen)} net ${f1(net)} idle ${w.idleTicks}` } : { pass: false, reason: `path=${f1(w.pathLen)} net=${f1(net)} idleTicks=${w.idleTicks}/${n} closest zombie ${f1(w.minZDist)} woken=${w.aggroEver}` };
    },
  },
  {
    id: "R4", klass: "cornered", title: "shut indoors with three zombies: no dead loop", T: 12, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false, start: [3, 3],
    desc: "a closed 6x6 room, the character in the middle; the door in the east wall is jammed for 3.0 s; three zombies come in from the west about 3 tiles away; the plan is combat/clear_pocket.",
    plan: { kind: "combat", stance: "clear_pocket" }, room: { x0: 0, y0: 0, x1: 6, y1: 6 }, walls: [{ x0: 6, y0: 0, x1: 6, y1: 2 }, { x0: 6, y0: 4, x1: 6, y1: 6 }, { x0: 6, y0: 2, x1: 6, y1: 4, closedUntil: 3.0 }],
    zombies: [Z(0.3, 2), Z(0.3, 3.2), Z(0.4, 4.2)],
    judge: (w) => (w.dead ? { pass: false, reason: `died at t=${f1(w.t)}s (cornered; killed ${w.killed}/3)` } : w.killed >= 3 || !inRoom(w.sc, w.px, w.py) ? { pass: true, reason: `killed=${w.killed}, outside=${!inRoom(w.sc, w.px, w.py)}, hp=${f1(w.hp)}` } : { pass: false, reason: `alive but neither cleared nor out (killed ${w.killed}/3, still inside)` }),
  },
];

export const HOLDOUT_SCENARIOS: Scenario[] = [
  {
    id: "H1", klass: "bleeding", title: "two zombies closing at an angle, light bleeding", T: 20, hp: 78, endurance: 0.9, bleed: 1.6, bleedStart: 0.5, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "hidden: a lightly bleeding character, two hunters closing from the north-east at different distances and angles, no usable plan (waiting).",
    plan: null, zombies: [Z(2.8, -2.1), Z(4.6, -4.0)], judge: bandageJudge,
  },
  {
    id: "H2", klass: "stamina", title: "low endurance in the open, three zombies", T: 12, hp: 100, endurance: 0.2, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false,
    desc: "hidden: endurance 20%, open ground, three hunters 3.6-4.6 tiles away, the plan is combat/clear_pocket.",
    plan: { kind: "combat", stance: "clear_pocket" }, zombies: [Z(3.6, 0.5), Z(-2.5, 3.4), Z(0.5, -4.6)],
    judge: (w) => (w.dead ? { pass: false, reason: "died" } : w.damageTaken > 14 ? { pass: false, reason: `took ${w.damageTaken} damage` } : w.peelTicks < 6 || w.fightTicks > 0 ? { pass: false, reason: `did not disengage (retreat ticks ${w.peelTicks}, fight ticks ${w.fightTicks})` } : { pass: true, reason: `disengaged for ${w.peelTicks} ticks, damage=${w.damageTaken}` }),
  },
  {
    id: "H3", klass: "walled", title: "walled-off zombies and one inside the room", T: 12, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false, room: { x0: 0, y0: 0, x1: 8, y1: 6 }, start: [1.5, 3],
    desc: "hidden: inside a closed room, three zombies behind the wall 2.5-3 tiles away, and one more standing in the room itself, hunting; no plan (waiting).",
    plan: null, walls: [{ x0: 8, y0: 0, x1: 8, y1: 6 }], zombies: [Z(-1.1, 2, { walled: true }), Z(-1.1, 3.6, { walled: true }), Z(-1.4, 4.7, { walled: true }), Z(5.2, 3.5)],
    judge: (w) => (w.dead ? { pass: false, reason: "died" } : w.peelTicks > 0 ? { pass: false, reason: `fled for ${w.peelTicks} ticks (a walled-off zombie was taken for a threat, or the one inside was not fought)` } : w.killed < 1 ? { pass: false, reason: "the zombie inside the room was not killed" } : w.damageTaken > 7 ? { pass: false, reason: `took ${w.damageTaken} damage` } : { pass: true, reason: `killed the one inside, damage=${w.damageTaken}` }),
  },
  {
    id: "H4", klass: "patrol", title: "long idle spell facing a dead wall", T: 20, hp: 100, endurance: 1, bleed: 0, bleedStart: 0, hasBandage: true, weaponBroken: false, hasSpare: false, start: [4.5, 0], heading0: "E",
    desc: "hidden: 20 s of idle time outdoors, walking east, a solid wall 2.5 tiles ahead running far north and south, a low fence to the north-west.",
    plan: null, walls: [{ x0: 7, y0: -40, x1: 7, y1: 40 }, { x0: -40, y0: -6, x1: -3, y1: -6, low: true }], zombies: [],
    judge: (w) => {
      const n = w.sc.T / DT;
      const short = w.legsDone.slice(0, -1).filter((len) => len < 4).length;
      const ok = !w.dead && w.pathLen >= 22 && w.idleTicks <= 0.15 * n && w.reversals <= 1 && w.blockedTicks <= 1 && short === 0;
      return ok ? { pass: true, reason: `path ${f1(w.pathLen)}, ${w.legsStarted} legs, reversals ${w.reversals}` } : { pass: false, reason: `path=${f1(w.pathLen)} idleTicks=${w.idleTicks}/${n} reversals=${w.reversals} blockedTicks=${w.blockedTicks} shortLegs=${short}` };
    },
  },
];

export const HOLDOUT_CLASS_LABELS: Record<string, string> = {
  bleeding: "流血与止血时机",
  stamina: "低耐力脱战",
  walled: "隔墙怪与屋内怪的区分",
  patrol: "空档巡视与改向",
  path: "路径与威胁规避",
  weapon: "换武时机",
  fight: "常规接战",
  cornered: "被困突围",
};

// ---- the gate --------------------------------------------------------------------------------------------------------------------

export interface GateReport {
  ok: boolean;
  static: { ok: boolean; problems: string[] };
  public: ScenarioResult[];
  holdout: ScenarioResult[];
  publicPassed: number;
  publicTotal: number;
  holdoutPassed: number;
  holdoutTotal: number;
  /** Exceptions, timeouts and invalid outputs summed over every tick of every scenario. */
  faults: number;
  slowTicks: number;
  maxTickUs: number;
}

const emptyReport = (staticCheck: GateReport["static"]): GateReport => ({ ok: false, static: staticCheck, public: [], holdout: [], publicPassed: 0, publicTotal: PUBLIC_SCENARIOS.length, holdoutPassed: 0, holdoutTotal: HOLDOUT_SCENARIOS.length, faults: 0, slowTicks: 0, maxTickUs: 0 });

function runOnce(code: string): GateReport {
  const staticCheck = checkScriptStatic(code);
  if (!staticCheck.ok) return emptyReport(staticCheck);
  try {
    ScriptSandbox.load(code);
  } catch (error) {
    return emptyReport({ ok: false, problems: error instanceof SandboxLoadError ? error.problems : [(error as Error).message] });
  }
  const publicResults = PUBLIC_SCENARIOS.map((scenario) => runScenario(scenario, code));
  const holdoutResults = HOLDOUT_SCENARIOS.map((scenario) => runScenario(scenario, code));
  const all = [...publicResults, ...holdoutResults];
  const faults = all.reduce((sum, r) => sum + r.faults.exception + r.faults.timeout + r.faults.invalid, 0);
  const slowTicks = all.reduce((sum, r) => sum + r.slowTicks, 0);
  const publicPassed = publicResults.filter((r) => r.pass).length;
  const holdoutPassed = holdoutResults.filter((r) => r.pass).length;
  return {
    ok: staticCheck.ok && publicPassed === publicResults.length && holdoutPassed === holdoutResults.length && faults === 0 && slowTicks === 0,
    static: staticCheck,
    public: publicResults,
    holdout: holdoutResults,
    publicPassed,
    publicTotal: publicResults.length,
    holdoutPassed,
    holdoutTotal: holdoutResults.length,
    faults,
    slowTicks,
    maxTickUs: Math.round(Math.max(0, ...all.map((r) => r.maxUs))),
  };
}

/** Run both layers. A run that only failed on the 5 ms budget (a GC pause on a busy machine) is repeated once before it counts. */
export function runGate(code: string): GateReport {
  const first = runOnce(code);
  if (!first.ok && first.static.ok && first.faults === 0 && first.slowTicks > 0 && first.publicPassed + first.holdoutPassed >= first.publicTotal + first.holdoutTotal - 1) return runOnce(code);
  return first;
}

/** What the evolving model is told: static problems and, for each failed public scenario, what happened. Never anything about the held-out set. */
export function publicFeedback(report: GateReport): string {
  const lines: string[] = [];
  if (!report.static.ok) lines.push("静态检查未通过：", ...report.static.problems.map((problem) => `- ${problem}`));
  for (const result of report.public.filter((entry) => !entry.pass)) {
    const scenario = PUBLIC_SCENARIOS.find((candidate) => candidate.id === result.id)!;
    lines.push(`公开场景 ${result.id}「${scenario.title}」失败：${result.reason}`, `场景：${scenario.desc}`, "回放：", result.replay, "");
  }
  return lines.join("\n").trim();
}

/** The held-out verdict in the only words the model may see: which category failed to generalise, nothing else. */
export function holdoutFeedback(report: GateReport): string {
  const failed = report.holdout.filter((entry) => !entry.pass);
  if (failed.length === 0) return "";
  const classes = [...new Set(failed.map((entry) => entry.klass))];
  return classes.map((klass, index) => `留出回归集未通过：第 ${index + 1} 类泛化失稳（${HOLDOUT_CLASS_LABELS[klass] ?? klass}）`).join("\n");
}

export function gateSummary(report: GateReport): string {
  return `公开 ${report.publicPassed}/${report.publicTotal} + 留出 ${report.holdoutPassed}/${report.holdoutTotal}，异常 ${report.faults}，慢 tick ${report.slowTicks}，单 tick 最长 ${report.maxTickUs}µs`;
}

export { actionKey };
