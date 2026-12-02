/** Shapes of the Java Bridge replies (docs/bridge-api.md). Only fields the runtime reads are typed. */

export type MoveStatus = "idle" | "moving" | "arrived" | "aborted_zombie" | "aborted_stuck" | "failed";

export interface ActiveMove {
  status: MoveStatus;
  reason?: string;
  moveId?: number;
  target?: { x: number; y: number; z: number };
  minZombieClearance?: number;
  /** How close counts as arrived (`walk_to.arrivalRadius`, bridge 0.5.1); 1.6 when the bridge does not report it. */
  arrivalRadius?: number;
  elapsedMs?: number;
  distanceRemaining?: number;
  closestZombieSeen?: number;
  /** Why a walk ended stuck or short (bridge 0.5.2): the pack against the body's limit, and whether the target tile itself is free. */
  diagnosis?: { weightRatio?: number; overweight?: boolean; targetTileLoaded?: boolean; targetTileFree?: boolean; playerTile?: { x: number; y: number } };
  ignoreWalledZombies?: boolean;
}

export interface ZombieSighting {
  /** `IsoZombie.zombieId`, what `/action/attack.targetId` takes (bridge 0.5.0). */
  id?: number;
  distance: number;
  x: number;
  y: number;
  /** Floor (z level) the zombie is on. */
  floor: number;
  /** On the ground (bridge 0.5.0): the one to stomp, and a shove target. */
  knockedDown?: boolean;
  targetsPlayer: boolean;
  /** In the player's own building. Absent on bridges older than M2.5 (treated as unknown). */
  sameBuilding?: boolean;
  sameRoom?: boolean;
  /** Clear line of sight (LosUtil.lineClear is not Blocked). */
  visible?: boolean;
  /**
   * A swing could reach it right now, by the game's own test (`isMeleeAttackRange` + line of sight clear of a closed
   * door / window / wall), bridge 0.5.1. Absent on older bridges.
   */
  meleeReachable?: boolean;
}

/** The helicopter event as `/state.helicopter` reports it (bridge 0.7.5): where it is, how far from the character, and whether it follows them. */
export interface HelicopterSighting { active: boolean; targetPlayer?: boolean; dist?: number; x?: number; y?: number }

export interface InjuryEntry {
  part: string;
  bleeding?: boolean;
  scratched?: boolean;
  cut?: boolean;
  deepWounded?: boolean;
  bitten?: boolean;
  burnt?: boolean;
  infected?: boolean;
  stitched?: boolean;
  bandaged?: boolean;
  /** A shard still in the part (`BodyPart.haveGlass`, bridge 0.7.3): it has to come out with tweezers or bare hands. */
  haveGlass?: boolean;
  /** `BodyPart.getFractureTime() > 0` (bridge 0.7.3). */
  fractured?: boolean;
  /** A splint on the part (`BodyPart.isSplint`, bridge 0.7.3). */
  splint?: boolean;
  /** The dressing has gone dirty (`BodyPart.isBandageDirty`, bridge 0.7.3). */
  bandageDirty?: boolean;
  /** How long the part still bleeds on the game's own clock (`BodyPart.getBleedingTime`, bridge 0.7.4); 0 = run out. */
  bleedingTime?: number;
  /** How long a deep wound still has to close (`BodyPart.getDeepWoundTime`, bridge 0.7.4): > 0 is not a healed part. */
  deepWoundTime?: number;
  /** The wound itself is infected (`BodyPart.isInfectedWound`, bridge 0.7.4; the zombie infection is `infected`). */
  woundInfected?: boolean;
  bandageLife?: number;
  pain?: number;
  health?: number;
}

export interface QueuedAction {
  position: number;
  type: string;
  started?: boolean;
  progress?: number;
  maxTime?: number;
}

/** The weapon in the character's hands (bridge 0.5.0 `/state.equippedWeapon`). */
export interface EquippedWeapon {
  id: number;
  name: string;
  fullType: string;
  maxDamage: number;
  maxRange: number;
  condition: number;
  conditionMax: number;
  twoHanded: boolean;
  ranged: boolean;
}

export interface PlayerState {
  ok: true;
  name: string;
  username: string;
  onlineId: number;
  /** Single-player (no server): `false` (bridge 0.5.0). */
  multiplayer?: boolean;
  /** The local character is dead (bridge 0.5.0; `/state` itself answers 409 `player_dead` while dead). */
  playerDead?: boolean;
  /** Asleep in a bed (`IsoGameCharacter.isAsleep`, bridge 0.5.0). */
  isAsleep?: boolean;
  /** Class of the placement / build cursor the character is dragging right now (bridge 0.6.1); null / absent when there is none. */
  placementCursor?: string | null;
  /** Lifetime kills of this character (`IsoGameCharacter.getZombieKills`, bridge 0.5.0). */
  zombieKills?: number;
  /** What is in the hands (bridge 0.5.0); null when bare-handed. */
  equippedWeapon?: EquippedWeapon | null;
  /**
   * How far the hands reach in melee (`getMaxRange() * getRangeMod()`, bare hands 1.1), bridge 0.5.1. A swing outside
   * this is a whiff the game does not register, so this is where a fight has to stop walking. Absent on older bridges.
   */
  meleeReach?: number;
  x: number;
  y: number;
  z: number;
  isOutside: boolean;
  roomName: string | null;
  /** `IsoBuilding.getID()` of the building the character stands in — a runtime handle, not stable across restarts. */
  buildingId: number | null;
  /** `BuildingDef.getID()` (bridge 0.4.2), the map-stable id as a decimal string; null outdoors. */
  buildingDefId?: string | null;
  sitting: boolean;
  running: boolean;
  /** Crouched (bridge 0.4.0). Absent on older bridges. */
  sneaking?: boolean;
  /** The backpack worn on the back (bridge 0.4.0); null when nothing is worn there. */
  backBag?: BackBagInfo | null;
  health: number;
  bodyHealth: number;
  hunger: number;
  thirst: number;
  fatigue: number;
  endurance: number;
  stress: number;
  pain: number;
  inventoryWeight: number;
  maxWeight: number;
  /**
   * Wear left on the worn shoes (`ItemBodyLocation.SHOES`) — bridge 0.7.4: null = nothing on the feet, 0 = worn through.
   * Both are bare feet to the engine (`IsoPlayer.updateFootInjuries`): walking outdoors or on broken glass keeps cutting them.
   */
  shoesCondition?: number | null;
  injuries: InjuryEntry[];
  /**
   * The lone helicopter event (bridge 0.7.5): `active` while the chopper is in the sky, with its own distance from the
   * character, where it is, and whether the character is the one it is following. Absent on an older bridge.
   */
  helicopter?: HelicopterSighting | null;
  gameTime: string;
  /** Fractional hour of day, 0..24. */
  timeOfDay: number;
  day: number;
  /** World day, 1 = the first 24 h of the world (M2.5 bridge). Older bridges: derive from daysSurvived. */
  gameDay?: number;
  daysSurvived: number;
  zombieCount: number;
  nearestZombies: ZombieSighting[];
  nearbyPlayers: Array<{ username: string; name: string; x: number; y: number; z: number; distance: number }>;
  currentActions: QueuedAction[];
  /** Bridge 0.6.2: how many timed actions the game's queue has taken from the local player since the bridge started (monotonic cursor). Absent on older bridges. */
  actionSeq?: number;
  /** Bridge 0.6.2: how the last (up to 10) queued actions really ended, oldest first. Absent on older bridges. */
  recentActions?: ActionEnd[];
  activeMove: ActiveMove;
}

/** One entry of `/state.recentActions`: the engine's own verdict on a timed action (`perform` ran / `stop` ran / it left the queue silently). */
export interface ActionEnd {
  /** The `actionSeq` the action was given when it entered the queue. */
  seq: number;
  type: string;
  /** `completed`: `perform()` ran. `cancelled`: it was stopped, or dropped from the queue unfinished. `invalid`: the engine stopped it because `isValid()` is false. */
  outcome: "completed" | "cancelled" | "invalid";
  tick: number;
}

export interface BridgeHealth {
  ok: true;
  agent: { name: string; version: string; status: string; uptimeMs: number };
  gameVersion: string | null;
  gameState: string;
  inGame: boolean;
  /** Single-player client (`GameClient.client` false), bridge 0.5.0. */
  multiplayer?: boolean;
  /** The local character is dead; the rest of the reply stays valid (bridge 0.5.0). */
  playerDead?: boolean;
  /** Kill count of the (dead or living) character, bridge 0.5.0. */
  zombieKills?: number;
  tick: number;
  stateSeq: number;
  msSinceLastTick: number;
  mainThreadResponsive: boolean;
  /** The game's average frames per second (`GameWindow.averageFPS`, bridge 0.6.1). */
  fps?: number;
  connection: {
    multiplayer: boolean;
    connected: boolean;
    serverIp: string | null;
    serverPort: number;
    serverName: string | null;
    username: string | null;
    serverDisconnected: boolean;
    disconnectReason: string | null;
  };
}

export interface ItemFood {
  hungerChange?: number;
  thirstChange?: number;
  calories?: number;
  cooked?: boolean;
  burnt?: boolean;
  rotten?: boolean;
  dangerousUncooked?: boolean;
  poison?: boolean;
  tainted?: boolean;
  frozen?: boolean;
  sealed?: boolean;
  ageDays?: number;
}

export interface ItemFluid {
  amount?: number;
  capacity?: number;
  primary?: string;
  waterSource?: boolean;
  cleanWater?: boolean;
  tainted?: boolean;
  poisonous?: boolean;
}

export interface GameItem {
  id: number;
  fullType: string;
  name: string;
  category: string;
  weight: number;
  container: string;
  equipped: boolean;
  favorite: boolean;
  food?: ItemFood;
  fluid?: ItemFluid;
  drainable?: { usesLeft: number };
  medical?: { canBandage?: boolean; bandagePower?: number; alcoholic?: boolean };
  book?: { pages?: number; pagesRead?: number; alreadyRead?: boolean; skill?: string; skillLevel?: number };
  /** An InventoryContainer: its own storage, and the body slot it is worn in (bridge 0.4.0 adds weightReduction/canBeEquipped). */
  bag?: { capacity: number; key: string; weightReduction?: number; canBeEquipped?: string | null };
  /** A HandWeapon (bridge 0.5.0): what the melee scoring in `skills/combat.ts` needs. */
  weapon?: { maxDamage?: number; minDamage?: number; maxRange?: number; condition?: number; conditionMax?: number; twoHanded?: boolean; ranged?: boolean };
  /** A piece of clothing (bridge 0.5.1): the body slot `wear_item` puts it in. */
  clothing?: {
    bodyLocation?: string | null;
    dirtiness?: number;
    bloodLevel?: number;
    /** 0..100, bridge 0.6.0 */
    wetness?: number;
    /** Wear left (bridge 0.7.4): shoes at 0 are bare feet to the engine on broken glass. */
    condition?: number;
    conditionMax?: number;
    /** Holes in the garment (`Clothing.getHolesNumber`, bridge 0.7.4): it keeps less off the body. */
    holes?: number;
  };
  /** The craft recipe that tears this carried, not-worn item into rags (`RipClothing` / `RipSheets`), bridge 0.5.2. */
  rippable?: "RipClothing" | "RipSheets";
  /** A garment on the body that `rip_clothing{allowEquipped:true}` would take off and tear (bridge 0.5.3; never shoes, bags or hats). */
  rippableWorn?: "RipClothing";
}

/** `POST /action/rip_clothing` (bridge 0.5.2): what the game was asked to tear, and what should come out. */
export interface RipClothingReply extends QueuedReply {
  itemId: number;
  itemName: string;
  /** 0.5.3: `rip` = the craft was queued; `unequip` = the garment was worn, its take-off was queued and the call has to be repeated once the queue is idle. */
  step?: "rip" | "unequip";
  ripAfterUnequip?: boolean;
  recipe: "RipClothing" | "RipSheets" | string;
  expectedOutput?: { fullType: string; count: number | null; note?: string; coveredParts?: number; holes?: number; patches?: number; dirtiness?: number };
}

/** The backpack in the game's own back slot (bridge 0.4.0 `/state.backBag`). */
export interface BackBagInfo {
  name: string;
  fullType: string;
  capacity: number;
  effectiveCapacity?: number;
  weightReduction: number;
}

export interface InventoryContainerInfo {
  key: string;
  name: string;
  itemCount: number;
  weight: number;
  capacity: number;
}

export interface InventorySnapshot {
  ok: true;
  weight: number;
  maxWeight: number;
  containers: InventoryContainerInfo[];
  itemCount: number;
  items: GameItem[];
}

export interface WorldContainer {
  containerKey: string;
  type: string;
  object: string;
  sprite?: string;
  x: number;
  y: number;
  z: number;
  distance: number;
  explored: boolean;
  itemsPending: boolean;
  capacity: number;
  itemCount: number;
  items: GameItem[];
  /** Vehicle containers only (includeVehicles). */
  vehicleId?: number;
  partId?: string;
  vehicleName?: string;
  locked?: boolean;
  doorOpen?: boolean;
  accessibleNow?: boolean;
  interactX?: number | null;
  interactY?: number | null;
}

export interface ContainersOptions {
  /** Pile up loose floor items per tile as loor:x,y,z pseudo containers. */
  includeFloor?: boolean;
  /** Vehicle trunks/glove boxes/seats as ehicle:<id>:<part> containers. */
  includeVehicles?: boolean;
  /** Dead bodies on nearby tiles as `corpse:x,y,z:i` containers (bridge 0.5.3): their clothing can be taken and torn into rags. */
  includeCorpses?: boolean;
}

export interface ContainersReply {
  ok: true;
  radius: number;
  count: number;
  containers: WorldContainer[];
}

export interface DoorEntry {
  objectKey: string;
  type: "door" | "window" | string;
  class: string;
  x: number;
  y: number;
  z: number;
  north: boolean;
  open: boolean;
  locked: boolean;
  barricaded: boolean;
  /** Glass window the bridge may climb through (unlocked, not barricaded, not smashed). */
  climbable?: boolean;
  /** A smashed window (`IsoWindow.isSmashed`, bridge 0.7.4). */
  smashed?: boolean;
  /** The glass has been cleared out of the frame (`IsoWindow.isGlassRemoved`, bridge 0.7.4): a smashed window with the
   * glass still in it is no way through — climbing it cuts the body open. */
  glassRemoved?: boolean;
  exterior: boolean | null;
  hasCurtain: boolean;
  curtainOpen: boolean;
  distance: number;
  /** Building the opening belongs to (bridge 0.4.0). */
  buildingId?: number | null;
  /** Map-stable `BuildingDef.getID()` of that building (bridge 0.4.2), as a decimal string. */
  buildingDefId?: string | null;
  /** The tile on the interior side of the opening, when one exists (bridge 0.4.0). */
  insideSquare?: { x: number; y: number; z: number } | null;
}

export interface DoorsReply {
  ok: true;
  radius: number;
  count: number;
  doors: DoorEntry[];
  /** Echo of the building the list was scanned for (bridge 0.4.0 `buildingId` query). */
  buildingId?: number | null;
  /** Echo of the `buildingDefId` query / the map-stable definition id of the building listed (bridge 0.4.2). */
  buildingDefId?: string | null;
  defId?: number;
  z?: number;
}

export interface DoorsQuery {
  /** Every opening of one building on the player's floor (front door included), instead of a radius scan. */
  buildingId?: number | null;
  /** Same query by the map-stable `BuildingDef.getID()` (bridge 0.4.2); wins over `buildingId` when both are set. */
  buildingDefId?: string | null;
}

export type PreferredSide = "any" | "inside";

export interface DoorToggleArgs {
  objectKey: string;
  op: DoorOp;
  /** "inside" walks onto the interior tile before closing/locking (never shut yourself out). */
  preferSide?: PreferredSide;
}

export interface ChatMessage {
  seq: number;
  time: string;
  channel: string;
  author: string;
  text: string;
  serverAlert: boolean;
}

export interface ChatReply {
  ok: true;
  lastSeq: number;
  count: number;
  messages: ChatMessage[];
}

export interface WalkRequest {
  x: number;
  y: number;
  z?: number;
  minZombieClearance?: number;
  /** How close to the target counts as arrived (bridge 0.5.1); the bridge's own default is 1.6 tiles. */
  arrivalRadius?: number;
  run?: boolean;
  /** Default true: a zombie behind a wall outside the player's building does not abort the walk. */
  ignoreWalledZombies?: boolean;
  timeoutMs?: number;
  wait?: boolean;
}

export interface WalkReply extends ActiveMove {
  ok: true;
}

export interface QueuedReply {
  ok: true;
  accepted?: boolean;
  note?: string;
  queued?: unknown[];
  [extra: string]: unknown;
}

export interface BuildingEntrance {
  objectKey: string;
  type: "door" | "window" | string;
  x: number;
  y: number;
  z: number;
  open: boolean;
  locked: boolean;
  barricaded: boolean;
  climbable: boolean;
}

export interface BuildingEntry {
  /** /state.buildingId of the loaded building; null while nothing of it is loaded. */
  buildingId: number | null;
  /** Map-stable id of the building definition (number form, legacy). */
  defId: number;
  /** The same map-stable id as the decimal string /state.buildingDefId reports (bridge 0.4.2). */
  buildingDefId?: string;
  /** Alias of buildingDefId on bridge 0.4.2 (the building's `id` in the listing). */
  id?: string;
  residential: boolean;
  loaded: boolean;
  playerInside: boolean;
  roomTypes: Record<string, number>;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  centerX: number;
  centerY: number;
  distance: number;
  distanceToCenter: number;
  zombiesInside: number;
  zombiesAround6: number;
  entrances: { doors: number; doorsUnlocked: number; windows: number; windowsClimbable: number; list: BuildingEntrance[] };
}

export interface BuildingsReply {
  ok: true;
  radius: number;
  count: number;
  skippedUnloaded?: number;
  buildings: BuildingEntry[];
}

export interface TvChannel {
  frequency: number;
  name: string;
}

export interface TvEntry {
  objectKey: string;
  name?: string;
  x: number;
  y: number;
  z: number;
  distance: number;
  on: boolean;
  powered: boolean;
  batteryPowered?: boolean;
  volume: number;
  frequency: number;
  channelName: string | null;
  minChannel?: number;
  maxChannel?: number;
  channels: TvChannel[];
}

export interface TvsReply {
  ok: true;
  radius: number;
  count: number;
  tvs: TvEntry[];
}

/** `GET /nearby/fixtures` (bridge 0.6.0): a functional, non-container piece of furniture on the character's floor. */
export interface FixtureEntry {
  kind: "water" | "stove" | "fireplace" | "light_switch" | "washer" | "dryer" | "generator" | string;
  name: string;
  x: number;
  y: number;
  z: number;
  distance: number;
  /** Short words in the game's own terms (开着 / 亮着 / 有水 3.2/10 …). */
  state: string;
}

export interface FixturesReply {
  ok: true;
  radius: number;
  count: number;
  fixtures: FixtureEntry[];
}

export interface TvRequest {
  objectKey: string;
  power?: boolean;
  /** 0..1 */
  volume?: number;
  /** Channel name fragment or frequency. */
  channel?: string | number;
}

export interface UiWindowEntry {
  className: string;
  title: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Set only for windows the bridge is allowed to close (`survival_guide`). */
  dismissKey: string | null;
}

export interface UiWindowsReply {
  ok: true;
  windows: UiWindowEntry[];
  survivalGuideVisible: boolean;
  showSurvivalGuideOption: boolean;
  dismissable: string[];
}

/** The one thing the bridge may close without being asked by a person. */
export type DismissTarget = "survival_guide";

export interface UiDismissReply {
  ok: true;
  target: DismissTarget;
  wasVisible: boolean;
  dismissed: boolean;
  optionWas: boolean;
  optionNow: boolean;
  persisted: boolean;
}

export type DoorOp = "open" | "close" | "toggle" | "lock" | "unlock" | "curtain_toggle";

/** A sleepable piece of furniture (bridge 0.5.0 `GET /nearby/beds`). */
export interface BedEntry {
  objectKey: string;
  name: string | null;
  x: number;
  y: number;
  z: number;
  /** The map's own `BedType` property (`goodBed`, `averageBed`, `badBed`, …), what the sleep quality is read from. */
  bedType: string;
  inside: boolean;
  buildingDefId: string | null;
  distance: number;
}

export interface BedsReply {
  ok: true;
  radius: number;
  count: number;
  beds: BedEntry[];
}

export interface SleepReply {
  ok: true;
  accepted: boolean;
  objectKey: string;
  bedType?: string;
  distance?: number;
  alreadyAsleep?: boolean;
  note?: string;
}

export interface EquipWeaponReply {
  ok: true;
  accepted: boolean;
  itemId: number;
  name: string;
  fullType?: string;
  twoHanded: boolean;
  ranged: boolean;
}

export interface NewSingleplayerRequest {
  saveName: string;
  preset?: "Apocalypse" | "Outbreak" | "Extinction" | "Rising" | "Sandbox";
  spawnRegion?: string;
  forename?: string;
  surname?: string;
}

export interface NewSingleplayerReply {
  ok: true;
  started: boolean;
  saveName: string;
  preset: string;
  spawnRegion: string | null;
  note?: string;
}

export interface ClickToStartReply {
  ok: true;
  clicked: boolean;
  loadingDone: boolean;
  waitingForClick: boolean;
  note?: string;
}

// ---- bridge 0.6.0: generic native interaction + the B42 craft system ------------------------------------------------

export type InteractTarget = { kind: "item"; itemId: number } | { kind: "world"; x: number; y: number; z?: number };

/** What a menu entry does: `direct` queues an action, `panel` opens a display / work window, `destructive` breaks something for real, `needs_cursor` / `needs_input` wait for the mouse or the keyboard (not clicked), `group` is a submenu header. */
export type InteractClass = "direct" | "panel" | "destructive" | "needs_cursor" | "needs_input" | "group";

/** What an entry that waits for the mouse or the keyboard can be fed (bridge 0.6.1): a yes/no dialog, a text, a square to place on, the stove dial. */
export type InteractNeeds = "confirm" | "inputText" | "placeAt" | "oven";

export interface InteractOption {
  /** 1-based index of the entry at each menu level, from the root down. */
  path: number[];
  label: string;
  /** The game function the entry runs (null for a submenu header). */
  fn: string | null;
  class: InteractClass;
  /** Set when the entry can be fed what it waits for (bridge 0.6.1; `oven` is optional, the others are required to click it). */
  needs?: InteractNeeds | null;
  available: boolean;
  /** Why an unavailable entry is greyed out (the game's own tooltip). */
  reason: string | null;
  truncated?: boolean;
  children: InteractOption[];
}

export interface InteractOptionsReply {
  ok: true;
  ms: number;
  floorZ: number;
  digest: string;
  count: number;
  options: InteractOption[];
}

export interface InteractOptionsRequest {
  target: InteractTarget;
  maxDepth?: number;
  includeUnavailable?: boolean;
}

export interface OvenFeed {
  /** Press the dial's on/off button (default true); false only shows the dial. */
  toggle?: boolean;
  /** Press it only when the stove is not already in that state. */
  want?: "on" | "off";
  /** Temperature knob value, 0..300. */
  temp?: number;
  /** Timer knob in minutes, 0..120. */
  timer?: number;
}

export interface InteractInvokeRequest {
  target: InteractTarget;
  path: number[];
  expectFn: string;
  digest?: string;
  /** Answer a yes/no dialog (`onSleep`) with yes (bridge 0.6.1). */
  confirm?: boolean;
  /** Type into a text box and press OK (bridge 0.6.1). */
  inputText?: string;
  /** Square a placement cursor drops the item on (bridge 0.6.1); validated with the cursor's own `isValid` first. */
  placeAt?: { x: number; y: number; z?: number };
  /** Values for the stove dial (bridge 0.6.1). */
  oven?: OvenFeed;
}

export interface OpenedUi {
  className: string;
  title: string;
}

export interface InteractInvokeReply {
  ok: true;
  accepted: boolean;
  fn: string | null;
  label: string;
  class: InteractClass;
  /** The game's action queue right after the click. */
  queue: string[];
  /** Nothing was queued: the effect (if any) already happened. */
  instant: boolean;
  /** Names the windows THIS click opened (and the actions it queued, which may open one later); null when there is nothing to close. */
  uiToken: string | null;
  openedUi: OpenedUi[];
  /** What was fed to the entry (`confirm`, `inputText`, `placeAt`), bridge 0.6.1. */
  fed?: string[];
  /** The stove dial opens later (after the walk); its values are applied the moment it exists: look at `interactUiStatus`. */
  ovenFeedPending?: boolean;
  ms?: number;
}

/** `POST /interact/ui_status` (bridge 0.6.1): how the operation behind a token stands. */
export interface InteractUiStatusReply {
  ok: true;
  token: string;
  found: boolean;
  /** Actions of that operation still in the queue. */
  pending?: number;
  windows?: OpenedUi[];
  /** What the stove dial did when it opened: `{ pressed, activatedBefore, activatedAfter, temp, timer, powered }`. */
  feed?: Record<string, unknown> | null;
}

export interface InteractCloseUiReply {
  ok: true;
  token: string;
  found: boolean;
  closed: OpenedUi[];
}

export type CraftScope = "available" | "canPerform";

export interface CraftRecipeEntry {
  name: string;
  displayName: string;
  category: string;
  timeTicks: number;
  canPerform: boolean;
  inputsSummary: string;
  outputsSummary: string;
}

export interface CraftRecipesReply {
  ok: true;
  scope: CraftScope;
  total: number;
  valid: number;
  canPerform: number;
  available: number;
  count: number;
  truncated: boolean;
  ms: number;
  recipes: CraftRecipeEntry[];
}

export interface CraftStartReply {
  ok: true;
  recipe: string;
  accepted: boolean;
  queue: string[];
  keyItem: string | null;
}
// ---- bridge 0.7.0: the 60 Hz cerebellum (`/ctl/*`) and the semantic space reports -------------------------------------------

export type CtlKind = "combat" | "navigate" | "idle";
export type CombatStance = "clear_pocket" | "lure_to_fence" | "hold_doorway" | "peel_retreat";
export type NavVerb = "enter_building" | "go_room" | "approach" | "head" | "goto";
export type Compass = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

/** `POST /ctl/intent` body (CerebellumApi / Intent.java): an immutable order that lives only as long as its lease (`ttlMs`) is renewed. */
export interface CtlIntentRequest {
  kind: CtlKind;
  /** The combat stance, or the navigation verb for `navigate`. */
  stance?: CombatStance | NavVerb;
  anchor?: Record<string, unknown>;
  params?: Record<string, unknown>;
  ttlMs?: number;
}

export interface CtlIntentReply {
  ok: true;
  accepted: boolean;
  seq: number;
  kind: CtlKind;
  stance: string;
  ttlMs: number;
  note?: string;
}

/** An order as `/ctl/state` echoes it (`Intent.toJson`). */
export interface CtlIntentView {
  seq: number;
  kind: CtlKind;
  stance: string;
  anchor: Record<string, unknown>;
  params: Record<string, unknown>;
  ttlMs: number;
}

export interface CtlPocketZombie {
  id: number;
  x: number;
  y: number;
  dist: number;
  prone: boolean;
  crawling?: boolean;
  climbing?: boolean;
  steppedOn?: boolean;
  /** Standing and either inside arm's reach, vaulting, or closing in (a zombie standing still five tiles off is not live). */
  live?: boolean;
  speedType?: number;
  vx?: number;
  vy?: number;
}

/** `Combat.stats()`; `fused` + `fuseReason` (`stamina`, `bleeding`, `too_many:<n>`, `retreat_blocked`, `trapped_indoors`) are what wake the thinking layer. */
export interface CtlCombatStats {
  stance: string;
  phase: number;
  phaseName: string;
  fused: boolean;
  fuseReason: string;
  swings: number;
  shoves: number;
  chops: number;
  stomps: number;
  hitsObserved: number;
  predictionVetoes?: number;
  predictionBackoffs?: number;
  leadPreSwings?: number;
  fencePins?: number;
  fenceLungeVaults?: number;
  fenceOtherVaults?: number;
  retreatFrames?: number;
  steppedOnFrames?: number;
  facingSnaps?: number;
  pinnedEvents?: number;
  lineUpFrames?: number;
  /** peel_retreat: shoves of a zombie inside bite distance while retreating. */
  guardShoves?: number;
  /** peel_retreat inside a building: exit routes planned through the nearest door / window. */
  exitRoutes?: number;
  /** Times the going-nowhere watch turned the retreat into close defence. */
  trapped?: number;
  brawl?: boolean;
  /** Frames the fallen were finished ahead of a standing zombie that was not a live threat. */
  harvestOverrideFrames?: number;
  damageEvents?: number;
  newBleedEvents?: number;
  weaponReach?: number;
  shoveReach?: number;
  bareHanded?: boolean;
  targetId?: number;
  retreatQuality?: number;
}

/** `Navigator.describe()`. `status` is idle | planning | moving | arrived | failed. */
export interface CtlNavigatorState {
  moveId: number;
  verb: string;
  status: "idle" | "planning" | "moving" | "arrived" | "failed";
  reason: string;
  distanceRemaining?: number;
  replans?: number;
  goalAdjustedTo?: { x: number; y: number };
  planMicros?: number;
  planNodes?: number;
  planCost?: number;
  pathNodes?: number;
  waypointIndex?: number;
  headShortfall?: number;
  blockedBy?: string;
  blockedEdges?: unknown[];
}

export interface CtlEvent {
  seq: number;
  frame: number;
  atMs: number;
  /** `intent`, `release`, `fuse`, `fuse_cleared`, `peeled`, `pinned`, `fault`, `nav_*`, `fence_*`, `door_toggle`, `climb`, `damage`, `bleed_new`, ... */
  type: string;
  text: string;
}

/** `GET /ctl/state` (`Cerebellum.stateJson`). */
export interface CtlState {
  ok?: true;
  version: string;
  installed: boolean;
  armed: boolean;
  faulted: boolean;
  faultText: string;
  faults: number;
  paused: boolean;
  frame: number;
  humanGuard: boolean;
  humanTakeovers: number;
  /** null when the hand is free (never adopted, released, or finished). */
  intent: CtlIntentView | null;
  leaseRemainingMs: number;
  /** Why the hand was last given back: `nav_arrived`, `nav_failed`, `peeled`, `fuse_cleared`, `lease_expired`, `human_takeover`, `paused`, `dead`, `release_requested`, `uninstall`, ... */
  lastRelease: { reason: string; frame: number; atMs: number };
  fps: number;
  /**
   * The zombies the body can be reached by. `tracked` / `standing` / `prone` leave out the ones behind a solid wall or a shut door
   * (`walled`: counted, not in the pocket); `live` = standing and close or closing in; `active` = `live` + fallen ones within reach to finish.
   * A bridge older than the walled-off classification does not send the last three.
   */
  pocket: { tracked: number; standing: number; prone: number; walled?: number; live?: number; active?: number; nearestStanding: number | null; zombies: CtlPocketZombie[] };
  combat: CtlCombatStats;
  navigator: CtlNavigatorState;
  aimErrDeg: number;
  events: CtlEvent[];
  eventSeq: number;
  traceFrames: number;
}

export interface TopologyRoom {
  roomDefId: string | null;
  name: string;
  buildingDefId: string | null;
  floor: number;
  /** The floor again, the way the bridge 0.7.0 writes it (0 = ground floor, 1 = the floor above, -1 = a basement). */
  z?: number;
  /** A room of another floor of the character's own building, reached along a staircase (`dist` counts the 4 steps of the flight). */
  viaStairs?: boolean;
  areaSquares: number;
  dist: number;
  zombies: number;
}

/** One flight of stairs of the building the character stands in (`/topology.stairs`, bridge 0.7.0). */
export interface TopologyStairs {
  /** The climbing direction: N = toward -y, W = toward -x. */
  axis: "N" | "W";
  /** The square behind the bottom tile, on the lower floor. */
  foot: { x: number; y: number; z: number };
  /** The square beyond the top tile, on the floor above. */
  landing: { x: number; y: number; z: number };
  bottomTile: { x: number; y: number; z: number };
  lowerRoom: string | null;
  upperRoom: string | null;
}

export interface TopologySquare {
  x: number;
  y: number;
  roomDefId: string | null;
  room: string | null;
  outside: boolean;
}

export interface TopologyOpening {
  kind: "door" | "window" | "fence" | "open_wall" | "other";
  x: number;
  y: number;
  side: "N" | "W";
  from: TopologySquare | null;
  to: TopologySquare | null;
  state: { open?: boolean; locked?: boolean; lockedByKey?: boolean; barricaded?: boolean; obstructed?: boolean; smashed?: boolean; glassRemoved?: boolean; edgeKind: string };
  passableNow: boolean;
  /** Whether the BFS reached its outside square; null = beyond the scanned box. */
  reachable: boolean | null;
  /** Building entrances only: */
  bearing?: Compass;
  distance?: number;
}

export interface TopologyBuilding {
  buildingDefId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  bearing: Compass;
  distance: number;
  usableEntrances: number;
  usableEntrancesBeyondScan: number;
  lockedOrBlockedDoors: number;
  climbableWindows: number;
  openWalls: number;
  residential: boolean;
  entrances: TopologyOpening[];
}

/** `GET /topology` (`Reports.topology`). */
export interface TopologyReply {
  ok?: true;
  origin: { x: number; y: number; z: number; roomDefId: string | null; room: string | null; buildingDefId: string | null; inside: boolean };
  radius: number;
  bfsRadius: number;
  bfsSquares: number;
  reachableRooms: TopologyRoom[];
  /** The flights of stairs of the building the character stands in (empty outdoors); bridge 0.7.0. */
  stairs?: TopologyStairs[];
  openings: TopologyOpening[];
  fences: TopologyOpening[];
  buildings?: TopologyBuilding[];
  cached: boolean;
  computeMs: number;
  costMs?: number;
}

export interface SectorEntry {
  dir: Compass;
  clearDist: number;
  /** wall | solid | door_locked | door_blocked | window | low_fence | unloaded | range | none */
  blockedBy: string;
  firstWallDist: number | null;
  lowFenceDist: number | null;
  doorDist: number | null;
  doorState: string | null;
  windowDist: number | null;
  indoorOutdoorToggleDist: number | null;
  zombies: number;
  nearestZombie: number | null;
}

/** `GET /sectors` (`Reports.sectors`). */
export interface SectorsReply {
  ok?: true;
  origin: { x: number; y: number; z: number };
  range: number;
  sectors: SectorEntry[];
  costMs?: number;
}

export interface FenceSide {
  x: number;
  y: number;
  standable: boolean;
  room: string | null;
  safeStand: Array<{ x: number; y: number; depth: number; lateral: number }>;
}

export interface FenceEntry {
  kind: "fence" | "window";
  x: number;
  y: number;
  side: "N" | "W";
  orientation: string;
  distance: number;
  bearing: Compass;
  S1: FenceSide;
  S2: FenceSide;
  sideNames: { S1: string; S2: string };
  zombiesS1: number;
  zombiesS2: number;
  suggestedStand: "S1" | "S2" | "auto";
  state: Record<string, unknown>;
}

/** `GET /fences` (`Reports.fences`). */
export interface FencesReply {
  ok?: true;
  origin: { x: number; y: number; z: number };
  radius: number;
  count: number;
  fences: FenceEntry[];
  costMs?: number;
}

interface PerfStats {
  avg: number;
  p50: number;
  p99: number;
  max: number;
}

/** `GET /debug/perf` (`Telemetry.perfJson` + the cerebellum's own counters). */
export interface DebugPerfReply {
  ok?: true;
  frames: number;
  window: number;
  frameUs: PerfStats;
  combatUs: PerfStats;
  navUs: PerfStats;
  slowFramesOver1ms: number;
  maxUsEver: number;
  faults: number;
  faulted: boolean;
  degraded: boolean;
  fps: number;
  queries: Record<string, unknown>;
  allocBytesPerFrame: Record<string, unknown>;
  installedFrame: number;
}

/** The perception + action surface the L1 engine and skills depend on (implemented by BridgeClient and test fakes). */
export interface BridgeApi {
  health(): Promise<BridgeHealth>;
  state(): Promise<PlayerState>;
  inventory(): Promise<InventorySnapshot>;
  containers(radius?: number, options?: ContainersOptions): Promise<ContainersReply>;
  doors(radius?: number, query?: DoorsQuery): Promise<DoorsReply>;
  buildings(radius?: number): Promise<BuildingsReply>;
  tvs(radius?: number): Promise<TvsReply>;
  nearbyFixtures(radius?: number): Promise<FixturesReply>;
  chatRecent(since?: number): Promise<ChatReply>;
  walkTo(request: WalkRequest): Promise<WalkReply>;
  stop(): Promise<{ ok: true; activeMove: ActiveMove }>;
  eat(args?: { itemId?: number; percent?: number }): Promise<QueuedReply>;
  drink(args?: { itemId?: number; percent?: number }): Promise<QueuedReply>;
  /** `/action/bandage` (bridge 0.7.3): `emergency: true` only dresses the unbandaged wounds, `false` (default) also pulls glass, swaps a dirty dressing and takes a healed part's bandage off. */
  bandage(args?: { emergency?: boolean }): Promise<QueuedReply>;
  /** Tears a carried, not-worn garment or sheet into `Base.RippedSheets` (`/action/rip_clothing`, bridge 0.5.2); no `itemId` = the least useful one. */
  ripClothing(args?: { itemId?: number; allowEquipped?: boolean }): Promise<RipClothingReply>;
  /** Takes a worn garment / held item off (`/action/unequip_item`, bridge 0.5.3: the game's own `ISUnequipAction`). */
  unequipItem(itemId: number): Promise<QueuedReply & { itemId?: number; name?: string; alreadyOff?: boolean }>;
  sitRest(sit: boolean): Promise<QueuedReply>;
  transferItem(args: { itemId: number; from: string; to: string }): Promise<QueuedReply>;
  doorToggle(args: DoorToggleArgs): Promise<QueuedReply>;
  /** Crouch toggle (`/action/sneak`, bridge 0.4.0). */
  sneak(enabled: boolean): Promise<QueuedReply & { sneaking?: boolean; wasSneaking?: boolean }>;
  /** Wears a carried backpack from the main inventory (`/action/equip_bag`, bridge 0.4.0). */
  equipBag(itemId: number): Promise<QueuedReply & { slot?: string; movedOut?: number; alreadyWorn?: boolean }>;
  /** Wears a carried piece of clothing / pair of shoes / wearable container (`/action/wear_item`, bridge 0.5.1). */
  wearItem(itemId: number): Promise<QueuedReply & { itemId?: number; name?: string; slot?: string; alreadyWorn?: boolean; replacing?: string | null }>;
  /** Climbs through an unlocked, unbarricaded window; never smashes glass (window_locked / window_barricaded). */
  climbWindow(objectKey: string): Promise<QueuedReply>;
  tv(args: TvRequest): Promise<QueuedReply>;
  readBook(itemId: number): Promise<QueuedReply>;
  /** Sleepable furniture around the character (`/nearby/beds`, bridge 0.5.0). */
  beds(radius?: number, buildingDefId?: string | null): Promise<BedsReply>;
  /** Walk to a bed and go to sleep the way the context menu does (`/action/sleep`, bridge 0.5.0). */
  sleep(objectKey: string): Promise<SleepReply>;
  /** Put a carried weapon in the hands (`/action/equip_weapon`, bridge 0.5.0). */
  equipWeapon(itemId: number): Promise<EquipWeaponReply>;
  /** Development only: build a brand-new single-player world (`/debug/new_singleplayer`). */
  newSingleplayer(request: NewSingleplayerRequest): Promise<NewSingleplayerReply>;
  /** Development only: leave the loading screen without a mouse (`/debug/click_to_start`). */
  clickToStart(): Promise<ClickToStartReply>;
  chat(channel: "all" | "say" | "shout", text: string): Promise<QueuedReply>;
  emote(name: string): Promise<QueuedReply>;
  safeLogout(): Promise<QueuedReply>;
  /** Read-only list of the visible top-level windows. */
  uiWindows(): Promise<UiWindowsReply>;
  /** White-listed: closes the Survival Guide tutorial window and turns its show-at-start option off. Nothing else. */
  uiDismiss(target: DismissTarget, options?: { persist?: boolean }): Promise<UiDismissReply>;
  /** Menu entries the game itself offers for one item or one square (`/interact/options`, bridge 0.6.0). */
  interactOptions(request: InteractOptionsRequest): Promise<InteractOptionsReply>;
  /** Presses one entry of that menu (`/interact/invoke`); a refusal is a BridgeError with the bridge's code (`option_changed`, `not_available`, `unsupported_interactive_input`, …). */
  interactInvoke(request: InteractInvokeRequest): Promise<InteractInvokeReply>;
  /** Closes only the windows the operation behind `token` opened (`/interact/close_ui`); an unknown token closes nothing. */
  interactCloseUi(token: string): Promise<InteractCloseUiReply>;
  /** How the operation behind a token stands: queued actions left, windows it owns, what the stove dial did (`/interact/ui_status`, bridge 0.6.1). */
  interactUiStatus(token: string): Promise<InteractUiStatusReply>;
  /** B42 craft recipes the character has learned and can make (or nearly) right now (`/craft/recipes`). */
  craftRecipes(scope?: CraftScope, limit?: number): Promise<CraftRecipesReply>;
  /** Queues one craft recipe by name, the way the handcraft window does (`/craft/start`). */
  craftStart(recipe: string, keyItemId?: number): Promise<CraftStartReply>;
  /** Hand the 60 Hz cerebellum one immutable order (`/ctl/intent`, bridge 0.7.0); re-posting the same body renews the lease. */
  ctlIntent(intent: CtlIntentRequest): Promise<CtlIntentReply>;
  /** Give the hand back at once (`/ctl/release`). */
  ctlRelease(reason?: string): Promise<CtlState>;
  /** Intent, lease, pocket, combat counters, navigator state and the last events (`/ctl/state`). */
  ctlState(): Promise<CtlState>;
  /** Rooms, openings and buildings by passable edges (`/topology`, radius 4‒45). */
  topology(radius?: number): Promise<TopologyReply>;
  /** Eight compass sectors: clear distance, what blocks, zombies (`/sectors`, range 2‒40). */
  sectors(range?: number): Promise<SectorsReply>;
  /** Low fences and climbable windows as lure anchors (`/fences`, radius 2‒40). */
  fences(radius?: number): Promise<FencesReply>;
  /** Frame-time histogram and query costs of the cerebellum (`/debug/perf`). */
  debugPerf(): Promise<DebugPerfReply>;
}
