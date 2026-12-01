import { BridgeError } from "../src/bridge-client";
import type {
  Compass,
  CtlCombatStats,
  CtlEvent,
  CtlIntentReply,
  CtlIntentRequest,
  CtlIntentView,
  CtlNavigatorState,
  CtlState,
  DebugPerfReply,
  FenceEntry,
  FencesReply,
  PlayerState,
  SectorEntry,
  SectorsReply,
  TopologyReply,
  ZombieSighting,
} from "../src/bridge-types";

const COMBAT_STANCES = ["clear_pocket", "lure_to_fence", "hold_doorway", "peel_retreat"];
const NAV_STANCES = ["enter_building", "go_room", "approach", "head", "goto"];
const COMPASS: Compass[] = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
/** Heading in degrees as the bridge reads it: 0 = east, clockwise on the map, N = -y. */
const HEADING: Record<string, number> = { E: 0, SE: 45, S: 90, SW: 135, W: 180, NW: 225, N: 270, NE: 315 };

/** What the fake world offers the simulated cerebellum (implemented by FakeBridge). */
export interface CerebellumWorld {
  player: PlayerState;
  buildingEntrances(buildingDefId: string): { usable: number; windows: number; centerX: number; centerY: number } | null;
  cancelTimedActions(): void;
  setZombieList(zombies: ZombieSighting[]): void;
  killedOne(): void;
  refreshDistances(): void;
  bump(): void;
}

export interface NavPlan {
  status: "arrived" | "failed";
  reason: string;
  /** How long the walk takes before the result shows. */
  ms?: number;
  /** What the walk changes in the world (default: the character stands at the goal). */
  effect?: () => void;
}

/**
 * In-memory stand-in for the bridge's 60 Hz cerebellum (bridge 0.7.0): the same endpoint semantics — an immutable order held by a
 * lease, `same shape = renewal`, the hand given back with a reason (`nav_arrived`, `nav_failed`, `peeled`, `fuse_cleared`,
 * `lease_expired`, `release_requested`), fuses emitted as state, the legacy action queue cancelled when an order is adopted —
 * driven by short real timers so the executor runs unmodified. The numbers are tiny on purpose (tests wait milliseconds).
 */
export class FakeCerebellum {
  intent: CtlIntentView | null = null;
  private incoming: CtlIntentView | null = null;
  private leaseUntil = 0;
  private seqCounter = 0;
  private frame = 1000;
  private lastRelease = { reason: "", frame: 0, atMs: 0 };
  private events: CtlEvent[] = [];
  private eventSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private navTimer: ReturnType<typeof setTimeout> | null = null;
  private adoptTimer: ReturnType<typeof setTimeout> | null = null;
  private navigator: CtlNavigatorState = { moveId: 0, verb: "", status: "idle", reason: "" };
  private combat: CtlCombatStats = FakeCerebellum.freshCombat("clear_pocket");
  private bleedingAtStart = 0;
  private fuseAt = 0;
  private lastKillAt = 0;
  private peelAt = 0;
  private moveCounter = 0;

  /** Every order body posted (renewals included), in order, as the bridge received it. */
  posts: CtlIntentRequest[] = [];
  /** Every `/ctl/release` reason asked for. */
  releases: string[] = [];
  /** Every order that was really adopted (a renewal is not one). */
  adopted: CtlIntentView[] = [];
  /** The hand is refused: the component faulted earlier (409). */
  faulted = false;
  /** The order sits unadopted this long (a game that is not running frames). */
  adoptDelayMs = 0;
  navMs = 20;
  killMs = 20;
  peelMs = 40;
  fuseClearMs = 80;
  /** Fuses on their own: empty stamina, a new bleeding wound, more standing zombies near than `maxEngaged`. */
  autoFuse = true;
  /** Zombies a peel leaves behind (out of sight) instead of keeping on the character's heels. */
  peelLeavesZombies = true;
  /** How far behind the character the zombies that keep up stand after a peel (peelLeavesZombies = false). */
  keepUpDistance = 1.5;
  /** A fuse flag that stays set on the combat state of a peel order (the real bridge clears `fused` only when the next order is configured). */
  stickyFuse: string | null = null;
  /** Per-order override of the walk's result; null = it arrives. */
  navPlan: ((intent: CtlIntentView) => NavPlan | null) | null = null;
  /** Buildings with no way in: `enter_building` answers `no_entrance`. */
  noEntrance = new Set<string>();
  /** `go_room` ends on this floor for a room named here (a building of several floors; the real navigator walks the stairs). */
  roomFloors: Record<string, number> = {};
  /** The bridge is a 0.6.2 one: `/ctl/*`, `/topology`, `/sectors`, `/fences` answer 404. */
  missing = false;

  topologyData: Partial<TopologyReply> | null = null;
  sectorData: SectorEntry[] | null = null;
  fenceData: FenceEntry[] = [];

  constructor(private readonly world: CerebellumWorld) {}

  private static freshCombat(stance: string): CtlCombatStats {
    return { stance, phase: 0, phaseName: "idle", fused: false, fuseReason: "", swings: 0, shoves: 0, chops: 0, stomps: 0, hitsObserved: 0 };
  }

  private http(endpoint: string, code: string, status = 409): never {
    throw new BridgeError("http", endpoint, code, status, code);
  }

  private gone(endpoint: string): void {
    if (this.missing) this.http(endpoint, "not_found", 404);
  }

  private everyEvent: string[] = [];

  /** The type of every event the cerebellum has emitted so far (the state only carries the last 24). */
  eventTypes(): string[] {
    return [...this.everyEvent];
  }

  private event(type: string, text: string): void {
    this.eventSeq += 1;
    this.everyEvent.push(type === "release" ? text : type);
    this.events.push({ seq: this.eventSeq, frame: this.frame, atMs: Date.now(), type, text });
    if (this.events.length > 24) this.events.shift();
  }

  // ---- /ctl/intent, /ctl/release, /ctl/state -------------------------------------------------------------------------

  async ctlIntent(request: CtlIntentRequest): Promise<CtlIntentReply> {
    this.gone("/ctl/intent");
    this.posts.push(structuredClone(request));
    const kind = request.kind;
    let stance = request.stance ?? "";
    if (kind === "combat") {
      if (stance === "") stance = "clear_pocket";
      if (!COMBAT_STANCES.includes(stance)) this.http("/ctl/intent", "bad_request", 400);
    } else if (kind === "navigate") {
      if (!NAV_STANCES.includes(stance)) this.http("/ctl/intent", "bad_request", 400);
    } else if (kind === "idle") stance = "";
    else this.http("/ctl/intent", "bad_request", 400);
    if (this.faulted) this.http("/ctl/intent", "cerebellum_faulted", 409);
    const ttlMs = Math.max(100, Math.min(600_000, request.ttlMs ?? (kind === "navigate" ? 8_000 : 400)));
    const view: CtlIntentView = { seq: ++this.seqCounter, kind, stance, anchor: structuredClone(request.anchor ?? {}), params: structuredClone(request.params ?? {}), ttlMs };
    const same = (other: CtlIntentView | null): boolean => other !== null && other.kind === view.kind && other.stance === view.stance && JSON.stringify(other.anchor) === JSON.stringify(view.anchor) && JSON.stringify(other.params) === JSON.stringify(view.params);
    if (this.incoming && same(this.incoming)) {
      this.incoming = { ...this.incoming, seq: view.seq, ttlMs };
    } else if (!this.incoming && same(this.intent)) {
      // a renewal: the lease is extended and the running state machine is kept
      this.leaseUntil = Date.now() + ttlMs;
    } else {
      this.incoming = view;
      if (this.adoptTimer) clearTimeout(this.adoptTimer);
      this.adoptTimer = setTimeout(() => this.adoptIncoming(), this.adoptDelayMs);
    }
    return { ok: true, accepted: true, seq: view.seq, kind, stance, ttlMs, note: "adopted on the next rendered frame; GET /ctl/state for the result" };
  }

  async ctlRelease(reason = "release_requested"): Promise<CtlState> {
    this.gone("/ctl/release");
    this.releases.push(reason);
    this.incoming = null;
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    if (this.intent) this.releaseHand(reason || "release_requested");
    return this.stateNow();
  }

  async ctlState(): Promise<CtlState> {
    this.gone("/ctl/state");
    return this.stateNow();
  }

  // ---- the hand ------------------------------------------------------------------------------------------------------

  private adoptIncoming(): void {
    const view = this.incoming;
    this.incoming = null;
    if (!view) return;
    // adopting an order stops what the game's own action queue was doing (the bridge's legacy stopper)
    this.world.cancelTimedActions();
    this.intent = view;
    this.adopted.push(structuredClone(view));
    this.leaseUntil = Date.now() + view.ttlMs;
    this.event("intent", `${view.kind}/${view.stance} ttl ${view.ttlMs} ms`);
    if (view.kind === "combat") {
      this.combat = FakeCerebellum.freshCombat(view.stance);
      this.bleedingAtStart = this.world.player.injuries.filter((injury) => injury.bleeding).length;
      this.peelAt = Date.now() + this.peelMs;
      this.fuseAt = 0;
    } else if (view.kind === "navigate") this.beginNav(view);
    if (!this.timer) this.timer = setInterval(() => this.step(), 6);
  }

  private beginNav(view: CtlIntentView): void {
    this.moveCounter += 1;
    this.navigator = { moveId: this.moveCounter, verb: view.stance, status: "planning", reason: "begin" };
    let plan = this.navPlan?.(view) ?? null;
    if (!plan) plan = this.defaultNav(view);
    if (plan.status === "failed" && (plan.ms ?? 0) === 0) {
      this.navigator = { ...this.navigator, status: "failed", reason: plan.reason };
      this.releaseHand("nav_failed");
      return;
    }
    this.navigator = { ...this.navigator, status: "moving", reason: "" };
    this.navTimer = setTimeout(() => {
      if (this.intent !== view) return;
      // what the walk changed is in the world when it ends, whichever way it ends (a walk stopped by a guard has moved the character too)
      plan.effect?.();
      if (plan.status === "arrived") {
        this.world.refreshDistances();
        this.world.bump();
      }
      this.navigator = { ...this.navigator, status: plan.status, reason: plan.reason, distanceRemaining: 0 };
      this.releaseHand(plan.status === "arrived" ? "nav_arrived" : "nav_failed");
    }, plan.ms ?? this.navMs);
  }

  /** The default walk: it arrives, and the character stands where the order said (a building is entered, a head moves along its heading). */
  private defaultNav(view: CtlIntentView): NavPlan {
    const player = this.world.player;
    const a = view.anchor as Record<string, unknown>;
    const p = view.params as Record<string, unknown>;
    const goto = (x: number, y: number, extra: () => void = () => undefined): NavPlan => ({ status: "arrived", reason: "reached", effect: () => { player.x = x; player.y = y; if (typeof a.z === "number") player.z = a.z; extra(); } });
    switch (view.stance) {
      case "enter_building": {
        const id = String(a.buildingDefId ?? "");
        const building = this.world.buildingEntrances(id);
        if (!building) return { status: "failed", reason: "no_building" };
        if (this.noEntrance.has(id) || (building.usable === 0 && !(p.allowWindow === true && building.windows > 0))) return { status: "failed", reason: "no_entrance" };
        return { status: "arrived", reason: "entered_building", effect: () => { player.x = building.centerX; player.y = building.centerY; player.isOutside = false; player.buildingDefId = id; } };
      }
      case "go_room":
        return { status: "arrived", reason: "reached", effect: () => { player.roomName = String(a.roomName ?? player.roomName); const floor = this.roomFloors[String(a.roomName ?? "")]; if (floor !== undefined) player.z = floor; } };
      case "head": {
        const dir = String(a.dir ?? "N");
        const dist = Number(a.dist ?? 6);
        const rad = ((HEADING[dir] ?? 270) * Math.PI) / 180;
        return goto(player.x + Math.cos(rad) * dist, player.y + Math.sin(rad) * dist);
      }
      default:
        return goto(Number(a.x ?? player.x), Number(a.y ?? player.y));
    }
  }

  private releaseHand(reason: string): void {
    if (this.navTimer) clearTimeout(this.navTimer);
    this.navTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.frame += 1;
    this.lastRelease = { reason, frame: this.frame, atMs: Date.now() };
    this.event("release", reason);
    this.intent = null;
  }

  /**
   * What `/state.nearestZombies` shows the cerebellum: the pocket of the character's own floor within 12 tiles, minus the zombies a
   * wall or a shut door shuts out (the real bridge leaves those out of the pocket and counts them as `pocket.walled`).
   */
  private pocket(): ZombieSighting[] {
    const player = this.world.player;
    return player.nearestZombies.filter((zombie) => zombie.floor === player.z && zombie.distance <= 12 && !this.shutOut(zombie));
  }

  private shutOut(zombie: ZombieSighting): boolean {
    return this.world.player.isOutside === false && zombie.visible === false && zombie.sameBuilding === false;
  }

  /** Standing and either close or coming for the character (the bridge's `Threats.live`: close, vaulting or closing in). */
  private live(zombie: ZombieSighting): boolean {
    return zombie.knockedDown !== true && (zombie.distance <= 2.2 || zombie.targetsPlayer === true);
  }

  private step(): void {
    const intent = this.intent;
    if (!intent) return;
    const now = Date.now();
    if (now > this.leaseUntil) {
      this.releaseHand("lease_expired");
      return;
    }
    if (intent.kind !== "combat") return;
    const player = this.world.player;
    const params = intent.params as Record<string, unknown>;
    const pocket = this.pocket();
    const standing = pocket.filter((zombie) => zombie.knockedDown !== true);
    if (this.autoFuse && !this.combat.fused && intent.stance !== "peel_retreat") {
      const floor = Number(params.staminaFloor ?? 0.15);
      const maxEngaged = Number(params.maxEngaged ?? 3);
      const bleeding = player.injuries.filter((injury) => injury.bleeding).length;
      const near = standing.filter((zombie) => zombie.distance < 5).length;
      if (player.endurance < floor && standing.length > 0) this.fuse("stamina");
      else if (bleeding > this.bleedingAtStart) this.fuse("bleeding");
      else if (near > maxEngaged) this.fuse(`too_many:${near}`);
    }
    if (this.combat.fused && intent.stance !== "peel_retreat") {
      if (now - this.fuseAt >= this.fuseClearMs) {
        this.event("fuse_cleared", `${this.combat.fuseReason}: no standing zombie within 8 tiles for 2 s`);
        this.releaseHand("fuse_cleared");
      }
      return;
    }
    if (intent.stance === "peel_retreat") {
      this.combat.phaseName = "peel";
      if (now >= this.peelAt) this.peel(intent);
      return;
    }
    // clear_pocket / lure_to_fence / hold_doorway: the nearest standing zombie goes down, then the fallen one is finished
    if (now - this.lastKillAt < this.killMs) return;
    const down = pocket.find((zombie) => zombie.knockedDown === true);
    // the fight is about the live ones; a zombie standing still far off waits (the fallen are finished meanwhile)
    const target = standing.filter((zombie) => this.live(zombie)).sort((a, b) => a.distance - b.distance)[0];
    if (target) {
      this.lastKillAt = now;
      this.combat.swings += 1;
      this.combat.phaseName = "engage";
      target.knockedDown = true;
      this.world.bump();
    } else if (down) {
      this.lastKillAt = now;
      this.combat.stomps += 1;
      this.combat.phaseName = "finish";
      this.world.setZombieList(player.nearestZombies.filter((zombie) => zombie !== down));
      this.world.killedOne();
    } else this.combat.phaseName = "hold";
  }

  private fuse(why: string): void {
    this.combat.fused = true;
    this.combat.fuseReason = why;
    this.fuseAt = Date.now();
    this.event("fuse", `${why} -> disengaging`);
  }

  private peel(intent: CtlIntentView): void {
    const player = this.world.player;
    const params = intent.params as Record<string, unknown>;
    const distance = Math.min(8, Number(params.distance ?? 8));
    const dir = params.dir ? HEADING[String(params.dir)] ?? 0 : null;
    const pocket = this.pocket();
    let dx = 1;
    let dy = 0;
    if (dir !== null) {
      dx = Math.cos((dir * Math.PI) / 180);
      dy = Math.sin((dir * Math.PI) / 180);
    } else if (pocket.length > 0) {
      const sx = pocket.reduce((sum, zombie) => sum + (player.x - zombie.x), 0);
      const sy = pocket.reduce((sum, zombie) => sum + (player.y - zombie.y), 0);
      const length = Math.hypot(sx, sy) || 1;
      dx = sx / length;
      dy = sy / length;
    }
    player.x += dx * distance;
    player.y += dy * distance;
    if (this.peelLeavesZombies) {
      for (const zombie of player.nearestZombies) {
        zombie.targetsPlayer = false;
        zombie.distance = 30;
      }
      this.world.setZombieList(player.nearestZombies.map((zombie) => ({ ...zombie, distance: 30, targetsPlayer: false })));
    } else {
      // the zombies keep up: they stand on the character's heels again wherever the retreat went
      for (const zombie of player.nearestZombies) {
        zombie.x = player.x + this.keepUpDistance;
        zombie.y = player.y;
        zombie.distance = this.keepUpDistance;
      }
    }
    this.world.refreshDistances();
    this.event("peeled", `travelled ${distance} tiles, calm`);
    this.world.bump();
    this.releaseHand("peeled");
  }

  /** A test blows the fuse by hand. */
  triggerFuse(why: "stamina" | "bleeding" | string): void {
    if (this.intent?.kind === "combat") this.fuse(why);
  }

  /** A human key press / a pause / anything else that takes the hand. */
  takeHand(reason: string): void {
    if (this.intent) this.releaseHand(reason);
  }

  // ---- reports -------------------------------------------------------------------------------------------------------

  private stateNow(): CtlState {
    this.frame += 1;
    const pocket = this.pocket();
    const standing = pocket.filter((zombie) => zombie.knockedDown !== true);
    return structuredClone({
      ok: true as const,
      version: "0.7.1",
      installed: true,
      armed: this.intent !== null,
      faulted: this.faulted,
      faultText: this.faulted ? "fake fault" : "",
      faults: this.faulted ? 1 : 0,
      paused: false,
      frame: this.frame,
      humanGuard: true,
      humanTakeovers: 0,
      intent: this.intent,
      leaseRemainingMs: this.intent ? Math.max(0, this.leaseUntil - Date.now()) : 0,
      lastRelease: this.lastRelease,
      fps: 60,
      pocket: {
        tracked: pocket.length,
        standing: standing.length,
        prone: pocket.length - standing.length,
        walled: this.world.player.nearestZombies.filter((zombie) => zombie.floor === this.world.player.z && zombie.distance <= 12 && this.shutOut(zombie)).length,
        live: standing.filter((zombie) => this.live(zombie)).length,
        active: standing.filter((zombie) => this.live(zombie)).length + pocket.filter((zombie) => zombie.knockedDown === true && zombie.distance <= 4.5).length,
        nearestStanding: standing.length > 0 ? Math.min(...standing.map((zombie) => zombie.distance)) : null,
        zombies: pocket.slice(0, 6).map((zombie, index) => ({ id: zombie.id ?? index, x: zombie.x, y: zombie.y, dist: zombie.distance, prone: zombie.knockedDown === true })),
      },
      combat: this.stickyFuse !== null && this.intent?.stance === "peel_retreat" ? { ...this.combat, fused: true, fuseReason: this.stickyFuse } : this.combat,
      navigator: this.navigator,
      aimErrDeg: 0,
      events: this.events.slice(-24),
      eventSeq: this.eventSeq,
      traceFrames: 0,
    }) as CtlState;
  }

  // ---- /topology, /sectors, /fences, /debug/perf ---------------------------------------------------------------------

  async topology(radius = 20): Promise<TopologyReply> {
    this.gone("/topology");
    const player = this.world.player;
    const base: TopologyReply = {
      origin: { x: Math.floor(player.x), y: Math.floor(player.y), z: player.z, roomDefId: player.isOutside ? null : "1", room: player.isOutside ? null : player.roomName, buildingDefId: player.buildingDefId ?? null, inside: !player.isOutside },
      radius,
      bfsRadius: radius,
      bfsSquares: 100,
      reachableRooms: player.isOutside ? [] : [{ roomDefId: "1", name: player.roomName ?? "room", buildingDefId: player.buildingDefId ?? null, floor: player.z, areaSquares: 12, dist: 0, zombies: 0 }],
      openings: [],
      fences: [],
      buildings: [],
      cached: false,
      computeMs: 0.2,
      costMs: 0.3,
    };
    return structuredClone({ ...base, ...this.topologyData, ok: true as const }) as TopologyReply;
  }

  async sectors(range = 20): Promise<SectorsReply> {
    this.gone("/sectors");
    const player = this.world.player;
    const sectors: SectorEntry[] =
      this.sectorData ??
      COMPASS.map((dir) => ({ dir, clearDist: range, blockedBy: "none", firstWallDist: null, lowFenceDist: null, doorDist: null, doorState: null, windowDist: null, indoorOutdoorToggleDist: null, zombies: 0, nearestZombie: null }));
    return structuredClone({ ok: true as const, origin: { x: Math.floor(player.x), y: Math.floor(player.y), z: player.z }, range, sectors, costMs: 0.2 });
  }

  async fences(radius = 16): Promise<FencesReply> {
    this.gone("/fences");
    const player = this.world.player;
    return structuredClone({ ok: true as const, origin: { x: Math.floor(player.x), y: Math.floor(player.y), z: player.z }, radius, count: this.fenceData.length, fences: this.fenceData, costMs: 0.2 });
  }

  async debugPerf(): Promise<DebugPerfReply> {
    this.gone("/debug/perf");
    const stats = { avg: 40, p50: 35, p99: 120, max: 300 };
    return { ok: true, frames: this.frame, window: 4096, frameUs: stats, combatUs: stats, navUs: stats, slowFramesOver1ms: 0, maxUsEver: 300, faults: 0, faulted: false, degraded: false, fps: 60, queries: {}, allocBytesPerFrame: { available: false }, installedFrame: 1 };
  }

  /** A fence entry as `/fences` reports it, for tests. */
  static fence(x: number, y: number, extra: Partial<FenceEntry> = {}): FenceEntry {
    const side = (sx: number, sy: number) => ({ x: sx, y: sy, standable: true, room: null, safeStand: [{ x: sx, y: sy + 1, depth: 1, lateral: 0 }] });
    return { kind: "fence", x, y, side: "N", orientation: "east-west line (crossed north-south)", distance: 5, bearing: "NE", S1: side(x, y), S2: side(x, y - 1), sideNames: { S1: "south", S2: "north" }, zombiesS1: 0, zombiesS2: 0, suggestedStand: "auto", state: {}, ...extra };
  }
}
