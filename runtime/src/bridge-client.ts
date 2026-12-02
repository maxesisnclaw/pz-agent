import type {
  BridgeApi,
  BridgeHealth,
  BuildingsReply,
  ChatReply,
  ContainersOptions,
  ContainersReply,
  DoorToggleArgs,
  DoorsQuery,
  DoorsReply,
  InventorySnapshot,
  PlayerState,
  QueuedReply,
  TvRequest,
  TvsReply,
  WalkReply,
  WalkRequest,
  ActiveMove,
  BedsReply,
  ClickToStartReply,
  DismissTarget,
  EquipWeaponReply,
  FixturesReply,
  NewSingleplayerReply,
  NewSingleplayerRequest,
  RipClothingReply,
  SleepReply,
  UiDismissReply,
  UiWindowsReply,
  CraftRecipesReply,
  CraftScope,
  CraftStartReply,
  InteractCloseUiReply,
  InteractUiStatusReply,
  InteractInvokeReply,
  InteractInvokeRequest,
  InteractOptionsReply,
  InteractOptionsRequest,
  CtlIntentReply,
  CtlIntentRequest,
  CtlState,
  DebugPerfReply,
  FencesReply,
  SectorsReply,
  TopologyReply,
} from "./bridge-types";

export type BridgeErrorKind = "timeout" | "network" | "http" | "protocol";

/** Structured failure of a bridge call. `code` is the bridge's own error code for kind "http" (e.g. `not_in_game`). */
export class BridgeError extends Error {
  constructor(
    readonly kind: BridgeErrorKind,
    readonly endpoint: string,
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(`${endpoint}: ${message}`);
    this.name = "BridgeError";
  }

  /** The game is not in a playable session (menu, loading, dead player). */
  get notInGame(): boolean {
    return this.code === "not_in_game" || this.code === "player_dead";
  }
}

export interface BridgeClientOptions {
  baseUrl?: string;
  /** Default per-request timeout. Bridge jobs may wait up to 5 s on the main thread. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class BridgeClient implements BridgeApi {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BridgeClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "http://127.0.0.1:18799").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json; charset=utf-8" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "TimeoutError" || name === "AbortError") throw new BridgeError("timeout", path, `no reply within ${timeoutMs} ms`);
      throw new BridgeError("network", path, (error as Error).message);
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new BridgeError("protocol", path, `non-JSON reply (HTTP ${response.status})`, response.status);
    }
    if (!response.ok || payload.ok === false) {
      const { ok: _ok, error, message, ...detail } = payload;
      throw new BridgeError("http", path, String(message ?? error ?? `HTTP ${response.status}`), response.status, error as string | undefined, detail);
    }
    return payload as T;
  }

  health() {
    return this.request<BridgeHealth>("GET", "/health");
  }
  state() {
    return this.request<PlayerState>("GET", "/state");
  }
  inventory() {
    return this.request<InventorySnapshot>("GET", "/inventory");
  }
  containers(radius = 4, options: ContainersOptions = {}) {
    const flags = (options.includeFloor ? "&includeFloor=true" : "") + (options.includeVehicles ? "&includeVehicles=true" : "") + (options.includeCorpses ? "&includeCorpses=true" : "");
    return this.request<ContainersReply>("GET", `/containers?radius=${clampRadius(radius, 24)}${flags}`);
  }
  doors(radius = 5, query: DoorsQuery = {}) {
    const building = query.buildingId === undefined || query.buildingId === null ? "" : `&buildingId=${Math.round(query.buildingId)}`;
    const def = query.buildingDefId === undefined || query.buildingDefId === null || query.buildingDefId === "" ? "" : `&buildingDefId=${encodeURIComponent(query.buildingDefId)}`;
    return this.request<DoorsReply>("GET", `/nearby/doors?radius=${clampRadius(radius)}${building}${def}`);
  }
  buildings(radius = 60) {
    return this.request<BuildingsReply>("GET", `/nearby/buildings?radius=${clampRadius(radius, 120)}`);
  }
  tvs(radius = 12) {
    return this.request<TvsReply>("GET", `/nearby/tvs?radius=${clampRadius(radius, 24)}`);
  }
  nearbyFixtures(radius = 8) {
    return this.request<FixturesReply>("GET", `/nearby/fixtures?radius=${clampRadius(radius, 12)}`);
  }
  chatRecent(since = 0) {
    return this.request<ChatReply>("GET", `/chat/recent?since=${since}`);
  }
  walkTo(request: WalkRequest) {
    // a blocking walk legitimately outlives the default timeout
    const timeout = request.wait ? (request.timeoutMs ?? 15_000) + 5_000 : this.timeoutMs;
    return this.request<WalkReply>("POST", "/action/walk_to", request, timeout);
  }
  stop() {
    return this.request<{ ok: true; activeMove: ActiveMove }>("POST", "/action/stop", {});
  }
  eat(args: { itemId?: number; percent?: number } = {}) {
    return this.request<QueuedReply>("POST", "/action/eat", args);
  }
  drink(args: { itemId?: number; percent?: number } = {}) {
    return this.request<QueuedReply>("POST", "/action/drink", args);
  }
  bandage(args: { emergency?: boolean } = {}) {
    return this.request<QueuedReply>("POST", "/action/bandage", args);
  }
  ripClothing(args: { itemId?: number; allowEquipped?: boolean } = {}) {
    return this.request<RipClothingReply>("POST", "/action/rip_clothing", args);
  }
  unequipItem(itemId: number) {
    return this.request<QueuedReply & { itemId?: number; name?: string; alreadyOff?: boolean }>("POST", "/action/unequip_item", { itemId });
  }
  sitRest(sit: boolean) {
    return this.request<QueuedReply>("POST", "/action/sit_rest", { sit });
  }
  transferItem(args: { itemId: number; from: string; to: string }) {
    return this.request<QueuedReply>("POST", "/action/transfer_item", args);
  }
  doorToggle(args: DoorToggleArgs) {
    return this.request<QueuedReply>("POST", "/action/door_toggle", args);
  }
  sneak(enabled: boolean) {
    return this.request<QueuedReply & { sneaking?: boolean; wasSneaking?: boolean }>("POST", "/action/sneak", { enabled });
  }
  equipBag(itemId: number) {
    return this.request<QueuedReply & { slot?: string; movedOut?: number; alreadyWorn?: boolean }>("POST", "/action/equip_bag", { itemId });
  }
  wearItem(itemId: number) {
    return this.request<QueuedReply & { itemId?: number; name?: string; slot?: string; alreadyWorn?: boolean; replacing?: string | null }>("POST", "/action/wear_item", { itemId });
  }
  climbWindow(objectKey: string) {
    return this.request<QueuedReply>("POST", "/action/climb_window", { objectKey });
  }
  tv(args: TvRequest) {
    return this.request<QueuedReply>("POST", "/action/tv", args);
  }
  readBook(itemId: number) {
    return this.request<QueuedReply>("POST", "/action/read_book", { itemId });
  }
  beds(radius = 16, buildingDefId: string | null = null) {
    const def = buildingDefId ? `&buildingDefId=${encodeURIComponent(buildingDefId)}` : "";
    return this.request<BedsReply>("GET", `/nearby/beds?radius=${clampRadius(radius, 24)}${def}`);
  }
  sleep(objectKey: string) {
    return this.request<SleepReply>("POST", "/action/sleep", { objectKey });
  }
  equipWeapon(itemId: number) {
    return this.request<EquipWeaponReply>("POST", "/action/equip_weapon", { itemId });
  }
  newSingleplayer(request: NewSingleplayerRequest) {
    return this.request<NewSingleplayerReply>("POST", "/debug/new_singleplayer", request, 30_000);
  }
  clickToStart() {
    return this.request<ClickToStartReply>("POST", "/debug/click_to_start", {});
  }
  chat(channel: "all" | "say" | "shout", text: string) {
    return this.request<QueuedReply>("POST", "/chat", { channel, text });
  }
  emote(name: string) {
    return this.request<QueuedReply>("POST", "/emote", { name });
  }
  uiWindows() {
    return this.request<UiWindowsReply>("GET", "/ui/windows");
  }
  uiDismiss(target: DismissTarget, options: { persist?: boolean } = {}) {
    return this.request<UiDismissReply>("POST", "/ui/dismiss", { target, persist: options.persist === true });
  }
  interactOptions(request: InteractOptionsRequest) {
    return this.request<InteractOptionsReply>("POST", "/interact/options", request);
  }
  interactInvoke(request: InteractInvokeRequest) {
    return this.request<InteractInvokeReply>("POST", "/interact/invoke", request);
  }
  interactCloseUi(token: string) {
    return this.request<InteractCloseUiReply>("POST", "/interact/close_ui", { token });
  }
  interactUiStatus(token: string) {
    return this.request<InteractUiStatusReply>("POST", "/interact/ui_status", { token });
  }
  craftRecipes(scope: CraftScope = "available", limit = 40) {
    return this.request<CraftRecipesReply>("GET", `/craft/recipes?scope=${scope}&limit=${Math.min(200, Math.max(1, Math.round(limit)))}`);
  }
  craftStart(recipe: string, keyItemId?: number) {
    return this.request<CraftStartReply>("POST", "/craft/start", { recipe, ...(keyItemId !== undefined ? { keyItemId } : {}) });
  }
  safeLogout() {
    return this.request<QueuedReply>("POST", "/action/safe_logout", {});
  }
  ctlIntent(intent: CtlIntentRequest) {
    return this.request<CtlIntentReply>("POST", "/ctl/intent", intent);
  }
  ctlRelease(reason = "release_requested") {
    return this.request<CtlState>("POST", "/ctl/release", { reason });
  }
  ctlState() {
    return this.request<CtlState>("GET", "/ctl/state");
  }
  topology(radius = 20) {
    return this.request<TopologyReply>("GET", `/topology?radius=${clampRadius(radius, 45, 4)}`);
  }
  sectors(range = 20) {
    return this.request<SectorsReply>("GET", `/sectors?range=${clampRadius(range, 40, 2)}`);
  }
  fences(radius = 16) {
    return this.request<FencesReply>("GET", `/fences?radius=${clampRadius(radius, 40, 2)}`);
  }
  debugPerf() {
    return this.request<DebugPerfReply>("GET", "/debug/perf");
  }
}

function clampRadius(radius: number, max = 12, min = 1): number {
  return Math.min(max, Math.max(min, Math.round(radius)));
}
