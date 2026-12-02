import { BridgeError } from "../src/bridge-client";
import type {
  ActionEnd,
  ActiveMove,
  BedEntry,
  BedsReply,
  BridgeApi,
  BridgeHealth,
  BuildingEntry,
  BuildingsReply,
  ChatMessage,
  ClickToStartReply,
  ContainersOptions,
  ContainersReply,
  CraftRecipeEntry,
  CraftRecipesReply,
  CraftScope,
  CraftStartReply,
  DoorEntry,
  DoorToggleArgs,
  DoorsQuery,
  DoorsReply,
  EquipWeaponReply,
  GameItem,
  InjuryEntry,
  InteractCloseUiReply,
  InteractUiStatusReply,
  InteractInvokeReply,
  InteractInvokeRequest,
  InteractOption,
  InteractOptionsReply,
  InteractOptionsRequest,
  InteractTarget,
  InventorySnapshot,
  NewSingleplayerReply,
  NewSingleplayerRequest,
  PlayerState,
  QueuedAction,
  QueuedReply,
  RipClothingReply,
  SleepReply,
  TvEntry,
  TvRequest,
  TvsReply,
  FixtureEntry,
  FixturesReply,
  UiDismissReply,
  UiWindowsReply,
  WalkReply,
  WalkRequest,
  WorldContainer,
  ZombieSighting,
  CtlIntentReply,
  CtlIntentRequest,
  CtlState,
  DebugPerfReply,
  FencesReply,
  SectorsReply,
  TopologyReply,
} from "../src/bridge-types";
import { FakeCerebellum } from "./fake-cerebellum";

export function item(id: number, fullType: string, name: string, category: string, weight: number, extra: Partial<GameItem> = {}): GameItem {
  return { id, fullType: `Base.${fullType}`, name, category, weight, container: "inventory", equipped: false, favorite: false, ...extra };
}

export function container(containerKey: string, type: string, x: number, y: number, capacity: number, items: GameItem[] = [], z = 0): WorldContainer {
  return {
    containerKey,
    type,
    object: "IsoObject",
    x,
    y,
    z,
    distance: 0,
    explored: true,
    itemsPending: false,
    capacity,
    itemCount: items.length,
    items: items.map((entry) => ({ ...entry, container: containerKey })),
  };
}

export function door(objectKey: string, type: "door" | "window", x: number, y: number, extra: Partial<DoorEntry> = {}): DoorEntry {
  return { objectKey, type, class: type === "door" ? "IsoDoor" : "IsoWindow", x, y, z: 0, north: false, open: false, locked: false, barricaded: false, exterior: true, hasCurtain: false, curtainOpen: false, distance: 0, ...extra };
}

export const HOME = { x: 100, y: 100, z: 0 };

/**
 * In-memory stand-in for the Java bridge: same endpoint semantics (queued actions that finish later, error codes,
 * walk supervisor with the zombie guard), driven by short real timers so the engine runs unmodified.
 */
export class FakeBridge implements BridgeApi {
  player: PlayerState;
  inventoryItems: GameItem[] = [];
  containerList: WorldContainer[] = [];
  doorList: DoorEntry[] = [];
  chatLog: ChatMessage[] = [];
  sentChat: Array<{ channel: string; text: string }> = [];
  calls: Array<{ name: string; args?: unknown }> = [];
  gameState = "IngameState";
  seq = 1;
  containerOptionsSeen: ContainersOptions[] = [];
  actionMs = 4;
  /** > 0: `equipWeapon` is a timed queued action of this length (the real game); 0 = the swap is instant. */
  equipMs = 0;
  walkMs = 12;
  /** Transfers into these container keys fail the way a full box does. */
  lockedContainers = new Set<string>();
  /** Vehicle containers (by key) that answer ehicle_locked. */
  lockedVehicles = new Set<string>();
  buildingList: BuildingEntry[] = [];
  tvList: TvEntry[] = [];
  fixtureList: FixtureEntry[] = [];
  /** Where climbing through a window (by objectKey) leaves the character: position and the building it is now in. */
  windowDestinations = new Map<string, { x: number; y: number; buildingId: number; buildingDefId?: string }>();
  /** null = the climb is queued at once; a number = B42-online behaviour (open first, climb queued this many ms later, empty queue in between). */
  logoutTeardownMs = 0;
  deferredClimbMs: number | null = null;
  /** The Survival Guide tutorial window is open (the next ui dismiss closes it). */
  survivalGuideVisible = false;
  showSurvivalGuideOption = true;
  /** Older bridges do not know /ui/dismiss: it answers 404. */
  uiDismissMissing = false;
  /** number = the climb never shows in currentActions and lands this many ms after the request. */
  invisibleClimbMs: number | null = null;
  /** The next this-many walks end `aborted_stuck` at once (a doorway animation, a hit-stun), with the diagnosis below. */
  stuckWalks = 0;
  /** The next this-many rips yield dirty rags (a bloody garment). */
  dirtyRips = 0;
  walkDiagnosis: ActiveMove["diagnosis"] | null = null;
  private pending: Array<{ action: QueuedAction; apply: () => void; due: number; seq: number }> = [];
  /** Bridge 0.6.2: the cursor and the engine's verdicts on queued actions (`/state.actionSeq` / `recentActions`). */
  private actionSeq = 0;
  private ended: ActionEnd[] = [];
  /** false = an older bridge: `/state` reports neither `actionSeq` nor `recentActions`. */
  reportActions = true;
  /** Set: the actions queued from now on leave the queue silently without doing anything (an `isValid()` kick-out, a wall in the way, a hit), and end with this verdict. */
  silentCancel: "cancelled" | "invalid" | null = null;
  private moveCounter = 0;
  /** Zombies whose distance follows from their tile (set by {@link setZombies}), recomputed when the character moves. */
  private placedZombies = new Set<ZombieSighting>();
  private move: ActiveMove = { status: "idle" };
  private moveTimer: ReturnType<typeof setTimeout> | null = null;

  /** The simulated 60 Hz cerebellum behind `/ctl/*`, `/topology`, `/sectors` and `/fences` (bridge 0.7.0). */
  readonly cerebellum: FakeCerebellum;

  constructor(overrides: Partial<PlayerState> = {}) {
    this.player = {
      ok: true,
      name: "Test Survivor",
      username: "Survivor",
      onlineId: 0,
      x: HOME.x,
      y: HOME.y,
      z: 0,
      isOutside: false,
      roomName: "kitchen",
      buildingId: 7,
      sitting: false,
      running: false,
      sneaking: false,
      backBag: null,
      health: 1,
      bodyHealth: 100,
      hunger: 0,
      thirst: 0,
      fatigue: 0,
      endurance: 1,
      /** Bare hands: `Base.BareHands` MaxRange 1.1, the reach a swing outside of which hits nothing (bridge 0.5.1). */
      meleeReach: 1.1,
      stress: 0,
      pain: 0,
      inventoryWeight: 0,
      maxWeight: 20,
      injuries: [],
      gameTime: "1993-07-09 12:00",
      timeOfDay: 12,
      day: 9,
      daysSurvived: 1,
      zombieCount: 0,
      nearestZombies: [],
      nearbyPlayers: [],
      currentActions: [],
      activeMove: { status: "idle" },
      ...overrides,
    };
    const bridge = this;
    this.cerebellum = new FakeCerebellum({
      get player() {
        return bridge.player;
      },
      buildingEntrances: (id) => {
        const building = bridge.buildingList.find((entry) => (entry.buildingDefId ?? String(entry.defId)) === id || String(entry.defId) === id);
        return building ? { usable: building.entrances.doorsUnlocked, windows: building.entrances.windowsClimbable, centerX: building.centerX, centerY: building.centerY } : null;
      },
      cancelTimedActions: () => bridge.cancelActions(),
      setZombieList: (zombies) => {
        bridge.player.nearestZombies = zombies;
        bridge.player.zombieCount = zombies.length;
        bridge.bump();
      },
      killedOne: () => {
        bridge.zombieKills += 1;
        bridge.player.zombieKills = bridge.zombieKills;
        bridge.bump();
      },
      refreshDistances: () => bridge.refreshZombieDistances(),
      bump: () => bridge.bump(),
    });
  }

  // ---- test helpers -------------------------------------------------------------------------------------------

  setHour(hour: number) {
    this.player.timeOfDay = hour;
    this.bump();
  }

  setZombies(zombies: Array<Partial<ZombieSighting> & { distance: number }>) {
    this.player.nearestZombies = zombies.map((zombie) => ({ x: 0, y: 0, floor: 0, targetsPlayer: false, ...zombie }));
    // a zombie given a tile walks its own distance from where the character stands; one given only a distance keeps it
    this.placedZombies = new Set(this.player.nearestZombies.filter((_, index) =>
      zombies[index]!.x !== undefined || zombies[index]!.y !== undefined));
    this.player.zombieCount = zombies.length;
    this.bump();
  }

  /** Recompute the distance of zombies placed on the map (the real `/state` always derives it from coordinates). */
  refreshZombieDistances() {
    for (const zombie of this.player.nearestZombies) {
      if (this.placedZombies.has(zombie)) {
        zombie.distance = Math.round(Math.hypot(zombie.x - this.player.x, zombie.y - this.player.y) * 100) / 100;
      }
    }
  }

  moveTo(x: number, y: number) {
    this.player.x = x;
    this.player.y = y;
    this.bump();
  }

  called(name: string) {
    return this.calls.filter((call) => call.name === name);
  }

  find(key: string): WorldContainer | undefined {
    return this.containerList.find((entry) => entry.containerKey === key);
  }

  bump() {
    this.seq += 1;
    this.recomputeWeight();
  }

  private recomputeWeight() {
    this.player.inventoryWeight = this.inventoryItems.reduce((sum, entry) => sum + entry.weight, 0);
  }

  private record(name: string, args?: unknown) {
    this.calls.push({ name, args });
  }

  private http(endpoint: string, code: string, status = 409, message = code): never {
    throw new BridgeError("http", endpoint, message, status, code);
  }

  private queue(type: string, apply: () => void, delay = this.actionMs) {
    const action: QueuedAction = { position: this.pending.length + 1, type, started: true, progress: 0, maxTime: delay };
    const seq = ++this.actionSeq;
    const entry = { action, apply, due: Date.now() + delay, seq };
    this.pending.push(entry);
    setTimeout(() => {
      const index = this.pending.indexOf(entry);
      if (index < 0) return; // cleared by stop()
      this.pending.splice(index, 1);
      if (this.silentCancel) this.finish(seq, type, this.silentCancel);
      else {
        apply();
        this.finish(seq, type, "completed");
      }
      this.bump();
    }, delay);
    this.bump();
  }

  private finish(seq: number, type: string, outcome: ActionEnd["outcome"]) {
    this.ended.push({ seq, type, outcome, tick: this.ended.length + 1 });
  }

  // ---- BridgeApi ----------------------------------------------------------------------------------------------

  async health(): Promise<BridgeHealth> {
    return {
      ok: true,
      agent: { name: "fake", version: "0", status: "running", uptimeMs: 1 },
      gameVersion: "42.22.2",
      gameState: this.gameState,
      inGame: this.gameState === "IngameState",
      tick: 1,
      stateSeq: this.seq,
      msSinceLastTick: 1,
      mainThreadResponsive: true,
      multiplayer: this.player.multiplayer ?? true,
      playerDead: false,
      zombieKills: this.zombieKills,
      connection: { multiplayer: true, connected: this.gameState === "IngameState", serverIp: "127.0.0.1", serverPort: 16261, serverName: "fake", username: "Survivor", serverDisconnected: false, disconnectReason: null },
    };
  }

  async state(): Promise<PlayerState> {
    if (this.gameState !== "IngameState") this.http("/state", "not_in_game");
    return structuredClone({
      ...this.player,
      currentActions: this.pending.map((entry, index) => ({ ...entry.action, position: index + 1 })),
      ...(this.reportActions ? { actionSeq: this.actionSeq, recentActions: this.ended.slice(-10) } : {}),
      activeMove: this.move,
    });
  }

  async inventory(): Promise<InventorySnapshot> {
    this.record("inventory");
    return structuredClone({
      ok: true as const,
      weight: this.player.inventoryWeight,
      maxWeight: this.player.maxWeight,
      containers: [{ key: "inventory", name: "Main inventory", itemCount: this.inventoryItems.length, weight: this.player.inventoryWeight, capacity: this.player.maxWeight }],
      itemCount: this.inventoryItems.length,
      items: this.inventoryItems,
    });
  }

  async containers(radius = 4, options: ContainersOptions = {}): Promise<ContainersReply> {
    this.record("containers", radius);
    this.containerOptionsSeen.push(options);
    const list = this.containerList
      .filter((entry) => (options.includeFloor || !entry.containerKey.startsWith("floor:")) && (options.includeVehicles || !/^(vehicle|veh):/.test(entry.containerKey)) && (options.includeCorpses || !entry.containerKey.startsWith("corpse:")))
      .map((entry) => ({ ...entry, distance: Math.hypot(entry.x - this.player.x, entry.y - this.player.y) }))
      .filter((entry) => entry.distance <= radius)
      .sort((a, b) => a.distance - b.distance)
      .map((entry) => ({ ...entry, itemCount: entry.items.length }));
    return structuredClone({ ok: true as const, radius, count: list.length, containers: list });
  }

  async doors(radius = 5, query: DoorsQuery = {}): Promise<DoorsReply> {
    this.record("doors", { radius, ...query });
    // the building query lists the whole building, whatever the distance: that is its point
    const byDef = query.buildingDefId !== undefined && query.buildingDefId !== null;
    const scoped = byDef
      ? this.doorList.filter((entry) => entry.buildingDefId === query.buildingDefId)
      : query.buildingId === undefined || query.buildingId === null
        ? this.doorList
        : this.doorList.filter((entry) => entry.buildingId === query.buildingId);
    const buildingScoped = byDef || (query.buildingId !== undefined && query.buildingId !== null);
    const list = scoped
      .map((entry) => ({ ...entry, distance: Math.hypot(entry.x - this.player.x, entry.y - this.player.y) }))
      .filter((entry) => (buildingScoped ? true : entry.distance <= radius));
    return structuredClone({ ok: true as const, radius, count: list.length, doors: list, buildingId: query.buildingId ?? null, buildingDefId: query.buildingDefId ?? null });
  }

  async buildings(radius = 60): Promise<BuildingsReply> {
    this.record("buildings", radius);
    const list = this.buildingList
      .map((entry) => ({ ...entry, distance: Math.max(0, Math.hypot(entry.centerX - this.player.x, entry.centerY - this.player.y) - 4), distanceToCenter: Math.hypot(entry.centerX - this.player.x, entry.centerY - this.player.y) }))
      .filter((entry) => entry.distance <= radius);
    return structuredClone({ ok: true as const, radius, count: list.length, buildings: list });
  }

  async tvs(radius = 12): Promise<TvsReply> {
    this.record("tvs", radius);
    const list = this.tvList.map((entry) => ({ ...entry, distance: Math.hypot(entry.x - this.player.x, entry.y - this.player.y) })).filter((entry) => entry.distance <= radius);
    return structuredClone({ ok: true as const, radius, count: list.length, tvs: list });
  }

  async nearbyFixtures(radius = 8): Promise<FixturesReply> {
    this.record("nearbyFixtures", radius);
    const list = this.fixtureList.map((entry) => ({ ...entry, distance: Math.hypot(entry.x - this.player.x, entry.y - this.player.y) })).filter((entry) => entry.distance <= radius).sort((a, b) => a.distance - b.distance);
    return structuredClone({ ok: true as const, radius, count: list.length, fixtures: list });
  }

  async climbWindow(objectKey: string): Promise<QueuedReply> {
    this.record("climbWindow", objectKey);
    const target = this.doorList.find((entry) => entry.objectKey === objectKey);
    if (!target) this.http("/action/climb_window", "object_not_found", 404);
    if (target.type !== "window") this.http("/action/climb_window", "not_a_window");
    if (target.barricaded) this.http("/action/climb_window", "window_barricaded");
    if (target.locked) this.http("/action/climb_window", "window_locked");
    const climb = () => {
      const destination = this.windowDestinations.get(objectKey);
      this.player.isOutside = false;
      if (destination) {
        this.player.x = destination.x;
        this.player.y = destination.y;
        this.player.buildingId = destination.buildingId;
        this.player.buildingDefId = destination.buildingDefId ?? this.player.buildingDefId ?? null;
      }
    };
    if (this.invisibleClimbMs !== null) {
      // B42 online: the climb is an animation, never an entry of the action queue; the position changes a moment later
      setTimeout(() => { climb(); this.bump(); }, this.invisibleClimbMs);
      return { ok: true, accepted: true, wasOpen: true, deferredClimb: false };
    }
    if (this.deferredClimbMs !== null) {
      // B42 online: the open is confirmed by the server first; the bridge queues the climb only afterwards
      this.queue("ISOpenCloseWindow", () => undefined);
      setTimeout(() => this.queue("ISClimbThroughWindow", climb), this.deferredClimbMs);
      return { ok: true, accepted: true, deferredClimb: true };
    }
    this.queue("ISClimbThroughWindow", climb);
    return { ok: true, accepted: true };
  }

  async tv(args: TvRequest): Promise<QueuedReply> {
    this.record("tv", args);
    const target = this.tvList.find((entry) => entry.objectKey === args.objectKey);
    if (!target) this.http("/action/tv", "object_not_found", 404);
    if (args.power !== false && !target.powered) this.http("/action/tv", "no_power");
    const wanted = args.channel === undefined ? null : target.channels.find((entry) => String(entry.frequency) === String(args.channel) || entry.name.toLowerCase().includes(String(args.channel).toLowerCase()));
    if (args.channel !== undefined && !wanted) this.http("/action/tv", "channel_not_found", 404);
    this.queue("ISRadioAction", () => {
      if (args.power !== undefined) target.on = args.power;
      if (wanted) {
        target.frequency = wanted.frequency;
        target.channelName = wanted.name;
      }
      if (args.volume !== undefined) target.volume = args.volume;
    });
    return { ok: true, accepted: true };
  }

  async chatRecent(since = 0) {
    const messages = this.chatLog.filter((message) => message.seq > since);
    return { ok: true as const, lastSeq: this.chatLog.at(-1)?.seq ?? 0, count: messages.length, messages };
  }

  say(author: string, text: string, channel = "all") {
    this.chatLog.push({ seq: this.chatLog.length + 1, time: new Date().toISOString(), channel, author, text, serverAlert: false });
    this.bump();
  }

  async walkTo(request: WalkRequest): Promise<WalkReply> {
    this.record("walkTo", request);
    const clearance = request.minZombieClearance ?? 4;
    const target = { x: request.x, y: request.y, z: request.z ?? this.player.z };
    if (this.moveTimer) clearTimeout(this.moveTimer);
    const moveId = ++this.moveCounter;
    const closest = Math.min(Infinity, ...this.player.nearestZombies.map((zombie) => zombie.distance));
    if (this.stuckWalks > 0) {
      this.stuckWalks -= 1;
      this.move = { status: "aborted_stuck", moveId, target, reason: "moved less than 0.15 tiles in 2500ms", ...(this.walkDiagnosis ? { diagnosis: this.walkDiagnosis } : {}) };
      this.bump();
      return { ok: true, ...this.move };
    }
    if (this.player.nearestZombies.some((zombie) => zombie.floor === this.player.z && zombie.distance < clearance)) {
      this.move = { status: "aborted_zombie", moveId, target, minZombieClearance: clearance, closestZombieSeen: closest, reason: "zombie within clearance" };
      this.bump();
      return { ok: true, ...this.move };
    }
    this.move = { status: "moving", moveId, target, minZombieClearance: clearance, distanceRemaining: Math.hypot(target.x - this.player.x, target.y - this.player.y) };
    this.moveTimer = setTimeout(() => {
      // a walk asked to stop short (`arrivalRadius`, bridge 0.5.1) ends that far from the target on the line it came along
      const dx = target.x - this.player.x;
      const dy = target.y - this.player.y;
      const gap = Math.hypot(dx, dy);
      const stopShort = request.arrivalRadius !== undefined && gap > request.arrivalRadius ? request.arrivalRadius : 0;
      const ratio = gap > 0 ? (gap - stopShort) / gap : 1;
      this.player.x += dx * ratio;
      this.player.y += dy * ratio;
      this.refreshZombieDistances();
      this.move = { ...this.move, status: "arrived", reason: "reached target", distanceRemaining: 0 };
      this.bump();
    }, this.walkMs);
    this.bump();
    return { ok: true, ...this.move };
  }

  /** What the game does when a new order takes the hand, or `/action/stop` is asked: the queued timed actions are dropped as cancelled. */
  cancelActions() {
    for (const entry of this.pending) this.finish(entry.seq, entry.action.type, "cancelled");
    this.pending = [];
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.move = { status: "idle", reason: "stopped by request" };
    this.bump();
  }

  async stop() {
    this.record("stop");
    this.cancelActions();
    return { ok: true as const, activeMove: this.move };
  }

  // ---- bridge 0.7.0: the 60 Hz cerebellum --------------------------------------------------------------------------

  async ctlIntent(intent: CtlIntentRequest): Promise<CtlIntentReply> {
    this.record("ctlIntent", intent);
    return this.cerebellum.ctlIntent(intent);
  }

  async ctlRelease(reason = "release_requested"): Promise<CtlState> {
    this.record("ctlRelease", reason);
    return this.cerebellum.ctlRelease(reason);
  }

  async ctlState(): Promise<CtlState> {
    return this.cerebellum.ctlState();
  }

  async topology(radius = 20): Promise<TopologyReply> {
    this.record("topology", radius);
    return this.cerebellum.topology(radius);
  }

  async sectors(range = 20): Promise<SectorsReply> {
    this.record("sectors", range);
    return this.cerebellum.sectors(range);
  }

  async fences(radius = 16): Promise<FencesReply> {
    this.record("fences", radius);
    return this.cerebellum.fences(radius);
  }

  async debugPerf(): Promise<DebugPerfReply> {
    this.record("debugPerf");
    return this.cerebellum.debugPerf();
  }

  async eat(args: { itemId?: number } = {}): Promise<QueuedReply> {
    this.record("eat", args);
    const food = this.inventoryItems.find((entry) => (args.itemId === undefined ? entry.food && !entry.food.rotten : entry.id === args.itemId));
    if (!food) this.http("/action/eat", args.itemId === undefined ? "no_safe_food" : "item_not_found");
    this.queue("ISEatFoodAction", () => {
      this.inventoryItems = this.inventoryItems.filter((entry) => entry.id !== food.id);
      this.player.hunger = Math.max(0, this.player.hunger + (food.food?.hungerChange ?? -0.2));
    });
    return { ok: true, accepted: true };
  }

  async drink(args: { itemId?: number } = {}): Promise<QueuedReply> {
    this.record("drink", args);
    const water = this.inventoryItems.find((entry) => (args.itemId === undefined ? entry.fluid?.cleanWater : entry.id === args.itemId));
    if (!water) this.http("/action/drink", "no_water");
    this.queue("ISDrinkFluidAction", () => {
      this.player.thirst = 0;
    });
    return { ok: true, accepted: true };
  }

  async bandage(args: { emergency?: boolean } = {}): Promise<QueuedReply> {
    this.record("bandage", args);
    // bridge 0.7.3: `emergency` dresses the unbandaged wounds only; the full treatment (the thinking layer's own step)
    // also pulls glass, swaps a dressing gone dirty or dead, and takes a healed part's bandage off
    const emergency = args.emergency === true;
    const hurt = (entry: InjuryEntry): boolean => Boolean(entry.bleeding || entry.scratched || entry.cut || entry.deepWounded || entry.bitten || entry.burnt);
    const stale = (entry: InjuryEntry): boolean => entry.bandaged === true && (entry.bandageDirty === true || (entry.bandageLife ?? 1) <= 0);
    const open = this.player.injuries.filter((entry) => hurt(entry) && entry.bandaged !== true && (emergency || entry.haveGlass !== true));
    const glass = emergency ? [] : this.player.injuries.filter((entry) => entry.haveGlass === true);
    const dirty = emergency ? [] : this.player.injuries.filter((entry) => entry.haveGlass !== true && stale(entry));
    const healed = emergency
      ? []
      : this.player.injuries.filter((entry) => entry.haveGlass !== true && entry.bandaged === true && !hurt(entry) && !stale(entry) && (entry.health ?? 100) >= 99);
    if (open.length + glass.length + dirty.length + healed.length === 0) this.http("/action/bandage", "no_wounds");
    const patch = (part: string, change: (entry: InjuryEntry) => InjuryEntry): void => {
      this.player.injuries = this.player.injuries.map((entry) => (entry.part === part ? change(entry) : entry));
    };
    const clean = (): GameItem | undefined => this.inventoryItems.find((entry) => entry.medical?.canBandage && !entry.fullType.includes("Dirty"));
    const steps: Array<{ type: string; part: string; do: () => void }> = [];
    const dress = (part: string): boolean => {
      const bandage = clean();
      if (!bandage) return false;
      this.inventoryItems = this.inventoryItems.filter((entry) => entry.id !== bandage.id);
      steps.push({ type: "ISApplyBandage", part, do: () => patch(part, (entry) => ({ ...entry, bleeding: false, bandaged: true, bandageDirty: false, bandageLife: 12 })) });
      return true;
    };
    const undress = (part: string): void => {
      steps.push({ type: "ISApplyBandage", part, do: () => patch(part, (entry) => ({ ...entry, bandaged: false, bandageDirty: false, bandageLife: 0 })) });
    };
    let untreated = 0;
    for (const entry of open) if (!dress(entry.part)) untreated += 1;
    for (const entry of glass) {
      const canReDress = clean() !== undefined;
      // a wounded part is never stripped bare: without a replacement the shard waits for the next pass
      if (hurt(entry) && !canReDress) {
        untreated += 1;
        continue;
      }
      if (entry.bandaged === true) undress(entry.part);
      steps.push({ type: "ISRemoveGlass", part: entry.part, do: () => patch(entry.part, (injury) => ({ ...injury, haveGlass: false })) });
      if (canReDress) dress(entry.part);
    }
    for (const entry of dirty) {
      if (!hurt(entry) && (entry.health ?? 100) >= 99) {
        undress(entry.part);
        continue;
      }
      if (clean() === undefined) {
        untreated += 1;
        continue;
      }
      undress(entry.part);
      dress(entry.part);
    }
    for (const entry of healed) undress(entry.part);
    if (steps.length === 0) this.http("/action/bandage", untreated > 0 ? "missing_supplies" : "no_wounds");
    // the game runs one action after another; the fake applies the whole treatment when the queue entry finishes
    this.queue("ISApplyBandage", () => {
      for (const step of steps) step.do();
    });
    return { ok: true, accepted: true, queued: steps.map((step) => ({ type: step.type, bodyPart: step.part })), untreatedForLackOfBandages: [] };
  }

  async ripClothing(args: { itemId?: number; allowEquipped?: boolean } = {}): Promise<RipClothingReply> {
    this.record("ripClothing", args);
    let target = args.itemId !== undefined ? this.inventoryItems.find((entry) => entry.id === args.itemId) : this.inventoryItems.find((entry) => entry.rippable && !entry.equipped);
    if (args.itemId !== undefined && !target) this.http("/action/rip_clothing", "item_not_found");
    if (!target && args.allowEquipped) target = this.inventoryItems.find((entry) => entry.rippableWorn && entry.equipped);
    if (!target) this.http("/action/rip_clothing", "no_rippable_cloth");
    if (target.equipped) {
      // worn: the take-off is queued, the craft only once the garment is off (the recipe says IsNotWorn)
      if (!args.allowEquipped || !target.rippableWorn) this.http("/action/rip_clothing", "not_rippable");
      const worn = target;
      this.queue("ISUnequipAction", () => {
        worn.equipped = false;
        worn.rippable = worn.rippableWorn;
        delete worn.rippableWorn;
        this.bump();
      });
      return { ok: true, accepted: true, itemId: worn.id, itemName: worn.name, step: "unequip", ripAfterUnequip: true, recipe: "RipClothing" };
    }
    if (!target.rippable) this.http("/action/rip_clothing", "not_rippable");
    const ripped = target;
    const sheets = ripped.rippable === "RipSheets";
    this.queue("ISHandcraftAction", () => {
      this.inventoryItems = this.inventoryItems.filter((entry) => entry.id !== ripped.id);
      const base = 9000 + this.inventoryItems.length;
      // a garment that is mostly filth tears into dirty rags
      const dirty = this.dirtyRips > 0;
      if (dirty) this.dirtyRips -= 1;
      for (let n = 0; n < (sheets ? 10 : 2); n++) this.inventoryItems.push(item(base + n, dirty ? "RippedSheetsDirty" : "RippedSheets", dirty ? "Dirty Ripped Sheets" : "Ripped Sheets", "Household", 0.1, { medical: { canBandage: true, bandagePower: 2 } }));
    });
    return { ok: true, accepted: true, itemId: ripped.id, itemName: ripped.name, step: "rip", recipe: ripped.rippable!, expectedOutput: { fullType: "Base.RippedSheets", count: sheets ? 10 : null } };
  }

  async unequipItem(itemId: number): Promise<QueuedReply & { itemId?: number; name?: string; alreadyOff?: boolean }> {
    this.record("unequipItem", itemId);
    const worn = this.inventoryItems.find((entry) => entry.id === itemId);
    if (!worn) this.http("/action/unequip_item", "item_not_found", 404);
    if (!worn.equipped) return { ok: true, accepted: true, alreadyOff: true, itemId, name: worn.name };
    this.queue("ISUnequipAction", () => {
      worn.equipped = false;
      this.bump();
    });
    return { ok: true, accepted: true, alreadyOff: false, itemId, name: worn.name };
  }

  async sitRest(sit = true): Promise<QueuedReply> {
    this.record("sitRest", sit);
    this.player.sitting = sit;
    return { ok: true, accepted: true };
  }

  async transferItem(args: { itemId: number; from: string; to: string }): Promise<QueuedReply> {
    this.record("transferItem", args);
    const locate = (key: string) => (key === "inventory" || key.startsWith("inv:") ? { items: this.inventoryItems, container: null } : { items: this.find(key)?.items, container: this.find(key) });
    const from = locate(args.from);
    const to = locate(args.to);
    if (!from.items) this.http("/action/transfer_item", "container_not_found", 404);
    if (!to.items) this.http("/action/transfer_item", "container_not_found", 404);
    const moving = from.items.find((entry) => entry.id === args.itemId);
    if (!moving) this.http("/action/transfer_item", "item_not_found", 404);
    if (this.lockedVehicles.has(args.to) || this.lockedVehicles.has(args.from)) this.http("/action/transfer_item", "vehicle_locked");
    if (this.lockedContainers.has(args.to) || this.lockedContainers.has(args.from)) this.http("/action/transfer_item", "not_allowed");
    if (to.container) {
      const used = to.container.items.reduce((sum, entry) => sum + entry.weight, 0);
      if (used + moving.weight > to.container.capacity) this.http("/action/transfer_item", "no_room");
    }
    this.queue("ISInventoryTransferAction", () => {
      const source = locate(args.from).items!;
      const index = source.findIndex((entry) => entry.id === args.itemId);
      if (index < 0) return;
      const [moved] = source.splice(index, 1);
      const destination = locate(args.to);
      moved!.container = args.to;
      destination.items!.push(moved!);
      if (destination.container) destination.container.itemCount = destination.container.items.length;
      const src = this.find(args.from);
      if (src) src.itemCount = src.items.length;
    });
    return { ok: true, accepted: true };
  }

  async doorToggle(args: DoorToggleArgs): Promise<QueuedReply> {
    this.record("doorToggle", args);
    const target = this.doorList.find((entry) => entry.objectKey === args.objectKey);
    if (!target) this.http("/action/door_toggle", "object_not_found", 404);
    if (args.op === "curtain_toggle" && !target.hasCurtain) this.http("/action/door_toggle", "no_curtain");
    if (args.preferSide === "inside" && target.insideSquare) {
      // the bridge walks onto the interior tile first; the fake moves the character there
      this.player.x = target.insideSquare.x + 0.5;
      this.player.y = target.insideSquare.y + 0.5;
      this.player.isOutside = false;
    }
    // the game drops a lock silently when the character stands on an exterior square (ISLockDoor.isValid)
    if (args.op === "lock" && this.player.isOutside) {
      return { ok: true, accepted: true, note: "the game refused the lock from an exterior square" };
    }
    this.queue("ISOpenCloseDoor", () => {
      if (args.op === "close") target.open = false;
      else if (args.op === "open") target.open = true;
      else if (args.op === "lock") target.locked = true;
      else if (args.op === "unlock") target.locked = false;
      else if (args.op === "curtain_toggle") target.curtainOpen = !target.curtainOpen;
    });
    return { ok: true, accepted: true };
  }

  async sneak(enabled: boolean): Promise<QueuedReply & { sneaking?: boolean; wasSneaking?: boolean }> {
    this.record("sneak", enabled);
    const was = this.player.sneaking === true;
    this.player.sneaking = enabled;
    this.bump();
    return { ok: true, accepted: true, sneaking: enabled, wasSneaking: was };
  }

  async equipBag(itemId: number): Promise<QueuedReply & { slot?: string; movedOut?: number; alreadyWorn?: boolean }> {
    this.record("equipBag", itemId);
    const bag = this.inventoryItems.find((entry) => entry.id === itemId);
    if (!bag) this.http("/action/equip_bag", "item_not_found", 404);
    if (!bag.bag) this.http("/action/equip_bag", "not_a_bag");
    const slot = bag.bag.canBeEquipped ?? "BACK";
    const previous = this.inventoryItems.find((entry) => entry.equipped && entry.bag !== undefined);
    if (previous === bag) return { ok: true, accepted: true, alreadyWorn: true, slot };
    if (previous) previous.equipped = false;
    bag.equipped = true;
    this.player.backBag = { name: bag.name, fullType: bag.fullType, capacity: bag.bag.capacity, weightReduction: bag.bag.weightReduction ?? 0 };
    this.bump();
    return { ok: true, accepted: true, slot, movedOut: 0 };
  }

  async readBook(itemId: number): Promise<QueuedReply> {
    this.record("readBook", itemId);
    this.queue("ISReadABook", () => undefined, 20);
    return { ok: true, accepted: true };
  }

  /** Clothing / shoes / a wearable container: the game's ISWearClothing, queued like a bag (bridge 0.5.1). */
  async wearItem(itemId: number): Promise<QueuedReply & { itemId?: number; name?: string; slot?: string; alreadyWorn?: boolean; replacing?: string | null }> {
    this.record("wearItem", itemId);
    const item = this.inventoryItems.find((entry) => entry.id === itemId);
    if (!item) this.http("/action/wear_item", "item_not_found", 404);
    if (item.bag) return this.equipBag(itemId);
    const slot = item.clothing?.bodyLocation;
    if (!slot) this.http("/action/wear_item", "not_equippable");
    if (item.equipped) return { ok: true, accepted: true, alreadyWorn: true, itemId, name: item.name, slot };
    this.queue("ISWearClothing", () => {
      item.equipped = true;
      this.bump();
    });
    return { ok: true, accepted: true, itemId, name: item.name, slot, replacing: null };
  }

  async chat(channel: "all" | "say" | "shout", text: string): Promise<QueuedReply> {
    this.record("chat", { channel, text });
    this.sentChat.push({ channel, text });
    return { ok: true };
  }

  async emote(name: string): Promise<QueuedReply> {
    this.record("emote", name);
    return { ok: true };
  }

  async uiWindows(): Promise<UiWindowsReply> {
    this.record("uiWindows");
    const windows = this.survivalGuideVisible ? [{ className: "SurvivalGuide", title: "Survival Guide", x: 160, y: 60, width: 1060, height: 655, dismissKey: "survival_guide" }] : [];
    return { ok: true, windows, survivalGuideVisible: this.survivalGuideVisible, showSurvivalGuideOption: this.showSurvivalGuideOption, dismissable: ["survival_guide"] };
  }

  async uiDismiss(target: "survival_guide", options: { persist?: boolean } = {}): Promise<UiDismissReply> {
    this.record("uiDismiss", { target, ...options });
    if (this.uiDismissMissing) this.http("/ui/dismiss", "not_found", 404);
    const wasVisible = this.survivalGuideVisible;
    const optionWas = this.showSurvivalGuideOption;
    this.survivalGuideVisible = false;
    this.showSurvivalGuideOption = false;
    return { ok: true, target, wasVisible, dismissed: wasVisible, optionWas, optionNow: false, persisted: options.persist === true };
  }

  async safeLogout(): Promise<QueuedReply> {
    this.record("safeLogout");
    // the real game takes seconds to tear the session down: it keeps reporting IngameState with a living player meanwhile
    if (this.logoutTeardownMs > 0) setTimeout(() => { this.gameState = "MainScreenState"; this.bump(); }, this.logoutTeardownMs);
    else this.gameState = "MainScreenState";
    this.bump();
    return { ok: true };
  }

  // ---- bridge 0.5.0: beds, sleep, weapons, melee, single-player worlds -------------------------------------------------

  /** Sleepable furniture the scans report (`/nearby/beds`). */
  bedList: BedEntry[] = [];
  /** Kills the character has made, what `/state.zombieKills` answers. */
  zombieKills = 0;
  /** `saveName`s passed to `/debug/new_singleplayer`. */
  newWorlds: string[] = [];
  /** How often `/debug/click_to_start` was accepted. */
  clicks = 0;
  /** Sleep takes this long to put the character under. */
  sleepMs = 30;
  /** Fatigue the character is left with after falling asleep (the real game drains it during the night). */
  sleepFatigueAfter = 0.1;

  /** A bed at `x,y` in the current building. */
  addBed(objectKey: string, bedType: string, x: number, y: number, extra: Partial<BedEntry> = {}) {
    this.bedList.push({ objectKey, name: bedType, x, y, z: this.player.z, bedType, inside: true, buildingDefId: this.player.buildingDefId ?? null, distance: Math.hypot(x - this.player.x, y - this.player.y), ...extra });
  }

  async beds(radius = 16, buildingDefId: string | null = null): Promise<BedsReply> {
    this.record("beds", { radius, buildingDefId });
    const list = this.bedList
      .filter((bed) => (buildingDefId ? bed.buildingDefId === buildingDefId : true))
      .map((bed) => ({ ...bed, distance: Math.hypot(bed.x - this.player.x, bed.y - this.player.y) }))
      .filter((bed) => bed.distance <= radius);
    return structuredClone({ ok: true as const, radius, count: list.length, beds: list });
  }

  async sleep(objectKey: string): Promise<SleepReply> {
    this.record("sleep", objectKey);
    const bed = this.bedList.find((entry) => entry.objectKey === objectKey);
    if (!bed) this.http("/action/sleep", "object_not_found", 404);
    if (this.player.isAsleep) return { ok: true, accepted: true, objectKey, alreadyAsleep: true };
    if (this.player.nearestZombies.some((zombie) => zombie.floor === this.player.z && zombie.distance <= 3)) this.http("/action/sleep", "not_safe");
    setTimeout(() => {
      this.player.isAsleep = true;
      // the game spends the night sleeping: the fatigue moodle drains while the character is under
      this.player.fatigue = this.sleepFatigueAfter;
      this.bump();
    }, this.sleepMs);
    return { ok: true, accepted: true, objectKey, bedType: bed.bedType, distance: bed.distance };
  }

  async equipWeapon(itemId: number): Promise<EquipWeaponReply> {
    this.record("equipWeapon", itemId);
    const item = this.inventoryItems.find((entry) => entry.id === itemId);
    if (!item) this.http("/action/equip_weapon", "item_not_found", 404);
    if (!item.weapon) this.http("/action/equip_weapon", "not_a_weapon");
    const weapon = item.weapon;
    const swap = (): void => {
      this.player.equippedWeapon = { id: item.id, name: item.name, fullType: item.fullType, maxDamage: weapon.maxDamage ?? 0, maxRange: weapon.maxRange ?? 1, condition: weapon.condition ?? 100, conditionMax: weapon.conditionMax ?? 100, twoHanded: weapon.twoHanded ?? false, ranged: weapon.ranged ?? false };
      // the game's melee reach follows the weapon in the hands (`getMaxRange() * getRangeMod()`)
      this.player.meleeReach = weapon.maxRange ?? this.player.meleeReach;
    };
    // `equipMs` > 0: the real game's timed ISEquipWeaponAction (a queued action, `busy` for its length); 0: instant
    if (this.equipMs > 0) this.queue("ISEquipWeaponAction", swap, this.equipMs);
    else swap();
    this.bump();
    return { ok: true, accepted: true, itemId, name: item.name, fullType: item.fullType, twoHanded: item.weapon.twoHanded ?? false, ranged: item.weapon.ranged ?? false };
  }


  async newSingleplayer(request: NewSingleplayerRequest): Promise<NewSingleplayerReply> {
    this.record("newSingleplayer", request);
    this.newWorlds.push(request.saveName);
    this.gameState = "GameLoadingState";
    this.bump();
    return { ok: true, started: true, saveName: request.saveName, preset: request.preset ?? "Apocalypse", spawnRegion: request.spawnRegion ?? null };
  }

  async clickToStart(): Promise<ClickToStartReply> {
    this.record("clickToStart");
    if (this.gameState !== "GameLoadingState") this.http("/debug/click_to_start", "not_loading");
    this.clicks += 1;
    this.gameState = "IngameState";
    this.bump();
    return { ok: true, clicked: true, loadingDone: true, waitingForClick: true };
  }

  // ---- bridge 0.6.0: generic native interaction + crafting ----------------------------------------------------------

  /** The menu the game would build for a target, by `targetKey` (`item:<id>` / `world:<x>,<y>`). */
  interactMenus = new Map<string, InteractOption[]>();
  /** What an entry does when it is clicked (by `fn`): the world change a test can look at. */
  interactEffects = new Map<string, () => void>();
  /** Entries that open a window (by `fn`): className / title. */
  interactWindows = new Map<string, { className: string; title: string }>();
  /** Entries that queue a timed action (by `fn`): the action type and how long it runs. */
  interactQueues = new Map<string, { type: string; ms: number }>();
  /** The next invokes fail with these bridge error codes (consumed in order), with optional detail. */
  interactFailures: Array<{ code: string; detail?: Record<string, unknown> }> = [];
  /** HUD windows that are always up: a close for a token must never touch them. */
  hudWindows = ["ISInventoryPage", "ISEquippedItem", "ISHotbar"];
  /** Windows open right now: the HUD plus whatever the interactions opened (token → window). */
  openWindows: Array<{ className: string; title: string; token: string | null }> = this.hudWindows.map((className) => ({ className, title: "", token: null }));
  closedTokens: string[] = [];
  private tokenCounter = 0;

  static targetKey(target: InteractTarget): string {
    return target.kind === "item" ? `item:${target.itemId}` : `world:${target.x},${target.y}`;
  }

  async interactOptions(request: InteractOptionsRequest): Promise<InteractOptionsReply> {
    this.record("interactOptions", request);
    const menu = this.interactMenus.get(FakeBridge.targetKey(request.target));
    if (!menu) this.http("/interact/options", "target_not_found", 404);
    const count = (list: InteractOption[]): number => list.reduce((sum, entry) => sum + 1 + count(entry.children), 0);
    return structuredClone({ ok: true as const, ms: 1, floorZ: this.player.z, digest: "fake", count: count(menu), options: menu });
  }

  async interactInvoke(request: InteractInvokeRequest): Promise<InteractInvokeReply> {
    this.record("interactInvoke", request);
    const failure = this.interactFailures.shift();
    if (failure) throw new BridgeError("http", "/interact/invoke", failure.code, 409, failure.code, failure.detail);
    const menu = this.interactMenus.get(FakeBridge.targetKey(request.target));
    if (!menu) this.http("/interact/invoke", "target_not_found", 404);
    let entry: InteractOption | undefined;
    let level = menu;
    for (const [depth, index] of request.path.entries()) {
      entry = level[index - 1] ?? level.find((candidate) => candidate.path.at(-1) === index);
      if (!entry) this.http("/interact/invoke", "option_changed");
      if (depth < request.path.length - 1) level = entry.children;
    }
    if (!entry || entry.fn !== request.expectFn) this.http("/interact/invoke", "option_changed");
    if (entry.class === "needs_cursor" || entry.class === "needs_input") {
      // bridge 0.6.1: an entry that waits for the mouse, the keyboard or a dialog is clicked only when what it waits for is handed over
      const fed = (entry.needs === "confirm" && request.confirm === true) || (entry.needs === "inputText" && request.inputText !== undefined) || (entry.needs === "placeAt" && request.placeAt !== undefined);
      if (!fed) this.http("/interact/invoke", "unsupported_interactive_input");
    }
    if (!entry.available) throw new BridgeError("http", "/interact/invoke", "not_available", 409, "not_available", { reason: entry.reason ?? undefined });
    const fn = entry.fn!;
    const queued = this.interactQueues.get(fn);
    const windowSpec = this.interactWindows.get(fn);
    const token = windowSpec || queued ? `ui-${++this.tokenCounter}` : null;
    if (windowSpec) this.openWindows.push({ ...windowSpec, token });
    const effect = this.interactEffects.get(fn);
    if (queued) this.queue(queued.type, () => effect?.(), queued.ms);
    else effect?.();
    this.bump();
    const fed = [request.confirm === true && entry.needs === "confirm" ? "confirm" : null, request.inputText !== undefined && entry.needs === "inputText" ? "inputText" : null, request.placeAt !== undefined && entry.needs === "placeAt" ? "placeAt" : null].filter((value): value is string => value !== null);
    return { ok: true, accepted: true, fn, label: entry.label, class: entry.class, queue: queued ? [queued.type] : [], instant: !queued, uiToken: token, openedUi: windowSpec ? [windowSpec] : [], fed, ovenFeedPending: entry.needs === "oven" };
  }

  /** What the stove dial reports for a token (set by a test); until then the report is not there yet. */
  uiStatusFeeds = new Map<string, Record<string, unknown>>();

  async interactUiStatus(token: string): Promise<InteractUiStatusReply> {
    this.record("interactUiStatus", token);
    const windows = this.openWindows.filter((window) => window.token === token).map(({ className, title }) => ({ className, title }));
    return { ok: true, token, found: windows.length > 0 || this.uiStatusFeeds.has(token), pending: 0, windows, feed: this.uiStatusFeeds.get(token) ?? null };
  }

  async interactCloseUi(token: string): Promise<InteractCloseUiReply> {
    this.record("interactCloseUi", token);
    this.closedTokens.push(token);
    const closed = this.openWindows.filter((window) => window.token === token).map(({ className, title }) => ({ className, title }));
    this.openWindows = this.openWindows.filter((window) => window.token !== token);
    return { ok: true, token, found: closed.length > 0, closed };
  }

  /** Recipes the character can see; `canPerform` ones are the ones craftStart accepts. */
  craftRecipeList: CraftRecipeEntry[] = [];
  /** What finishing a craft does to the world (by recipe name). */
  craftEffects = new Map<string, () => void>();

  async craftRecipes(scope: CraftScope = "available", limit = 40): Promise<CraftRecipesReply> {
    this.record("craftRecipes", { scope, limit });
    const list = this.craftRecipeList.filter((recipe) => scope === "available" || recipe.canPerform);
    return { ok: true, scope, total: 965, valid: this.craftRecipeList.length, canPerform: this.craftRecipeList.filter((recipe) => recipe.canPerform).length, available: this.craftRecipeList.length, count: Math.min(limit, list.length), truncated: list.length > limit, ms: 1, recipes: structuredClone(list.slice(0, limit)) };
  }

  async craftStart(recipe: string, keyItemId?: number): Promise<CraftStartReply> {
    this.record("craftStart", { recipe, keyItemId });
    const known = this.craftRecipeList.find((entry) => entry.name === recipe);
    if (!known) this.http("/craft/start", "recipe_not_found", 404);
    if (!known.canPerform) this.http("/craft/start", "cannot_perform");
    this.queue("ISHandcraftAction", () => this.craftEffects.get(recipe)?.(), Math.max(this.actionMs, known.timeTicks));
    return { ok: true, recipe, accepted: true, queue: ["ISHandcraftAction"], keyItem: null };
  }
}
