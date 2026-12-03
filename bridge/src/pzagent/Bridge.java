package pzagent;

import pzagent.action.ActionTracker;
import pzagent.action.AttackAction;
import pzagent.action.BandageAction;
import pzagent.action.BagAction;
import pzagent.action.ClimbWindowAction;
import pzagent.action.ClickToStart;
import pzagent.action.ConsumeActions;
import pzagent.action.DevControls;
import pzagent.action.DoorAction;
import pzagent.action.CraftActions;
import pzagent.action.EquipWeaponAction;
import pzagent.action.GenericInteract;
import pzagent.action.LogoutAction;
import pzagent.action.NewGameAction;
import pzagent.action.PostureAction;
import pzagent.action.ReadBookAction;
import pzagent.action.RipClothingAction;
import pzagent.action.UnequipItemAction;
import pzagent.action.SleepAction;
import pzagent.action.SocialActions;
import pzagent.action.SneakAction;
import pzagent.action.TimedActions;
import pzagent.action.TransferAction;
import pzagent.action.TvAction;
import pzagent.action.UiWindows;
import pzagent.action.WalkController;
import pzagent.action.WearItemAction;
import pzagent.cerebellum.Cerebellum;
import pzagent.cerebellum.CerebellumApi;
import pzagent.chat.ChatLog;
import pzagent.game.GameSession;
import pzagent.game.GameThread;
import pzagent.game.Health;
import pzagent.game.TickPump;
import pzagent.http.ApiException;
import pzagent.http.BridgeServer;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.perception.BedsReport;
import pzagent.perception.BuildingsReport;
import pzagent.perception.ContainersReport;
import pzagent.perception.DoorsReport;
import pzagent.perception.FixturesReport;
import pzagent.perception.InventoryReport;
import pzagent.perception.StateReport;
import pzagent.perception.TvsReport;
import pzagent.world.Squares;
import zombie.characters.IsoPlayer;

import java.util.Map;
import java.util.concurrent.Callable;

/** Wires the tick pump, walk supervisor and chat log to the HTTP routes. */
final class Bridge {
    static final String VERSION = "0.7.10";
    private static final int CONTAINERS_MAX_RADIUS = 24;
    private static final int BEDS_MAX_RADIUS = 24;
    private static final int BUILDINGS_MAX_RADIUS = 120;
    private static final long STARTED_MS = System.currentTimeMillis();
    private static final int CHAT_REFRESH_EVERY_TICKS = 10;
    private static final double DEFAULT_CLEARANCE = 4.0;
    private static final long DEFAULT_WALK_TIMEOUT_MS = 15000;

    @FunctionalInterface
    private interface PlayerJob {
        Object run(IsoPlayer player) throws Exception;
    }

    private final WalkController walk = new WalkController();
    private final ChatLog chat = new ChatLog();
    private final TickPump pump = new TickPump(this::stateDigest);
    private long ticksSinceChatRefresh;

    void start(BridgeServer server) {
        pump.everyTick(ActionTracker::ensureInstalled);
        pump.everyTick(Cerebellum.INSTANCE::tick);
        Cerebellum.INSTANCE.setLegacyStopper(this::stopLegacyMotion);
        pump.everyTick(this::tickWalk);
        pump.everyTick(ClimbWindowAction::tick);
        pump.everyTick(SleepAction::tick);
        pump.everyTick(this::refreshChatPeriodically);
        registerPerception(server);
        registerActions(server);
        CerebellumApi.register(server);
        pump.start();
    }

    private void registerPerception(BridgeServer server) {
        server.get("/health", this::health);
        server.get("/state", request -> onPlayer(player -> StateReport.build(player, walk.snapshot())));
        server.get("/inventory", request -> onPlayer(InventoryReport::build));
        server.get("/containers", request -> onPlayer(player ->
                ContainersReport.build(player, radius(request, 4, CONTAINERS_MAX_RADIUS),
                        request.queryFlag("includeFloor", false), request.queryFlag("includeVehicles", false),
                        request.queryFlag("includeCorpses", false))));
        server.get("/nearby/doors", request -> onPlayer(player ->
                DoorsReport.build(player, radius(request, 5, 12), buildingId(request), buildingDefId(request))));
        server.get("/nearby/buildings", request -> onPlayer(player ->
                BuildingsReport.build(player, radius(request, 60, BUILDINGS_MAX_RADIUS),
                        request.queryFlag("includeUnloaded", false))));
        server.get("/nearby/tvs", request -> onPlayer(player ->
                TvsReport.build(player, radius(request, 12, 24))));
        server.get("/nearby/fixtures", request -> onPlayer(player ->
                FixturesReport.build(player, radius(request, 8, 12))));
        server.get("/nearby/beds", request -> onPlayer(player ->
                BedsReport.build(player, radius(request, 16, BEDS_MAX_RADIUS), buildingDefId(request))));
        server.get("/ui/windows", request -> onMain(UiWindows::list));
        server.get("/craft/recipes", request -> onPlayer(player -> CraftActions.recipes(player, request)));
        server.get("/chat/recent", request -> onMain(() -> chat.since(request.queryLong("since", 0))));
    }

    private void registerActions(BridgeServer server) {
        server.post("/action/walk_to", this::walkTo);
        server.post("/action/stop", request -> onPlayer(this::stop));
        server.post("/action/eat", request -> onPlayer(player -> ConsumeActions.eat(player, request)));
        server.post("/action/drink", request -> onPlayer(player -> ConsumeActions.drink(player, request)));
        server.post("/action/bandage", request -> onPlayer(player -> BandageAction.run(player, request.flag("emergency", false))));
        server.post("/action/rip_clothing", request -> onPlayer(player -> RipClothingAction.run(player, request)));
        server.post("/action/unequip_item", request -> onPlayer(player -> UnequipItemAction.run(player, request)));
        server.post("/action/sit_rest", request -> onPlayer(player ->
                PostureAction.run(player, requireSit(request))));
        server.post("/action/transfer_item", request -> onPlayer(player -> TransferAction.run(player, request)));
        server.post("/action/door_toggle", request -> onPlayer(player -> DoorAction.run(player, request)));
        server.post("/action/sneak", request -> onPlayer(player -> SneakAction.run(player, request)));
        server.post("/action/sleep", request -> onPlayer(player -> SleepAction.run(player, request)));
        server.post("/action/equip_weapon", request -> onPlayer(player -> EquipWeaponAction.run(player, request)));
        server.post("/action/attack", this::attack);
        server.post("/action/equip_bag", request -> onPlayer(player -> BagAction.run(player, request)));
        server.post("/action/wear_item", request -> onPlayer(player -> WearItemAction.run(player, request)));
        server.post("/action/climb_window", request -> onPlayer(player -> ClimbWindowAction.run(player, request)));
        server.post("/action/tv", request -> onPlayer(player -> TvAction.run(player, request)));
        server.post("/action/read_book", request -> onPlayer(player -> ReadBookAction.run(player, request)));
        server.post("/action/safe_logout", request -> onMain(() -> LogoutAction.run(walk)));
        server.post("/interact/options", request -> onPlayer(player -> GenericInteract.options(player, request)));
        server.post("/interact/invoke", request -> onPlayer(player -> GenericInteract.invoke(player, request)));
        server.post("/interact/close_ui", request -> onMain(() -> GenericInteract.closeUi(request)));
        server.post("/interact/ui_status", request -> onMain(() -> GenericInteract.uiStatus(request)));
        server.post("/craft/start", request -> onPlayer(player -> CraftActions.start(player, request)));
        server.post("/ui/dismiss", request -> onMain(() -> UiWindows.dismiss(request)));
        server.post("/ui/action", request -> onMain(() -> UiWindows.action(request)));
        server.post("/debug/skip_tos", request -> onMain(DevControls::skipTermsOfService));
        server.post("/debug/connect", request -> onMain(() -> DevControls.connect(request)));
        server.post("/debug/new_singleplayer", request -> onMain(() -> NewGameAction.run(request)));
        server.post("/debug/click_to_start", request -> onMain(ClickToStart::run));
        server.post("/chat", request -> onPlayer(player -> SocialActions.chat(request)));
        server.post("/emote", request -> onPlayer(player -> SocialActions.emote(player, request)));
    }

    private Object health(Request request) {
        Health health = pump.health();
        long sinceTick = pump.msSinceLastTick();
        return Json.obj(
                "agent", Json.obj("name", "pz-agent-bridge", "version", VERSION, "status", "running",
                        "uptimeMs", System.currentTimeMillis() - STARTED_MS),
                "jvm", System.getProperty("java.version") + " " + System.getProperty("java.vm.name"),
                "gameVersion", health.gameVersion(),
                "gameState", health.gameState(),
                "inGame", health.inGame(),
                "multiplayer", health.clientMode(),
                "playerDead", health.playerDead(),
                "zombieKills", health.zombieKills(),
                "tick", pump.tick(),
                "stateSeq", pump.stateSeq(),
                "msSinceLastTick", sinceTick,
                "mainThreadResponsive", sinceTick >= 0 && sinceTick < 3000,
                "fps", Math.round(zombie.GameWindow.averageFPS * 10.0) / 10.0,
                "connection", health.connectionJson(),
                "cerebellum", Cerebellum.INSTANCE.healthJson());
    }

    private Object walkTo(Request request) throws Exception {
        double x = request.requireNumber("x");
        double y = request.requireNumber("y");
        double clearance = request.number("minZombieClearance", DEFAULT_CLEARANCE);
        boolean run = request.flag("run", false);
        boolean ignoreWalled = request.flag("ignoreWalledZombies", true);
        long timeoutMs = (long) Math.max(1000, Math.min(120000, request.number("timeoutMs", DEFAULT_WALK_TIMEOUT_MS)));
        double arrivalRadius = Math.max(0.2, Math.min(3.0,
                request.number("arrivalRadius", WalkController.DEFAULT_ARRIVAL_RADIUS)));
        Map<String, Object> started = onPlayer(player -> walk.start(player, x, y,
                request.number("z", player.getZ()), clearance, run, ignoreWalled, timeoutMs, arrivalRadius));
        return request.flag("wait", false) ? awaitWalkEnd(started, timeoutMs) : started;
    }

    /** The swing itself is pressed on the main thread; the outcome is read from the HTTP thread while it plays out. */
    private Object attack(Request request) throws Exception {
        AttackAction.Session session = onPlayer(player -> AttackAction.begin(player, request));
        return AttackAction.await(session);
    }

    private Map<String, Object> awaitWalkEnd(Map<String, Object> started, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs + 3000;
        Map<String, Object> latest = started;
        while (System.currentTimeMillis() < deadline) {
            latest = walk.snapshot();
            if (!WalkController.MOVING.equals(latest.get("status"))) {
                break;
            }
            Thread.sleep(100);
        }
        return latest;
    }

    private Object stop(IsoPlayer player) {
        Map<String, Object> move = walk.stop(player);
        TimedActions.clear(player);
        return Json.obj("activeMove", move);
    }

    private static boolean requireSit(Request request) {
        if (!request.has("sit")) {
            throw ApiException.badRequest("'sit' must be true or false");
        }
        return request.flag("sit", true);
    }

    private static int radius(Request request, int fallback, int max) {
        return Squares.clampRadius(request.queryDouble("radius", fallback), fallback, max);
    }

    /** Optional `buildingId` query parameter: null when absent (or negative), otherwise the id to look up. */
    private static Integer buildingId(Request request) {
        long id = request.queryLong("buildingId", -1);
        return id < 0 ? null : (int) id;
    }

    /**
     * Optional `buildingDefId` query parameter: the map-stable `BuildingDef.getID()` as a decimal string. Parsed with
     * {@link Long#parseLong} on purpose — the bridge's JSON reader hands numbers to Java as double, and an id beyond
     * 2^53 would lose its low digits on the way through a float.
     */
    private static Long buildingDefId(Request request) {
        String raw = request.queryString("buildingDefId", "").trim();
        if (raw.isEmpty()) {
            return null;
        }
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            throw ApiException.badRequest("query parameter 'buildingDefId' is not a decimal integer id");
        }
    }

    private <T> T onPlayer(PlayerJob job) throws Exception {
        @SuppressWarnings("unchecked")
        T result = (T) GameThread.call(() -> job.run(GameSession.requirePlayer()));
        return result;
    }

    private <T> T onMain(Callable<T> job) throws Exception {
        return GameThread.call(job);
    }

    /** The legacy walk and timed-action queue must not fight a cerebellum order for the character. */
    private void stopLegacyMotion() {
        IsoPlayer player = IsoPlayer.getInstance();
        if (player != null) {
            walk.stop(player);
            TimedActions.clear(player);
        }
    }

    private void tickWalk() {
        walk.tick();
    }

    private void refreshChatPeriodically() {
        if (++ticksSinceChatRefresh < CHAT_REFRESH_EVERY_TICKS) {
            return;
        }
        ticksSinceChatRefresh = 0;
        try {
            chat.refresh();
        } catch (ReflectiveOperationException e) {
            System.err.println("[pz-agent] chat refresh failed: " + e);
        }
    }

    /** Main thread. Anything an agent could observe changing must be part of the digest. */
    private String stateDigest() {
        StringBuilder digest = new StringBuilder(GameSession.stateName());
        if (GameSession.isIngame()) {
            IsoPlayer player = IsoPlayer.getInstance();
            digest.append('|').append(Math.floor(player.getX() * 4)).append(',').append(Math.floor(player.getY() * 4))
                    .append(',').append((int) player.getZ())
                    .append('|').append(Math.round(player.getHealth() * 100))
                    .append('|').append(TimedActions.signature(player))
                    .append('|').append(player.isSitOnGround())
                    .append('|').append(player.isSneaking())
                    .append('|').append(player.isAsleep())
                    .append('|').append(player.isDead())
                    .append('|').append(player.getZombieKills());
        }
        return digest.append('|').append(walk.snapshotVersion()).append('|').append(chat.lastSeq())
                .append('|').append(pump.health().serverDisconnected()).toString();
    }
}
