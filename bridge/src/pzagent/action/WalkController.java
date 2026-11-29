package pzagent.action;

import pzagent.game.GameSession;
import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import pzagent.world.Zombies;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;

import java.util.Map;

/**
 * Drives one native pathfinding walk (ISPathFindAction) and supervises it every game tick:
 * zombie clearance, stuck detection, arrival and timeout. Everything except snapshot() is main-thread only.
 */
public final class WalkController {
    public static final String IDLE = "idle";
    public static final String MOVING = "moving";
    public static final String ARRIVED = "arrived";
    public static final String ABORTED_ZOMBIE = "aborted_zombie";
    public static final String ABORTED_STUCK = "aborted_stuck";
    public static final String FAILED = "failed";

    private static final long STUCK_WINDOW_MS = 2500;
    private static final double STUCK_MIN_DISPLACEMENT = 0.15;
    /** How close counts as "arrived" unless the caller asks for something tighter (`arrivalRadius` in the request). */
    public static final double DEFAULT_ARRIVAL_RADIUS = 1.6;

    private static final class Move {
        long id;
        double x;
        double y;
        double z;
        double clearance;
        boolean run;
        /** Zombies outside the player's building and hidden behind a wall do not abort the walk. */
        boolean ignoreWalled;
        long timeoutMs;
        long startedMs;
        /**
         * Distance to the target that still counts as arrived. A container or a door can be used from 1.6 tiles, a melee
         * swing cannot — {@code Base.BareHands} reaches 1.1 — so a caller that needs to stand next to something asks for a
         * smaller radius instead of walking the whole way and arriving outside its own reach.
         */
        double arrivalRadius;
        KahluaTable action;
        double stuckRefX;
        double stuckRefY;
        long stuckRefMs;
        double closestZombie = Double.POSITIVE_INFINITY;
    }

    private Move active;
    private IsoPlayer knownPlayer;
    private long nextId = 1;
    private volatile Map<String, Object> published = Json.obj("status", IDLE);
    private volatile long publishedVersion;

    public Map<String, Object> snapshot() {
        return published;
    }

    public long snapshotVersion() {
        return publishedVersion;
    }

    public Map<String, Object> start(IsoPlayer player, double x, double y, double z,
                                     double clearance, boolean run, boolean ignoreWalled, long timeoutMs,
                                     double arrivalRadius) {
        if (z < 0 || z > 7) {
            throw ApiException.badRequest("z must be between 0 and 7");
        }
        TimedActions.clear(player);
        Move move = new Move();
        move.id = nextId++;
        move.x = x;
        move.y = y;
        move.z = z;
        move.clearance = clearance;
        move.run = run;
        move.ignoreWalled = ignoreWalled;
        move.timeoutMs = timeoutMs;
        move.arrivalRadius = arrivalRadius;
        move.startedMs = System.currentTimeMillis();
        move.stuckRefX = player.getX();
        move.stuckRefY = player.getY();
        move.stuckRefMs = move.startedMs;
        player.setRunning(run);
        move.action = (KahluaTable) Lua.method("ISPathFindAction", "pathToLocationF", player, x, y, z);
        active = move;
        if (!TimedActions.enqueue(move.action)) {
            return finish(player, FAILED, "action_rejected", false);
        }
        return publish(MOVING, "walking", player);
    }

    public Map<String, Object> stop(IsoPlayer player) {
        if (active == null) {
            TimedActions.clear(player);
            return published;
        }
        return finish(player, IDLE, "stopped_by_request", true);
    }

    public void tick() {
        if (!GameSession.isIngame()) {
            discardMoveOfPreviousSession();
            return;
        }
        IsoPlayer player = IsoPlayer.getInstance();
        if (player != knownPlayer) {
            discardMoveOfPreviousSession();
            knownPlayer = player;
        }
        if (active == null) {
            return;
        }
        Move move = active;
        long now = System.currentTimeMillis();
        player.setRunning(move.run);

        double zombieDistance = Zombies.nearestRelevant(player, move.ignoreWalled, move.clearance);
        move.closestZombie = Math.min(move.closestZombie, zombieDistance);
        if (zombieDistance < move.clearance) {
            finish(player, ABORTED_ZOMBIE, "zombie within " + Round.two(zombieDistance) + " tiles", true);
        } else if (!TimedActions.isQueued(move.action)) {
            finish(player, arrivedOrNot(player, move), reasonAfterEnd(player, move), false);
        } else if (now - move.startedMs > move.timeoutMs) {
            finish(player, FAILED, "timeout after " + move.timeoutMs + "ms", true);
        } else if (isStuck(player, move, now)) {
            finish(player, ABORTED_STUCK, "moved less than " + STUCK_MIN_DISPLACEMENT + " tiles in "
                    + STUCK_WINDOW_MS + "ms", true);
        } else {
            publish(MOVING, "walking", player);
        }
    }

    private void discardMoveOfPreviousSession() {
        knownPlayer = null;
        active = null;
        if (!IDLE.equals(published.get("status"))) {
            publishTerminal(IDLE, "no_active_character", null);
        }
    }

    private boolean isStuck(IsoPlayer player, Move move, long now) {
        double moved = Squares.distance(player, move.stuckRefX, move.stuckRefY);
        if (moved >= STUCK_MIN_DISPLACEMENT) {
            move.stuckRefX = player.getX();
            move.stuckRefY = player.getY();
            move.stuckRefMs = now;
            return false;
        }
        return now - move.stuckRefMs >= STUCK_WINDOW_MS;
    }

    private String arrivedOrNot(IsoPlayer player, Move move) {
        return remaining(player, move) <= move.arrivalRadius && sameFloor(player, move) ? ARRIVED : FAILED;
    }

    private String reasonAfterEnd(IsoPlayer player, Move move) {
        return ARRIVED.equals(arrivedOrNot(player, move)) ? "reached target"
                : "pathfinding ended " + Round.two(remaining(player, move)) + " tiles short of the target";
    }

    private static boolean sameFloor(IsoPlayer player, Move move) {
        return Math.abs(player.getZ() - move.z) < 1.0;
    }

    private static double remaining(IsoPlayer player, Move move) {
        return Squares.distance(player, move.x, move.y);
    }

    private Map<String, Object> finish(IsoPlayer player, String status, String reason, boolean cancelActions) {
        Move move = active;
        active = null;
        if (cancelActions) {
            TimedActions.clear(player);
            player.getPathFindBehavior2().cancel();
            player.setPath2(null);
        }
        player.setRunning(false);
        return publishTerminal(status, reason, move == null ? null : snapshotOf(player, move, status, reason));
    }

    private Map<String, Object> publishTerminal(String status, String reason, Map<String, Object> detail) {
        Map<String, Object> result = detail != null ? detail : Json.obj("status", status, "reason", reason);
        published = result;
        publishedVersion++;
        return result;
    }

    private Map<String, Object> publish(String status, String reason, IsoPlayer player) {
        Map<String, Object> snapshot = snapshotOf(player, active, status, reason);
        published = snapshot;
        publishedVersion++;
        return snapshot;
    }

    private Map<String, Object> snapshotOf(IsoPlayer player, Move move, String status, String reason) {
        Map<String, Object> snapshot = Json.obj(
                "status", status,
                "reason", reason,
                "moveId", move.id,
                "target", Json.obj("x", move.x, "y", move.y, "z", move.z),
                "minZombieClearance", move.clearance,
                "arrivalRadius", Round.two(move.arrivalRadius),
                "run", move.run,
                "ignoreWalledZombies", move.ignoreWalled,
                "elapsedMs", System.currentTimeMillis() - move.startedMs,
                "distanceRemaining", Round.two(remaining(player, move)),
                "closestZombieSeen", Double.isInfinite(move.closestZombie) ? null : Round.two(move.closestZombie));
        if (ABORTED_STUCK.equals(status) || FAILED.equals(status)) {
            snapshot.put("diagnosis", diagnose(player, move));
        }
        return snapshot;
    }

    /**
     * Why a walk ended short or stuck, from facts the game states: the pack beyond what the body can carry slows the
     * walk to a crawl, a target tile that is itself furniture/a wall can only be approached, and a walk that never left the
     * start tile has an obstacle (closed door, fence, furniture corner) right in front of it.
     */
    private static Map<String, Object> diagnose(IsoPlayer player, Move move) {
        double max = player.getMaxWeight();
        double ratio = max > 0 ? player.getInventoryWeight() / max : 0;
        IsoGridSquare target = IsoWorld.instance.currentCell.getGridSquare((int) Math.floor(move.x), (int) Math.floor(move.y), (int) Math.floor(move.z));
        return Json.obj(
                "weightRatio", Round.two(ratio),
                "overweight", ratio > 1.0,
                "targetTileLoaded", target != null,
                "targetTileFree", target != null && target.isFree(false),
                "playerTile", Json.obj("x", (int) Math.floor(player.getX()), "y", (int) Math.floor(player.getY())));
    }
}
