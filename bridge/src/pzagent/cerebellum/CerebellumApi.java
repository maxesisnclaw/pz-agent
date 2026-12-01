package pzagent.cerebellum;

import pzagent.game.GameSession;
import pzagent.game.GameThread;
import pzagent.http.ApiException;
import pzagent.http.BridgeServer;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Round;
import zombie.GameTime;
import zombie.VirtualZombieManager;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.inventory.InventoryItem;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;

/** HTTP routes of the cerebellum (/ctl/*, /topology, /sectors, /fences, /debug/perf) and the development scene helpers. */
public final class CerebellumApi {
    private CerebellumApi() { }

    public static void register(BridgeServer server) {
        Cerebellum brain = Cerebellum.INSTANCE;
        server.post("/ctl/intent", request -> GameThread.call(() -> brain.submit(request)));
        server.post("/ctl/release", request -> GameThread.call(() -> brain.release(request.string("reason", "release_requested"))));
        server.post("/ctl/install", request -> GameThread.call(brain::installNow));
        server.post("/ctl/uninstall", request -> GameThread.call(brain::uninstallNow));
        server.get("/ctl/state", request -> GameThread.call(brain::stateJson));
        server.get("/ctl/events", request -> brain.events(request.queryLong("since", 0)));
        server.get("/ctl/trace", request -> brain.trace((int) request.queryLong("since", 0), (int) request.queryLong("limit", 1500)));
        server.get("/ctl/plan", request -> GameThread.call(brain::navPlan));
        server.get("/debug/perf", request -> brain.perf());

        server.get("/topology", request -> timed(brain, "topology", () -> {
            IsoPlayer player = GameSession.requirePlayer();
            int radius = (int) Math.max(4, Math.min(45, request.queryDouble("radius", 20)));
            int buildingRadius = (int) Math.max(8, Math.min(45, request.queryDouble("buildingRadius", 40)));
            return Reports.topology(player, radius, buildingRadius, request.queryFlag("buildings", true),
                    (int) Math.max(4, Math.min(45, request.queryDouble("bfsRadius", radius))), request.queryFlag("fresh", false));
        }));
        server.get("/sectors", request -> timed(brain, "sectors", () -> {
            IsoPlayer player = GameSession.requirePlayer();
            int range = (int) Math.max(2, Math.min(40, request.queryDouble("range", 20)));
            return Reports.sectors(player, range);
        }));
        server.get("/fences", request -> timed(brain, "fences", () -> {
            IsoPlayer player = GameSession.requirePlayer();
            int radius = (int) Math.max(2, Math.min(40, request.queryDouble("radius", 16)));
            return Reports.fences(player, radius);
        }));

        server.get("/debug/stairs", request -> GameThread.call(() -> Reports.stairs(GameSession.requirePlayer(),
                (int) Math.max(2, Math.min(30, request.queryDouble("radius", 12))))));
        server.get("/debug/edges", request -> GameThread.call(() -> Reports.edges(GameSession.requirePlayer(),
                (int) Math.max(2, Math.min(24, request.queryDouble("radius", 10))))));
        server.post("/debug/give", request -> GameThread.call(() -> give(request)));
        server.post("/debug/spawn_zombies", request -> GameThread.call(() -> spawn(request)));
        server.post("/debug/teleport", request -> GameThread.call(() -> teleport(request)));
        server.post("/debug/clear_zombies", request -> GameThread.call(CerebellumApi::clearZombies));
        server.get("/debug/zombies", request -> GameThread.call(() -> zombiesDump(request.queryDouble("radius", 8))));
        server.post("/debug/zombie", request -> GameThread.call(() -> zombieOp(request)));
        server.post("/debug/wound", request -> GameThread.call(() -> wound(request)));
        server.post("/debug/heal", request -> GameThread.call(() -> {
            GameSession.requirePlayer().getBodyDamage().RestoreToFullHealth();
            return Json.obj("healed", true);
        }));
        // moves the clock inside the current day (the date and the nights counter are left alone, so the state stays a natural one when the
        // jump does not cross 07:00 backwards): lets a run reach midnight / the early morning without waiting 15 game hours
        server.post("/debug/set_time", request -> GameThread.call(() -> {
            GameSession.requirePlayer();
            GameTime time = GameTime.getInstance();
            time.setTimeOfDay((float) Math.max(0.0, Math.min(23.99, request.requireNumber("hour"))));
            return Json.obj("timeOfDay", Round.two(time.getTimeOfDay()), "day", time.getDayPlusOne(), "nightsSurvived", time.getNightsSurvived());
        }));
        server.post("/debug/speed", request -> GameThread.call(() -> {
            GameSession.requirePlayer();
            int speed = (int) request.requireNumber("speed");
            zombie.ui.UIManager.getSpeedControls().SetCurrentGameSpeed(speed);
            return Json.obj("speed", zombie.ui.UIManager.getSpeedControls().getCurrentGameSpeed());
        }));
    }

    private static Map<String, Object> timed(Cerebellum brain, String name, java.util.concurrent.Callable<Map<String, Object>> job)
            throws Exception {
        return GameThread.call(() -> {
            long t0 = System.nanoTime();
            Map<String, Object> out = job.call();
            double ms = (System.nanoTime() - t0) / 1e6;
            brain.recordQuery(name, ms);
            out.put("costMs", Round.two(ms * 1000.0) / 1000.0);
            return out;
        });
    }

    // ------------------------------------------------------------------------------------------------------
    // development scene helpers (the vanilla game has no cheat for these; both only add vanilla things)
    // ------------------------------------------------------------------------------------------------------

    private static Map<String, Object> give(Request request) {
        IsoPlayer player = GameSession.requirePlayer();
        String type = request.requireString("type");
        int count = (int) Math.max(1, Math.min(20, request.number("count", 1)));
        List<Object> ids = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            InventoryItem item = player.getInventory().AddItem(type);
            if (item == null) {
                throw ApiException.badRequest("unknown item type " + type);
            }
            ids.add(item.getID());
        }
        return Json.obj("type", type, "itemIds", ids);
    }

    private static Map<String, Object> spawn(Request request) {
        IsoPlayer player = GameSession.requirePlayer();
        IsoCell cell = IsoWorld.instance.currentCell;
        int count = (int) Math.max(1, Math.min(12, request.number("count", 2)));
        double distance = request.number("distance", 9);
        double spread = request.number("spreadDeg", 40);
        Random random = new Random((long) request.number("seed", System.nanoTime()));
        double baseDeg = request.has("dir") ? Navigator.headingDegrees(request.string("dir", "N")) : random.nextDouble() * 360;
        int z = (int) Math.floor(player.getZ());
        List<Object> made = new ArrayList<>();
        boolean explicit = request.has("x") && request.has("y");
        for (int i = 0; i < count; i++) {
            IsoZombie zombie = null;
            for (int attempt = 0; attempt < 60 && zombie == null; attempt++) {
                double x;
                double y;
                if (explicit) {
                    double spiral = attempt / 12.0;
                    x = request.requireNumber("x") + (i * 0.9) + random.nextDouble() * 0.2 + (random.nextDouble() - 0.5) * 2 * spiral;
                    y = request.requireNumber("y") + random.nextDouble() * 0.2 + (random.nextDouble() - 0.5) * 2 * spiral;
                } else {
                    double deg = baseDeg + (random.nextDouble() - 0.5) * spread;
                    double dist = distance + random.nextDouble() * 1.5;
                    x = player.getX() + Math.cos(Math.toRadians(deg)) * dist;
                    y = player.getY() + Math.sin(Math.toRadians(deg)) * dist;
                }
                IsoGridSquare square = cell.getGridSquare((int) Math.floor(x), (int) Math.floor(y), z);
                if (!Edges.standable(square) || square.getBuilding() != null && !explicit) {
                    continue;
                }
                zombie = VirtualZombieManager.instance.createRealZombieNow((float) x, (float) y, z);
            }
            if (zombie != null) {
                zombie.spotted(player, true);
                Map<String, Object> info = new LinkedHashMap<>();
                info.put("id", zombie.getID());
                info.put("x", Round.two(zombie.getX()));
                info.put("y", Round.two(zombie.getY()));
                info.put("speedType", zombie.speedType);
                info.put("walkType", zombie.getWalkType());
                info.put("health", Round.two(zombie.getHealth()));
                made.add(info);
            }
        }
        return Json.obj("requested", count, "spawned", made.size(), "zombies", made);
    }

    private static Map<String, Object> teleport(Request request) {
        IsoPlayer player = GameSession.requirePlayer();
        float x = (float) request.requireNumber("x");
        float y = (float) request.requireNumber("y");
        float z = (float) request.number("z", player.getZ());
        player.setX(x);
        player.setY(y);
        player.setZ(z);
        player.setLastX(x);
        player.setLastY(y);
        player.setLastZ(z);
        player.setNextX(x);
        player.setNextY(y);
        player.setCurrentSquareFromPosition(x, y, z);
        return Json.obj("x", x, "y", y, "z", z);
    }

    private static Map<String, Object> zombiesDump(double radius) {
        IsoPlayer player = GameSession.requirePlayer();
        List<Object> out = new ArrayList<>();
        for (IsoZombie z : new ArrayList<>(IsoWorld.instance.currentCell.getZombieList())) {
            if (z == null || z.isDead()) {
                continue;
            }
            double d = Math.hypot(z.getX() - player.getX(), z.getY() - player.getY());
            if (d > radius) {
                continue;
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", z.getID());
            m.put("x", Round.two(z.getX()));
            m.put("y", Round.two(z.getY()));
            m.put("z", Round.two(z.getZ()));
            m.put("dist", Round.two(d));
            m.put("health", Round.two(z.getHealth()));
            m.put("onFloor", z.isOnFloor());
            m.put("knockedDown", z.isKnockedDown());
            m.put("crawling", z.isCrawling());
            m.put("fakeDead", z.isFakeDead());
            m.put("staggerBack", z.isStaggerBack());
            m.put("hitReaction", z.getHitReaction());
            m.put("steppedOn", z.isBeingSteppedOn());
            m.put("hitHeadOnFloor", z.getHitHeadWhileOnFloor());
            m.put("fallOnFront", z.isFallOnFront());
            m.put("hitFromBehind", z.isHitFromBehind());
            m.put("fwdX", Round.two(z.getForwardDirectionX()));
            m.put("fwdY", Round.two(z.getForwardDirectionY()));
            m.put("animAngle", Round.two(z.getAnimAngle()));
            m.put("attacking", z.isAttacking());
            m.put("state", z.getCurrentState() == null ? null : z.getCurrentState().getClass().getSimpleName());
            m.put("targetsPlayer", z.getTarget() == player);
            m.put("speedType", z.speedType);
            out.add(m);
        }
        return Json.obj("zombies", out, "playerX", Round.two(player.getX()), "playerY", Round.two(player.getY()));
    }

    /** Development: put a zombie somewhere / knock it down / set its health or crawl state (vanilla calls only). */
    private static Map<String, Object> zombieOp(Request request) {
        GameSession.requirePlayer();
        int id = (int) request.requireNumber("id");
        for (IsoZombie z : new ArrayList<>(IsoWorld.instance.currentCell.getZombieList())) {
            if (z == null || z.getID() != id) {
                continue;
            }
            if (request.has("x") && request.has("y")) {
                float x = (float) request.requireNumber("x");
                float y = (float) request.requireNumber("y");
                z.setX(x);
                z.setY(y);
                z.setLastX(x);
                z.setLastY(y);
                z.setNextX(x);
                z.setNextY(y);
            }
            if (request.has("health")) {
                z.setHealth((float) request.requireNumber("health"));
            }
            if (request.has("idle")) {
                // an idle zombie stands where it is (no walking, no target): a fixed obstacle for the scene
                boolean idle = request.flag("idle", false);
                z.setUseless(idle);
                z.setCanWalk(!idle);
                if (idle) {
                    z.setTarget(null);
                }
            }
            if (request.flag("crawl", false)) {
                z.setCrawler(true);
                z.setBecomeCrawler(true);
            }
            if (request.flag("knockdown", false)) {
                z.knockDown(request.flag("behind", false));
            }
            return Json.obj("ok", true, "id", id);
        }
        throw ApiException.badRequest("no zombie " + id);
    }

    /** Development: put a wound on the character (part = BodyPartType name, kind = scratch | cut | bite | bleed). */
    private static Map<String, Object> wound(Request request) {
        IsoPlayer player = GameSession.requirePlayer();
        zombie.characters.BodyDamage.BodyPartType type = zombie.characters.BodyDamage.BodyPartType.valueOf(request.string("part", "Neck"));
        zombie.characters.BodyDamage.BodyPart part = player.getBodyDamage().getBodyPart(type);
        String kind = request.string("kind", "scratch");
        switch (kind) {
            case "bite" -> part.SetBitten(true);
            case "cut" -> part.setCut(true);
            default -> part.setScratched(true, true);
        }
        part.setBleeding(true);
        part.setBleedingTime((float) request.number("bleedingTime", 60));
        if (request.has("damage")) {
            player.getBodyDamage().AddDamage(type, (float) request.requireNumber("damage"));
        }
        return Json.obj("ok", true, "part", type.name(), "kind", kind, "bleeding", part.bleeding());
    }
    private static Map<String, Object> clearZombies() {
        IsoCell cell = IsoWorld.instance.currentCell;
        int removed = 0;
        List<IsoZombie> snapshot = new ArrayList<>(cell.getZombieList());
        for (IsoZombie zombie : snapshot) {
            if (zombie != null && VirtualZombieManager.instance.removeZombieFromWorld(zombie)) {
                removed++;
            }
        }
        return Json.obj("removed", removed);
    }
}
