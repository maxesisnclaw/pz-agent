package pzagent.cerebellum;

import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.iso.BuildingDef;
import zombie.iso.IsoCell;
import zombie.iso.IsoDirections;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoMetaGrid;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.RoomDef;
import zombie.iso.objects.IsoDoor;
import zombie.iso.objects.IsoThumpable;
import zombie.iso.objects.IsoWindow;
import zombie.iso.objects.IsoWindowFrame;
import zombie.inventory.InventoryItem;
import zombie.scripting.objects.ItemBodyLocation;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Edge-semantic 8-neighbour A* plus a 60 Hz steerer. The graph is the one {@link Edges} defines: a locked, barricaded or
 * obstructed door is a hard wall, a low fence costs infinity unless the policy allows hopping, a closed door that can be opened
 * costs a little extra and is pushed open when the character is within 1.2 tiles of it. Planning runs on the main thread (a
 * few hundred microseconds); the arrays are allocated once.
 */
final class Navigator {
    static final String IDLE = "idle";
    static final String MOVING = "moving";
    static final String PLANNING = "planning";
    static final String ARRIVED = "arrived";
    static final String FAILED = "failed";

    private static final int SIDE = 192;
    /** Floors a search can span: z -2 (a basement) .. 7; a node is (x, y, z) and a flight of stairs is a chain of ordinary nodes. */
    private static final int Z_MIN = -2;
    private static final int LEVELS = 10;
    private static final int PLANE = SIDE * SIDE;
    private static final int NODES = PLANE * LEVELS;
    private static final int NODE_LIMIT = 4000;
    private static final float INF = 1e9f;
    private static final float STAIR_TILE_COST = 1.2f;
    private static final float STAIR_LEVEL_COST = 2.4f;
    private static final int[] DX = {1, -1, 0, 0, 1, 1, -1, -1};
    private static final int[] DY = {0, 0, 1, -1, 1, -1, 1, -1};
    private static final int MAX_PATH = 600;
    private static final int TRAIL = 1200;

    // ---- search storage (preallocated) ----
    private final float[] gCost = new float[NODES];
    private final int[] parent = new int[NODES];
    private final int[] visitGen = new int[NODES];
    private final boolean[] closed = new boolean[NODES];
    private final IsoGridSquare[] squareCache = new IsoGridSquare[NODES];
    private final int[] squareGen = new int[NODES];
    private final int[] heapNode = new int[NODE_LIMIT * 10];
    private final float[] heapF = new float[NODE_LIMIT * 10];
    private int heapSize;
    private int gen;
    private int originX;
    private int originY;
    private int originZ;
    private int goalZ;
    /** Stairs are walked by the order stances that go somewhere (rooms, buildings, points); a heading or a combat retreat stays on its floor. */
    private boolean stairsOk;

    // ---- goal ----
    private static final int GOAL_BUILDING = 1;
    private static final int GOAL_ROOM = 2;
    private static final int GOAL_APPROACH = 3;
    private static final int GOAL_POINT = 4;
    private static final int GOAL_HEAD = 5;
    /** The nearest open ground outside every building on the ground floor (peel_retreat's way out of a house). */
    private static final int GOAL_OUTSIDE = 6;
    private int goalKind;
    /** Standing zombies the exit search keeps a berth from (GOAL_OUTSIDE only). */
    private static final int AVOID_MAX = 8;
    private static final float AVOID_RADIUS = 2.0f;
    private final float[] avoidX = new float[AVOID_MAX];
    private final float[] avoidY = new float[AVOID_MAX];
    private int avoidN;
    private BuildingDef goalBuilding;
    private long goalRoomId;
    private float goalX;
    private float goalY;
    private float standoff;

    // ---- policy ----
    boolean run;
    /** What climbing through an openable window costs in the search (an escape route uses a much higher price: a window is slow and a dead end with zombies behind). */
    private float windowCost = 9f;
    boolean allowWindow;
    boolean allowHop;
    float arrivalRadius = 0.5f;
    float clearance;
    long timeoutMs = 60000;

    // ---- plan ----
    private final int[] pathX = new int[MAX_PATH];
    private final int[] pathY = new int[MAX_PATH];
    private final int[] pathZ = new int[MAX_PATH];
    private final boolean[] pathOnStairs = new boolean[MAX_PATH];
    /** Waypoints beside a hole in the floor (the open well above a flight of stairs): taken exactly, never by cutting the corner. */
    private final boolean[] pathTight = new boolean[MAX_PATH];
    /** The waypoint itself is beside a hole (pathTight also holds for the one after it). */
    private final boolean[] pathHole = new boolean[MAX_PATH];
    private final int[] pathKind = new int[MAX_PATH];
    private final IsoObject[] pathObj = new IsoObject[MAX_PATH];
    private int pathLen;
    private int idx;
    float planCost;
    long planNanos;
    int planNodes;
    int replans;

    // ---- blacklist ----
    private final long[] blackKey = new long[48];
    private final long[] blackUntil = new long[48];
    private int blackCount;
    private final List<Map<String, Object>> blockedSeen = new ArrayList<>();

    // ---- execution ----
    String status = IDLE;
    String reason = "";
    String verb = "";
    private long startedNs;
    private long lastToggleNs;
    // ---- 0.7.1: the door pulled shut behind the character (see DoorCourtesy) ----
    /** The order's `autoCloseDoors` (default true; the combat stances' own walks never close doors). */
    boolean autoCloseDoors = true;
    /** A retreat's way out of a house: every door passed is shut behind, the inner ones too (zombies lose 2-4 s at each). */
    private boolean escapeClose;
    private final long[] closedKeys = new long[8];
    private int closedCount;
    int doorsClosed;
    private long idxSinceNs;
    private int toggles;
    private long climbUntilNs;
    /**
     * 0.7.4: frames left of the look through a door that was just pushed open, standing still at the frame. A shut door hides the
     * room behind it from {@link Threats}; the moment it swings open the guard can see in, so the body waits out this window
     * (15 frames at 60 Hz) instead of walking in — and a standing zombie within {@link #DOOR_PEEK_DIST} ends the order as
     * {@code blocked_by_zombies}.
     */
    private int doorPeekFrames;
    private static final int DOOR_PEEK_FRAMES = 15;
    private static final float DOOR_PEEK_DIST = 3.5f;
    /** 0.7.4: no shoes, or shoes worn to condition 0 — what the engine itself counts as bare feet on glass. */
    private boolean barefoot;
    /** 0.7.4: the order is a way out of a house (peel_retreat / exit_building): a hazard may be crossed at a price. */
    private boolean escapeWalk;
    /** 0.7.2: the stuck / stall rules (see StuckWatch). */
    private final StuckWatch watch = new StuckWatch();
    float distanceRemaining;
    private boolean phase2;
    private float headShortfall;
    private String headBlockedBy = "";
    private final float[] trailX = new float[TRAIL];
    private final float[] trailY = new float[TRAIL];
    private final float[] trailZ = new float[TRAIL];
    private int trailLen;
    private long trailNs;
    long moveId;
    float curWx;
    float curWy;
    float curWz;
    int curIdx = -1;
    private int pathHistoryEdges;
    private final StringBuilder pathText = new StringBuilder();

    // ------------------------------------------------------------------------------------------------------
    // public control
    // ------------------------------------------------------------------------------------------------------

    void stop(String why) {
        if (active()) {
            status = FAILED;
            reason = why;
        }
        pathLen = 0;
        doorPeekFrames = 0;
    }

    /** The guard of the order (bleeding, zombies ahead) ends the walk: status failed, {@code why} is the reason the thinking layer reads. */
    void interrupt(String why) {
        status = FAILED;
        reason = why;
        pathLen = 0;
        doorPeekFrames = 0;
    }

    /** Unit direction of the leg being walked (the waypoint, else the goal); (0, 0) when none is known yet. */
    float headingX(float px, float py) {
        return headingOf(px, py, true);
    }

    float headingY(float px, float py) {
        return headingOf(px, py, false);
    }

    private float headingOf(float px, float py, boolean xAxis) {
        float tx = goalX;
        float ty = goalY;
        if (MOVING.equals(status) && idx < pathLen) {
            tx = pathX[idx] + 0.5f;
            ty = pathY[idx] + 0.5f;
        } else if (goalKind != GOAL_POINT && goalKind != GOAL_HEAD && goalKind != GOAL_APPROACH && goalKind != GOAL_ROOM) {
            return 0f;
        }
        float dx = tx - px;
        float dy = ty - py;
        float len = (float) Math.sqrt(dx * dx + dy * dy);
        if (len < 1e-3f) {
            return 0f;
        }
        return (xAxis ? dx : dy) / len;
    }

    void reset() {
        status = IDLE;
        reason = "";
        pathLen = 0;
        idx = 0;
        blackCount = 0;
        doorPeekFrames = 0;
    }

    boolean active() {
        return MOVING.equals(status) || PLANNING.equals(status);
    }

    /** Begins a navigation order; returns false (status failed, reason set) when no path exists. */
    boolean begin(IsoPlayer player, Intent in, long nowNs) {
        Map<String, Object> p = in.params;
        Map<String, Object> a = in.anchor;
        run = Intent.flag(p, "run", false);
        windowCost = 9f;
        avoidN = 0;
        autoCloseDoors = Intent.flag(p, "autoCloseDoors", true);
        escapeClose = false;
        closedCount = 0;
        allowWindow = Intent.flag(p, "allowWindow", false);
        allowHop = Intent.flag(p, "allowHop", false);
        arrivalRadius = (float) Math.max(0.2, Math.min(3.0, Intent.num(p, "arrivalRadius", 0.5)));
        clearance = (float) Intent.num(p, "clearance", 0);
        timeoutMs = (long) Math.max(1000, Math.min(300_000, Intent.num(p, "timeoutMs", 60_000)));
        standoff = (float) Math.max(0, Intent.num(p, "standoff", 1.0));
        verb = in.stance;
        // 0.7.4: a retreat out of a house may cross glass / a bush at a price; an ordinary walk goes round
        escapeWalk = Intent.PEEL_RETREAT.equals(in.stance);
        doorPeekFrames = 0;
        moveId++;
        startedNs = nowNs;
        replans = 0;
        toggles = 0;
        watch.resetStrikes();
        blackCount = 0;
        phase2 = false;
        headShortfall = 0;
        headBlockedBy = "";
        trailLen = 0;
        trailNs = 0;
        blockedSeen.clear();
        reason = "";
        float px = player.getX();
        float py = player.getY();
        IsoCell cell = IsoWorld.instance.currentCell;
        int playerZ = (int) Math.floor(player.getZ());
        goalZ = playerZ;
        stairsOk = !Intent.HEAD.equals(in.stance);
        switch (in.stance) {
            case Intent.ENTER_BUILDING -> {
                goalBuilding = resolveBuilding(a, p, player);
                if (goalBuilding == null) {
                    return fail("no_building");
                }
                goalKind = GOAL_BUILDING;
            }
            case Intent.GO_ROOM -> {
                RoomDef room = resolveRoom(a, p, player);
                if (room == null) {
                    return fail("no_room");
                }
                goalKind = GOAL_ROOM;
                goalRoomId = room.getID();
                goalZ = room.getZ();
                goalBuilding = room.getBuilding();
                goalX = room.getX() + room.getW() * 0.5f;
                goalY = room.getY() + room.getH() * 0.5f;
            }
            case Intent.APPROACH -> {
                if (!Intent.has(a, "x") || !Intent.has(a, "y")) {
                    return fail("no_target");
                }
                goalKind = GOAL_APPROACH;
                goalX = (float) Intent.num(a, "x", px);
                goalY = (float) Intent.num(a, "y", py);
                goalZ = (int) Math.round(Intent.num(a, "z", playerZ));
            }
            case Intent.HEAD -> {
                double deg = headingDegrees(Intent.text(a, "dir", Intent.text(p, "dir", "N")));
                double dist = Intent.num(a, "dist", Intent.num(p, "dist", 6));
                goalKind = GOAL_HEAD;
                goalX = (float) (px + Math.cos(Math.toRadians(deg)) * dist);
                goalY = (float) (py + Math.sin(Math.toRadians(deg)) * dist);
            }
            default -> {
                goalKind = GOAL_POINT;
                goalX = (float) Intent.num(a, "x", px);
                goalY = (float) Intent.num(a, "y", py);
                goalZ = (int) Math.round(Intent.num(a, "z", playerZ));
            }
        }
        if (cell == null) {
            return fail("no_cell");
        }
        goalAdjusted = false;
        if (goalKind == GOAL_POINT && !adjustGoal(player)) {
            return fail("goal_not_standable");
        }
        return replan(player, nowNs, "begin");
    }

    private boolean goalAdjusted;

    /** A point goal that is not a free square (a car, a tree, furniture) is moved to the nearest square that is, within 3 tiles. */
    private boolean adjustGoal(IsoPlayer player) {
        IsoCell cell = IsoWorld.instance.currentCell;
        int z = goalZ;
        int gx = (int) Math.floor(goalX);
        int gy = (int) Math.floor(goalY);
        if (Edges.standable(cell.getGridSquare(gx, gy, z))) {
            return true;
        }
        for (int r = 1; r <= 3; r++) {
            double best = Double.MAX_VALUE;
            int bx = 0;
            int by = 0;
            for (int x = gx - r; x <= gx + r; x++) {
                for (int y = gy - r; y <= gy + r; y++) {
                    if (Math.max(Math.abs(x - gx), Math.abs(y - gy)) != r || !Edges.standable(cell.getGridSquare(x, y, z))) {
                        continue;
                    }
                    double d = Math.hypot(x + 0.5 - goalX, y + 0.5 - goalY);
                    if (d < best) {
                        best = d;
                        bx = x;
                        by = y;
                    }
                }
            }
            if (best < Double.MAX_VALUE) {
                goalX = bx + 0.5f;
                goalY = by + 0.5f;
                goalAdjusted = true;
                return true;
            }
        }
        return false;
    }

    /** Internal order used by the combat stances: walk to a point (arrival 0.3). */
    boolean beginPoint(IsoPlayer player, float x, float y, boolean runFlag, long nowNs) {
        run = runFlag;
        autoCloseDoors = false;
        escapeClose = false;
        closedCount = 0;
        windowCost = 9f;
        avoidN = 0;
        allowWindow = false;
        allowHop = false;
        arrivalRadius = 0.3f;
        clearance = 0;
        timeoutMs = 30_000;
        verb = Intent.GOTO;
        escapeWalk = false;
        doorPeekFrames = 0;
        stairsOk = false;
        goalZ = (int) Math.floor(player.getZ());
        moveId++;
        startedNs = nowNs;
        replans = 0;
        toggles = 0;
        watch.resetStrikes();
        blackCount = 0;
        phase2 = false;
        headShortfall = 0;
        trailLen = 0;
        blockedSeen.clear();
        goalKind = GOAL_POINT;
        goalX = x;
        goalY = y;
        return replan(player, nowNs, "begin");
    }

    /**
     * Internal order used by peel_retreat inside a building: run to the nearest open ground outside (a door that can be pushed
     * open, or an openable window as the costlier way), keeping a berth from the standing zombies in {@code threats}. The search is
     * a plain Dijkstra over the same edge graph, so a locked door is a wall here as everywhere; the stairs are used when the
     * character is upstairs or in a basement. Returns false (status failed, reason {@code no_exit}) when no way out exists.
     */
    boolean beginExit(IsoPlayer player, Threats threats, long nowNs, boolean closeBehind) {
        run = true;
        autoCloseDoors = closeBehind;
        escapeClose = closeBehind;
        closedCount = 0;
        // a window is the way out only when no door is within reach: climbing takes seconds with the zombies right behind
        windowCost = 40f;
        allowWindow = true;
        allowHop = false;
        arrivalRadius = 0.4f;
        clearance = 0;
        timeoutMs = 20_000;
        verb = "exit_building";
        // 0.7.4: a way out of a house is an escape: cut feet beat a bite
        escapeWalk = true;
        doorPeekFrames = 0;
        stairsOk = true;
        goalZ = 0;
        moveId++;
        startedNs = nowNs;
        replans = 0;
        toggles = 0;
        watch.resetStrikes();
        blackCount = 0;
        phase2 = false;
        headShortfall = 0;
        headBlockedBy = "";
        trailLen = 0;
        trailNs = 0;
        blockedSeen.clear();
        goalKind = GOAL_OUTSIDE;
        goalBuilding = null;
        goalAdjusted = false;
        avoidN = 0;
        for (int i = 0; i < threats.n && avoidN < AVOID_MAX; i++) {
            if (!threats.prone[i]) {
                avoidX[avoidN] = threats.x[i];
                avoidY[avoidN] = threats.y[i];
                avoidN++;
            }
        }
        return replan(player, nowNs, "begin");
    }

    /** True while a planned path is being walked (not while the search is still running). */
    boolean moving() {
        return MOVING.equals(status);
    }

    /** Extra cost of stepping onto (x, y): squares within {@link #AVOID_RADIUS} of a standing zombie are expensive. */
    private float avoidCost(int x, int y) {
        float extra = 0f;
        for (int i = 0; i < avoidN; i++) {
            float d = (float) Math.hypot(x + 0.5f - avoidX[i], y + 0.5f - avoidY[i]);
            if (d < AVOID_RADIUS) {
                extra += (AVOID_RADIUS - d) * 6f;
            }
        }
        return extra;
    }

    private boolean fail(String why) {
        status = FAILED;
        reason = why;
        pathLen = 0;
        return false;
    }

    // ------------------------------------------------------------------------------------------------------
    // goal resolution
    // ------------------------------------------------------------------------------------------------------

    /** Compass name or degrees (0 = east, clockwise on the map: S = 90). N = -y, E = +x. */
    static double headingDegrees(String dir) {
        String d = dir.trim().toUpperCase();
        switch (d) {
            case "E": return 0;
            case "SE": return 45;
            case "S": return 90;
            case "SW": return 135;
            case "W": return 180;
            case "NW": return 225;
            case "N": return 270;
            case "NE": return 315;
            default:
                try {
                    return Double.parseDouble(d);
                } catch (NumberFormatException e) {
                    return 270;
                }
        }
    }

    private static BuildingDef resolveBuilding(Map<String, Object> anchor, Map<String, Object> params, IsoPlayer player) {
        Object raw = anchor.get("buildingDefId") != null ? anchor.get("buildingDefId") : params.get("buildingDefId");
        IsoMetaGrid meta = IsoWorld.instance.getMetaGrid();
        if (raw != null) {
            long id;
            try {
                id = raw instanceof Number n ? n.longValue() : Long.parseLong(String.valueOf(raw).trim());
            } catch (NumberFormatException e) {
                return null;
            }
            for (BuildingDef def : meta.getBuildings()) {
                if (def.getID() == id) {
                    return def;
                }
            }
            return null;
        }
        if (Intent.has(anchor, "x") && Intent.has(anchor, "y")) {
            int x = (int) Math.floor(Intent.num(anchor, "x", 0));
            int y = (int) Math.floor(Intent.num(anchor, "y", 0));
            BuildingDef def = meta.getBuildingAtRelax(x, y);
            return def != null ? def : meta.getBuildingAt(x, y);
        }
        return null;
    }

    private static RoomDef resolveRoom(Map<String, Object> anchor, Map<String, Object> params, IsoPlayer player) {
        Object raw = anchor.get("roomDefId") != null ? anchor.get("roomDefId") : params.get("roomDefId");
        IsoMetaGrid meta = IsoWorld.instance.getMetaGrid();
        if (raw != null) {
            long id;
            try {
                id = raw instanceof Number n ? n.longValue() : Long.parseLong(String.valueOf(raw).trim());
            } catch (NumberFormatException e) {
                return null;
            }
            for (BuildingDef def : meta.getBuildings()) {
                for (RoomDef room : def.getRooms()) {
                    if (room.getID() == id) {
                        return room;
                    }
                }
            }
            return null;
        }
        String name = Intent.text(anchor, "roomName", Intent.text(params, "roomName", ""));
        if (name.isEmpty()) {
            return null;
        }
        BuildingDef def = resolveBuilding(anchor, params, player);
        if (def == null) {
            IsoGridSquare own = player.getCurrentSquare();
            RoomDef current = own == null ? null : own.getRoomDef();
            def = current == null ? null : current.getBuilding();
        }
        if (def == null) {
            return null;
        }
        // any floor of the building: the nearest room of that name on the character's own floor wins, a room on another
        // floor costs 12 tiles per floor of difference (so "bedroom" upstairs is found from the hall when there is none here);
        // anchor.z (or params.z) names the floor outright
        int playerZ = (int) Math.floor(player.getZ());
        boolean pinned = Intent.has(anchor, "z") || Intent.has(params, "z");
        int pinZ = (int) Math.round(Intent.num(anchor, "z", Intent.num(params, "z", playerZ)));
        RoomDef best = null;
        double bestDist = Double.MAX_VALUE;
        // the building's own rooms, then the basements under it (a BuildingDef of their own in B42)
        List<RoomDef> candidates = new ArrayList<>(def.getRooms());
        boolean defIsBasement = !candidates.isEmpty();
        for (RoomDef room : candidates) {
            defIsBasement &= room.getZ() < 0;
        }
        for (BuildingDef other : meta.getBuildings()) {
            if (other != def && footprintsOverlap(other, def)) {
                for (RoomDef room : other.getRooms()) {
                    // from above the basements under the house, from the basement the floors above it
                    if (defIsBasement ? room.getZ() >= 0 : room.getZ() < 0) {
                        candidates.add(room);
                    }
                }
            }
        }
        for (RoomDef room : candidates) {
            if (name.equalsIgnoreCase(room.getName()) && (!pinned || room.getZ() == pinZ)) {
                double d = Math.hypot(room.getX() + room.getW() * 0.5 - player.getX(), room.getY() + room.getH() * 0.5 - player.getY())
                        + 12.0 * Math.abs(room.getZ() - playerZ);
                if (d < bestDist) {
                    bestDist = d;
                    best = room;
                }
            }
        }
        return best;
    }

    /** True when the two buildings' bounding boxes share at least one square (a basement lies under its house). */
    static boolean footprintsOverlap(BuildingDef a, BuildingDef b) {
        return a.getX() <= b.getX2() && a.getX2() >= b.getX() && a.getY() <= b.getY2() && a.getY2() >= b.getY();
    }

    // ------------------------------------------------------------------------------------------------------
    // A*
    // ------------------------------------------------------------------------------------------------------

    /** Starts a planning run; the search itself is spread over the next frames (see planTick). */
    private boolean replan(IsoPlayer player, long nowNs, String why) {
        planStartNs = System.nanoTime();
        pathLen = 0;
        if (!searchInit(player)) {
            status = FAILED;
            return false;
        }
        status = PLANNING;
        reason = why;
        return true;
    }

    /** The node index of (x, y, z), or -1 outside the search box / the floors a search spans. */
    private int nodeOf(int x, int y, int z) {
        int lx = x - originX;
        int ly = y - originY;
        int lz = z - Z_MIN;
        if (lx < 0 || ly < 0 || lx >= SIDE || ly >= SIDE || lz < 0 || lz >= LEVELS) {
            return -1;
        }
        return lz * PLANE + ly * SIDE + lx;
    }

    private int nodeX(int node) {
        return originX + (node % PLANE) % SIDE;
    }

    private int nodeY(int node) {
        return originY + (node % PLANE) / SIDE;
    }

    private static int nodeZ(int node) {
        return Z_MIN + node / PLANE;
    }

    private IsoGridSquare squareAt(IsoCell cell, int x, int y, int z) {
        int node = nodeOf(x, y, z);
        if (node < 0) {
            return null;
        }
        if (squareGen[node] != gen) {
            squareGen[node] = gen;
            squareCache[node] = cell.getGridSquare(x, y, z);
        }
        return squareCache[node];
    }

    private boolean isGoal(IsoGridSquare sq, int x, int y) {
        if (sq.getZ() != goalZ && goalKind != GOAL_BUILDING || Stairs.part(sq) != Stairs.NONE) {
            return false;
        }
        switch (goalKind) {
            case GOAL_BUILDING: {
                RoomDef room = sq.getRoomDef();
                return room != null && room.getBuilding() == goalBuilding && !sq.isOutside();
            }
            case GOAL_ROOM: {
                RoomDef room = sq.getRoomDef();
                return room != null && room.getID() == goalRoomId;
            }
            case GOAL_APPROACH: {
                float cx = x + 0.5f - goalX;
                float cy = y + 0.5f - goalY;
                float d = (float) Math.sqrt(cx * cx + cy * cy);
                if (d > standoff + 0.55f || d < Math.max(0f, standoff - 0.6f)) {
                    return false;
                }
                return approachSideOk(sq, x, y);
            }
            case GOAL_POINT:
                return x == (int) Math.floor(goalX) && y == (int) Math.floor(goalY);
            case GOAL_OUTSIDE:
                return sq.getRoom() == null && sq.isOutside();
            default:
                return false;
        }
    }

    /** The candidate must touch the target square without a wall / locked door / fence between them. */
    private boolean approachSideOk(IsoGridSquare sq, int x, int y) {
        int tx = (int) Math.floor(goalX);
        int ty = (int) Math.floor(goalY);
        if (x == tx && y == ty) {
            return true;
        }
        int ddx = tx - x;
        int ddy = ty - y;
        if (Math.abs(ddx) > 1 || Math.abs(ddy) > 1) {
            return true;
        }
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare target = cell.getGridSquare(tx, ty, goalZ);
        if (target == null) {
            return false;
        }
        if (ddx != 0 && ddy != 0) {
            IsoGridSquare s1 = cell.getGridSquare(x + ddx, y, goalZ);
            IsoGridSquare s2 = cell.getGridSquare(x, y + ddy, goalZ);
            return s1 != null && s2 != null && (sq.getRoomID() == target.getRoomID());
        }
        IsoGridSquare t = target;
        int kind = edgeKindIgnoringStanding(sq, t);
        return kind == Edges.OPEN || kind == Edges.DOOR_OPEN || kind == Edges.DOOR_OPENABLE || kind == Edges.DOOR_LOCKED
                || kind == Edges.SQUARE_BLOCKED;
    }

    /** classify() without requiring the destination to be standable (the target of an approach is often furniture). */
    private int edgeKindIgnoringStanding(IsoGridSquare a, IsoGridSquare b) {
        if (a.isWallTo(b)) {
            return Edges.WALL;
        }
        if (a.getHoppableTo(b) != null) {
            return Edges.HOP_LOW;
        }
        if (a.getWindowTo(b) != null || a.getWindowThumpableTo(b) != null || a.getWindowFrameTo(b) != null) {
            return Edges.WINDOW_BLOCKED;
        }
        IsoObject door = a.getDoorTo(b);
        if (door != null) {
            return Edges.DOOR_OPENABLE;
        }
        return Edges.OPEN;
    }

    private float heuristic(int x, int y) {
        float tx;
        float ty;
        if (goalKind == GOAL_OUTSIDE) {
            // any open ground will do: no direction to guess, a plain Dijkstra
            return 0f;
        }
        if (goalKind == GOAL_BUILDING || (goalKind == GOAL_ROOM && goalBuilding != null)) {
            BuildingDef def = goalBuilding;
            float dx = Math.max(Math.max(def.getX() - x, 0), x - def.getX2());
            float dy = Math.max(Math.max(def.getY() - y, 0), y - def.getY2());
            return octile(dx, dy);
        }
        tx = goalX;
        ty = goalY;
        return octile(Math.abs(x + 0.5f - tx), Math.abs(y + 0.5f - ty));
    }

    private static float octile(float dx, float dy) {
        float lo = Math.min(dx, dy);
        float hi = Math.max(dx, dy);
        return hi + 0.4142f * lo;
    }

    private void heapPush(int node, float f) {
        int i = heapSize++;
        if (i >= heapNode.length) {
            heapSize--;
            return;
        }
        while (i > 0) {
            int parentIndex = (i - 1) >> 1;
            if (heapF[parentIndex] <= f) {
                break;
            }
            heapNode[i] = heapNode[parentIndex];
            heapF[i] = heapF[parentIndex];
            i = parentIndex;
        }
        heapNode[i] = node;
        heapF[i] = f;
    }

    private int heapPop() {
        int top = heapNode[0];
        heapSize--;
        if (heapSize > 0) {
            int node = heapNode[heapSize];
            float f = heapF[heapSize];
            int i = 0;
            while (true) {
                int child = 2 * i + 1;
                if (child >= heapSize) {
                    break;
                }
                if (child + 1 < heapSize && heapF[child + 1] < heapF[child]) {
                    child++;
                }
                if (heapF[child] >= f) {
                    break;
                }
                heapNode[i] = heapNode[child];
                heapF[i] = heapF[child];
                i = child;
            }
            heapNode[i] = node;
            heapF[i] = f;
        }
        return top;
    }

    private boolean blacklisted(int ax, int ay, int az, int bx, int by, int bz, long nowNs) {
        long key = edgeKey(ax, ay, az, bx, by, bz);
        for (int i = 0; i < blackCount; i++) {
            if (blackKey[i] == key && blackUntil[i] > nowNs) {
                return true;
            }
        }
        return false;
    }

    private static long edgeKey(int ax, int ay, int az, int bx, int by, int bz) {
        long a = ((long) (ax & 0x3FFF) << 18) | ((long) (ay & 0x3FFF) << 4) | ((az - Z_MIN) & 0xF);
        long b = ((long) (bx & 0x3FFF) << 18) | ((long) (by & 0x3FFF) << 4) | ((bz - Z_MIN) & 0xF);
        return (a << 32) | b;
    }

    /** Blacklists the leg path[i-1] -> path[i] (both ways) for 30 s. */
    private void blacklistLeg(int i, long nowNs) {
        blacklist(pathX[i - 1], pathY[i - 1], pathZ[i - 1], pathX[i], pathY[i], pathZ[i], nowNs);
    }

    private void blacklist(int ax, int ay, int az, int bx, int by, int bz, long nowNs) {
        long until = nowNs + 30_000_000_000L;
        long key = edgeKey(ax, ay, az, bx, by, bz);
        long key2 = edgeKey(bx, by, bz, ax, ay, az);
        for (long k : new long[] {key, key2}) {
            if (blackCount < blackKey.length) {
                blackKey[blackCount] = k;
                blackUntil[blackCount] = until;
                blackCount++;
            }
        }
    }

    private float stepCost(int kind) {
        switch (kind) {
            case Edges.OPEN:
                return 1f;
            case Edges.DOOR_OPEN:
                return 1.3f;
            case Edges.DOOR_OPENABLE:
                return 4f;
            case Edges.WINDOW_CLIMB:
                return allowWindow ? windowCost : INF;
            case Edges.HOP_LOW:
                return allowHop ? 12f : INF;
            default:
                return INF;
        }
    }

    /**
     * 0.7.4: what stepping onto {@code nb} costs beyond the edge itself. A bare foot takes {@link NavHazard#INF} on broken glass
     * (the search then goes round: the body never walks a detour of forty tiles either, it simply refuses the tile), a shod one
     * pays a small detour price, and a bush pays its own. An escape out of a house pays the price instead of refusing.
     */
    private float hazardCost(IsoGridSquare nb) {
        boolean glass = nb.getBrokenGlass() != null;
        boolean bush = nb.hasBush();
        if (!glass && !bush) {
            return 0f;
        }
        return NavHazard.tilePenalty(glass, barefoot, bush, escapeWalk);
    }

    /** 0.7.4: no shoes worn, or the worn pair at condition 0 — the engine's own bare-foot test (`IsoPlayer.updateFootInjuries`). */
    private static boolean barefoot(IsoPlayer player) {
        InventoryItem shoes = player.getWornItems() == null ? null : player.getWornItems().getItem(ItemBodyLocation.SHOES);
        return shoes == null || shoes.getCondition() <= 0;
    }

    /**
     * 0.7.4: never run through a bush or a wood — the branches cut. True while the body stands in a bush or a tree, is in trees
     * ({@code IsoPlayer.isInTrees()}), or the waypoint it is walking to is a bush or a tree.
     */
    private boolean noRunHere(IsoPlayer player) {
        IsoGridSquare here = player.getCurrentSquare();
        IsoCell cell = IsoWorld.instance == null ? null : IsoWorld.instance.currentCell;
        IsoGridSquare next = cell != null && idx < pathLen ? squareAt(cell, pathX[idx], pathY[idx], pathZ[idx]) : null;
        return NavHazard.noRun(player.isInTrees(),
                here != null && here.hasBush(), here != null && here.HasTree(),
                next != null && next.hasBush(), next != null && next.HasTree());
    }

    private void noteBlocked(IsoGridSquare a, int kind, int bx, int by) {
        if (blockedSeen.size() >= 12 || (kind != Edges.DOOR_LOCKED && kind != Edges.DOOR_BLOCKED
                && kind != Edges.WINDOW_BLOCKED && kind != Edges.HOP_LOW)) {
            return;
        }
        for (Map<String, Object> seen : blockedSeen) {
            if (((Number) seen.get("fx")).intValue() == a.getX() && ((Number) seen.get("fy")).intValue() == a.getY()
                    && ((Number) seen.get("tx")).intValue() == bx && ((Number) seen.get("ty")).intValue() == by) {
                return;
            }
        }
        blockedSeen.add(Json.obj("fx", a.getX(), "fy", a.getY(), "tx", bx, "ty", by, "kind", Edges.name(kind)));
    }

    // ---- resumable search state: the A* runs in slices of PLAN_BUDGET_NS per frame ----
    private static final long PLAN_BUDGET_NS = 800_000L;
    private int sStart;
    private int sBestNode;
    private float sBestH;
    private int sGoalNode;
    private float sCostCap;
    private long sNowNs;
    private int sStartX;
    private int sStartY;
    long planStartNs;

    private boolean searchInit(IsoPlayer player) {
        IsoGridSquare start = player.getCurrentSquare();
        if (start == null) {
            return fail("player_unloaded");
        }
        barefoot = barefoot(player);
        sNowNs = System.nanoTime();
        sStartX = start.getX();
        sStartY = start.getY();
        originZ = start.getZ();
        originX = sStartX - SIDE / 2;
        originY = sStartY - SIDE / 2;
        gen++;
        heapSize = 0;
        blockedSeen.clear();
        planNodes = 0;
        planNanos = 0;
        sStart = nodeOf(sStartX, sStartY, originZ);
        if (sStart < 0) {
            return fail("player_unloaded");
        }
        visitGen[sStart] = gen;
        closed[sStart] = false;
        gCost[sStart] = 0f;
        parent[sStart] = -1;
        heapPush(sStart, heuristic(sStartX, sStartY));
        sBestNode = -1;
        sBestH = Float.MAX_VALUE;
        sGoalNode = -1;
        sCostCap = goalKind == GOAL_HEAD
                ? Math.max(8f, 2.2f * octile(Math.abs(goalX - player.getX()), Math.abs(goalY - player.getY())) + 6f) : INF;
        return true;
    }

    /** Relaxes the edge node -> nnode (cost already includes the step); pushes the target when it improved. */
    private void relax(int node, float gHere, int nnode, float cost, int nx, int ny) {
        float ng = gHere + cost;
        if (ng > sCostCap) {
            return;
        }
        if (visitGen[nnode] != gen || ng < gCost[nnode]) {
            visitGen[nnode] = gen;
            closed[nnode] = false;
            gCost[nnode] = ng;
            parent[nnode] = node;
            heapPush(nnode, ng + heuristic(nx, ny));
        }
    }

    /** Expands nodes for at most budgetNs; true when the search has ended (goal found, exhausted or node limit). */
    private boolean searchRun(IsoPlayer player, long budgetNs) {
        IsoCell cell = IsoWorld.instance.currentCell;
        long deadline = System.nanoTime() + budgetNs;
        int sinceCheck = 0;
        while (heapSize > 0 && planNodes < NODE_LIMIT) {
            if (++sinceCheck >= 24) {
                sinceCheck = 0;
                if (System.nanoTime() > deadline) {
                    return false;
                }
            }
            int node = heapPop();
            if (closed[node]) {
                continue;
            }
            closed[node] = true;
            planNodes++;
            int cx = nodeX(node);
            int cy = nodeY(node);
            int cz = nodeZ(node);
            IsoGridSquare cur = squareAt(cell, cx, cy, cz);
            if (cur == null) {
                continue;
            }
            if (goalKind != GOAL_HEAD && node != sStart && isGoal(cur, cx, cy)) {
                sGoalNode = node;
                return true;
            }
            if (goalKind == GOAL_APPROACH && node == sStart && isGoal(cur, cx, cy)) {
                sGoalNode = node;
                return true;
            }
            if (goalKind == GOAL_HEAD) {
                float h = octile(Math.abs(cx + 0.5f - goalX), Math.abs(cy + 0.5f - goalY));
                if (h < sBestH - 1e-3f) {
                    sBestH = h;
                    sBestNode = node;
                }
                if (h < 0.75f) {
                    sGoalNode = node;
                    return true;
                }
            }
            float gHere = gCost[node];
            boolean onStairs = Stairs.part(cur) != Stairs.NONE;
            if (onStairs || stairsOk) {
                // a flight is entered and left along its axis only; standing on one, the axis is the only way
                for (int d = 0; d < 4; d++) {
                    IsoGridSquare nb = Stairs.step(cell, cur, d);
                    if (nb == null) {
                        continue;
                    }
                    int nx = nb.getX();
                    int ny = nb.getY();
                    int nz = nb.getZ();
                    int nnode = nodeOf(nx, ny, nz);
                    if (nnode < 0 || visitGen[nnode] == gen && closed[nnode] || blacklisted(cx, cy, cz, nx, ny, nz, sNowNs)) {
                        continue;
                    }
                    relax(node, gHere, nnode, nz != cz ? STAIR_LEVEL_COST : STAIR_TILE_COST, nx, ny);
                }
                if (onStairs) {
                    continue;
                }
            }
            for (int d = 0; d < 8; d++) {
                int nx = cx + DX[d];
                int ny = cy + DY[d];
                int nnode = nodeOf(nx, ny, cz);
                if (nnode < 0) {
                    continue;
                }
                if (visitGen[nnode] == gen && closed[nnode]) {
                    continue;
                }
                IsoGridSquare nb = squareAt(cell, nx, ny, cz);
                if (nb == null) {
                    continue;
                }
                float cost;
                if (d < 4) {
                    int kind = Edges.classify(cur, nb, player);
                    cost = stepCost(kind);
                    if (cost >= INF) {
                        noteBlocked(cur, kind, nx, ny);
                        continue;
                    }
                    if (blacklisted(cx, cy, cz, nx, ny, cz, sNowNs)) {
                        continue;
                    }
                    // 0.7.4: broken glass under a bare foot / a bush: walk round it (see NavHazard)
                    float hazard = hazardCost(nb);
                    if (hazard >= NavHazard.INF) {
                        continue;
                    }
                    cost += hazard;
                } else {
                    cost = diagonalCost(cell, cur, nb, cx, cy, DX[d], DY[d], player);
                    if (cost >= INF) {
                        continue;
                    }
                    // 0.7.2: a diagonal leg that was blacklisted (it is what a stuck body most often reports) is honoured
                    if (blacklisted(cx, cy, cz, nx, ny, cz, sNowNs)) {
                        continue;
                    }
                    float hazard = hazardCost(nb);
                    if (hazard >= NavHazard.INF) {
                        continue;
                    }
                    cost += hazard;
                }
                if (avoidN > 0 && goalKind == GOAL_OUTSIDE) {
                    cost += avoidCost(nx, ny);
                }
                relax(node, gHere, nnode, cost, nx, ny);
            }
        }
        return true;
    }

    /** Turns the finished search into a path (or a failure reason). */
    private boolean searchFinish(IsoPlayer player) {
        IsoCell cell = IsoWorld.instance.currentCell;
        int goalNode = sGoalNode;
        if (goalNode < 0 && goalKind == GOAL_HEAD && sBestNode >= 0) {
            goalNode = sBestNode;
            headShortfall = sBestH;
        }
        if (goalNode < 0) {
            return fail(goalKind == GOAL_BUILDING ? "no_entrance" : goalKind == GOAL_OUTSIDE ? "no_exit" : "unreachable");
        }
        if (goalNode == sStart && goalKind != GOAL_HEAD && goalKind != GOAL_APPROACH) {
            // already there: a one-node path
            pathLen = 1;
            pathX[0] = sStartX;
            pathY[0] = sStartY;
            pathZ[0] = originZ;
            pathOnStairs[0] = false;
            pathTight[0] = false;
            pathHole[0] = false;
            pathKind[0] = Edges.OPEN;
            pathObj[0] = null;
            planCost = 0f;
            return true;
        }
        int len = 0;
        for (int n = goalNode; n >= 0 && len < MAX_PATH; n = parent[n]) {
            pathX[len] = nodeX(n);
            pathY[len] = nodeY(n);
            pathZ[len] = nodeZ(n);
            len++;
            if (n == sStart) {
                break;
            }
        }
        for (int i = 0, j = len - 1; i < j; i++, j--) {
            int tx = pathX[i];
            pathX[i] = pathX[j];
            pathX[j] = tx;
            int ty = pathY[i];
            pathY[i] = pathY[j];
            pathY[j] = ty;
            int tz = pathZ[i];
            pathZ[i] = pathZ[j];
            pathZ[j] = tz;
        }
        pathLen = len;
        planCost = gCost[goalNode];
        pathKind[0] = Edges.OPEN;
        pathObj[0] = null;
        pathOnStairs[0] = Stairs.part(squareAt(cell, pathX[0], pathY[0], pathZ[0])) != Stairs.NONE;
        pathHole[0] = besideHole(cell, pathX[0], pathY[0], pathZ[0]);
        pathTight[0] = pathHole[0];
        for (int i = 1; i < len; i++) {
            IsoGridSquare a = squareAt(cell, pathX[i - 1], pathY[i - 1], pathZ[i - 1]);
            IsoGridSquare b = squareAt(cell, pathX[i], pathY[i], pathZ[i]);
            pathOnStairs[i] = Stairs.part(b) != Stairs.NONE;
            // a waypoint beside a hole, or the first one after such a waypoint (the turn out of a landing): taken exactly
            pathHole[i] = besideHole(cell, pathX[i], pathY[i], pathZ[i]);
            pathTight[i] = pathHole[i] || pathHole[i - 1];
            if (pathZ[i] != pathZ[i - 1] || Stairs.part(a) != Stairs.NONE || Stairs.part(b) != Stairs.NONE) {
                pathKind[i] = Edges.STAIRS;
                pathObj[i] = null;
            } else if (pathX[i] != pathX[i - 1] && pathY[i] != pathY[i - 1]) {
                pathKind[i] = Edges.OPEN;
                pathObj[i] = null;
            } else {
                pathKind[i] = Edges.classify(a, b, player);
                pathObj[i] = Edges.object;
            }
        }
        return true;
    }
    /** A loaded neighbour without a floor: on an upper floor that is the well above a flight (open on the landing side, a step into it is a step down the stairs). */
    private static boolean besideHole(IsoCell cell, int x, int y, int z) {
        for (int d = 0; d < 4; d++) {
            IsoGridSquare n = cell.getGridSquare(x + DX[d], y + DY[d], z);
            if (n != null && !n.TreatAsSolidFloor()) {
                return true;
            }
        }
        return false;
    }

    /** One frame of planning; leaves status PLANNING until the search has ended. */
    private void planTick(IsoPlayer player, long nowNs) {
        long t0 = System.nanoTime();
        boolean ended = searchRun(player, PLAN_BUDGET_NS);
        planNanos += System.nanoTime() - t0;
        if (!ended) {
            return;
        }
        if (!searchFinish(player)) {
            return;
        }
        status = MOVING;
        idx = pathLen > 1 ? 1 : 0;
        idxSinceNs = nowNs;
        watch.restart(nowNs, player.getX(), player.getY());
    }
    private float diagonalCost(IsoCell cell, IsoGridSquare a, IsoGridSquare b, int x, int y, int dx, int dy, IsoPlayer player) {
        if (!Edges.standable(b)) {
            return INF;
        }
        IsoGridSquare s1 = squareAt(cell, x + dx, y, a.getZ());
        IsoGridSquare s2 = squareAt(cell, x, y + dy, a.getZ());
        if (s1 == null || s2 == null) {
            return INF;
        }
        if (Edges.classify(a, s1, player) != Edges.OPEN || Edges.classify(s1, b, player) != Edges.OPEN
                || Edges.classify(a, s2, player) != Edges.OPEN || Edges.classify(s2, b, player) != Edges.OPEN) {
            return INF;
        }
        // the engine's verdict for the corner itself (a diagonal step across a wall's end, a thumpable or a solid beside it)
        if (Edges.engineBlocks(a, b)) {
            return INF;
        }
        return 1.4142f;
    }

    // ------------------------------------------------------------------------------------------------------
    // execution (60 Hz)
    // ------------------------------------------------------------------------------------------------------

    /** One frame of steering. Sets hand.move/run only; the caller owns aim. */
    void step(IsoPlayer player, Hand hand, Threats threats, long nowNs, Telemetry telemetry, long frame) {
        if (PLANNING.equals(status)) {
            planTick(player, nowNs);
            return;
        }
        if (!MOVING.equals(status)) {
            return;
        }
        float px = player.getX();
        float py = player.getY();
        if (nowNs - startedNs > timeoutMs * 1_000_000L) {
            finish(FAILED, "timeout");
            return;
        }
        if (clearance > 0 && threats.standingCount > 0 && threats.nearestStanding < clearance) {
            finish(FAILED, "aborted_zombie");
            return;
        }
        if (nowNs - trailNs > 250_000_000L && trailLen < TRAIL) {
            trailX[trailLen] = px;
            trailY[trailLen] = py;
            trailZ[trailLen] = player.getZ();
            trailLen++;
            trailNs = nowNs;
        }
        if (nowNs < climbUntilNs) {
            // the climb animation moves the body on its own terms: neither a stall nor a stuck window runs through it (0.7.2)
            holdStuckWindow(player, nowNs);
            hand.move = false;
            return;
        }
        // 0.7.4: a door was just pushed open — stand at the frame and look through it before stepping in. The shut door hid
        // whatever was behind it from the guard; now it can be seen, and a standing one within 3.5 tiles ends the order.
        if (doorPeekFrames > 0) {
            doorPeekFrames--;
            if (threats.nearestStanding <= DOOR_PEEK_DIST) {
                interrupt("blocked_by_zombies");
                return;
            }
            holdStuckWindow(player, nowNs);
            hand.move = false;
            return;
        }
        // advance waypoints
        while (idx < pathLen) {
            boolean last = idx == pathLen - 1;
            float wx = pathX[idx] + 0.5f;
            float wy = pathY[idx] + 0.5f;
            float d = (float) Math.hypot(wx - px, wy - py);
            float reach = last ? Math.max(0.28f, Math.min(arrivalRadius, 0.45f)) : 0.34f;
            boolean plain = pathKind[idx] == Edges.OPEN || pathKind[idx] == Edges.DOOR_OPEN || pathKind[idx] == Edges.STAIRS;
            // the foot / the landing in front of a flight is taken tighter (the flight is entered along its axis, the side is a wall)
            boolean mouth = !last && pathOnStairs[idx + 1] && !pathOnStairs[idx];
            boolean tight = mouth || pathTight[idx] && !pathOnStairs[idx];
            if (mouth) {
                reach = 0.22f;
            } else if (tight) {
                reach = Math.min(reach, 0.28f);
            }
            // a waypoint of another floor does not count while the character is still on this one (the way back under a landing)
            float level = pathOnStairs[idx] ? 1.1f : 0.45f;
            boolean sameLevel = player.getZ() >= pathZ[idx] - 0.45f && player.getZ() <= pathZ[idx] + level;
            boolean passed = false;
            if (plain) {
                // the body turns slowly and can orbit a waypoint it never gets within 0.34 of: grow the capture radius the
                // longer it has been the target, and accept a waypoint the character has already passed
                float waited = (nowNs - idxSinceNs) * 1e-9f;
                if (waited > (tight ? 1.6f : 0.7f)) {
                    reach += Math.min(tight ? 0.18f : 0.8f, (waited - (tight ? 1.6f : 0.7f)) * 0.5f);
                }
                if (!last && d < 1.1f && !tight) {
                    float ux = pathX[idx + 1] - pathX[idx];
                    float uy = pathY[idx + 1] - pathY[idx];
                    float ul = (float) Math.sqrt(ux * ux + uy * uy);
                    // beyond the waypoint along the next leg AND still near that leg's line: the body that swung wide round a
                    // corner has not passed it (on an upper floor wide means over the stairwell)
                    passed = (px - wx) * ux + (py - wy) * uy > 0.08f * ul && Math.abs((px - wx) * uy - (py - wy) * ux) < 0.7f * ul;
                }
            }
            if ((d < reach || passed) && sameLevel) {
                idx++;
                idxSinceNs = nowNs;
            } else {
                break;
            }
        }
        courtesyClose(player, threats, nowNs, telemetry, frame);
        if (idx >= pathLen) {
            arrive(player, nowNs, frame, telemetry);
            return;
        }
        distanceRemaining = remaining(px, py);
        int kind = pathKind[idx];
        IsoObject obj = pathObj[idx];
        float wx = pathX[idx] + 0.5f;
        float wy = pathY[idx] + 0.5f;
        if (idx > 0 && (kind == Edges.DOOR_OPENABLE || kind == Edges.DOOR_OPEN || kind == Edges.WINDOW_CLIMB || kind == Edges.HOP_LOW)) {
            float mx = (pathX[idx - 1] + pathX[idx]) * 0.5f + 0.5f;
            float my = (pathY[idx - 1] + pathY[idx]) * 0.5f + 0.5f;
            float dm = (float) Math.hypot(mx - px, my - py);
            if (kind == Edges.DOOR_OPENABLE && obj != null && dm <= 1.25f) {
                if (!doorOpen(obj)) {
                    if (nowNs - lastToggleNs > 700_000_000L) {
                        if (toggles >= 3) {
                            blacklistLeg(idx, nowNs);
                            toggles = 0;
                            replanOrFail(player, nowNs, frame, telemetry, "door_would_not_open");
                            return;
                        }
                        toggleDoor(obj, player);
                        toggles++;
                        // 0.7.4: what the shut door hid is now in sight: look before walking in
                        doorPeekFrames = DOOR_PEEK_FRAMES;
                        lastToggleNs = nowNs;
                        telemetry.event(frame, "door_toggle", "at " + pathX[idx - 1] + "," + pathY[idx - 1] + "->" + pathX[idx] + "," + pathY[idx]);
                    }
                    // hold just in front of the door while it swings open (not a stuck body: the windows restart afterwards)
                    if (dm < 0.9f) {
                        holdStuckWindow(player, nowNs);
                        hand.move = false;
                        return;
                    }
                } else {
                    toggles = 0;
                }
            } else if ((kind == Edges.WINDOW_CLIMB || kind == Edges.HOP_LOW) && obj != null && dm <= 0.85f) {
                startClimb(player, kind, obj, pathX[idx - 1], pathY[idx - 1], pathX[idx], pathY[idx], nowNs, telemetry, frame);
                holdStuckWindow(player, nowNs);
                hand.move = false;
                return;
            }
        }
        curWx = wx;
        curWy = wy;
        curWz = pathZ[idx];
        curIdx = idx;
        stuckCheck(player, nowNs, frame, telemetry);
        if (!MOVING.equals(status)) {
            return;
        }
        float moveDx = wx - px;
        float moveDy = wy - py;
        if (threats.n > 0 && !stairsAhead() && !pathTight[idx] && player.getCurrentSquare() != null && player.getCurrentSquare().getRoom() == null) {
            float[] steered = new float[2];
            if (NavGuard.steerVector(px, py, moveDx, moveDy, threats.n, threats.x, threats.y, threats.dist,
                    threats.prone, threats.window, threats.climbing, steered)) {
                float sLen = (float) Math.hypot(steered[0], steered[1]);
                if (sLen > 1e-3f) {
                    IsoCell cell = IsoWorld.instance == null ? null : IsoWorld.instance.currentCell;
                    IsoGridSquare here = player.getCurrentSquare();
                    int probeX = (int) Math.floor(px + steered[0] / sLen);
                    int probeY = (int) Math.floor(py + steered[1] / sLen);
                    IsoGridSquare probeSq = cell == null ? null : squareAt(cell, probeX, probeY, here.getZ());
                    if (probeSq != null && (probeSq == here || Edges.classify(here, probeSq, player) == Edges.OPEN)) {
                        moveDx = steered[0];
                        moveDy = steered[1];
                    }
                }
            }
        }
        hand.setWorldMove(moveDx, moveDy);
        // 0.7.4: never run in a bush or among trees (the branches cut): walk through, run only on open ground
        hand.run = run && straightAhead(px, py) && !stairsAhead() && !noRunHere(player);
    }

    /**
     * Bridge 0.7.1: the character has walked through an open door (one it pushed open a moment ago, or one that stood open) and is now
     * 0.6-1.3 tiles beyond the frame: pull it shut with one ToggleDoor, no stop and no turn (the hand is not touched). A walk shuts only
     * the door of a house (one side in a room, the other outdoors) so the rooms of the character's own house stay open to look through;
     * a retreat out of a house (escapeClose) shuts every door it passes. Never one door twice in a trip, never with a zombie at the frame
     * (a door does not close on one), never a door the rest of the path goes back through.
     */
    private void courtesyClose(IsoPlayer player, Threats threats, long nowNs, Telemetry telemetry, long frame) {
        if (!autoCloseDoors || idx < 1 || closedCount >= closedKeys.length) {
            return;
        }
        float px = player.getX();
        float py = player.getY();
        IsoCell cell = IsoWorld.instance.currentCell;
        for (int k = idx - 1; k >= Math.max(1, idx - 2); k--) {
            int kind = pathKind[k];
            IsoObject obj = pathObj[k];
            if (obj == null || (kind != Edges.DOOR_OPENABLE && kind != Edges.DOOR_OPEN) || pathZ[k] != pathZ[k - 1] || !doorOpen(obj)) {
                continue;
            }
            int ax = pathX[k - 1];
            int ay = pathY[k - 1];
            int bx = pathX[k];
            int by = pathY[k];
            long key = DoorCourtesy.key(ax, ay, bx, by, pathZ[k]);
            boolean taken = false;
            for (int i = 0; i < closedCount; i++) {
                taken |= closedKeys[i] == key;
            }
            float ux = bx - ax;
            float uy = by - ay;
            float mx = (ax + bx) * 0.5f + 0.5f;
            float my = (ay + by) * 0.5f + 0.5f;
            float past = (px - mx) * ux + (py - my) * uy;
            float lateral = Math.abs((px - mx) * uy - (py - my) * ux);
            IsoGridSquare sa = squareAt(cell, ax, ay, pathZ[k - 1]);
            IsoGridSquare sb = squareAt(cell, bx, by, pathZ[k]);
            boolean exterior = DoorCourtesy.exteriorDoor(sa != null && sa.getRoom() != null, sb != null && sb.getRoom() != null);
            float nearestZombie = Float.POSITIVE_INFINITY;
            for (int i = 0; i < threats.n; i++) {
                nearestZombie = Math.min(nearestZombie, (float) Math.hypot(threats.x[i] - mx, threats.y[i] - my));
            }
            if (!DoorCourtesy.shouldClose(autoCloseDoors, escapeClose, exterior, true, taken, past, lateral, nearestZombie)) {
                continue;
            }
            boolean needed = false;
            for (int j = idx; j < pathLen && !needed; j++) {
                needed = j >= 1 && (pathKind[j] == Edges.DOOR_OPENABLE || pathKind[j] == Edges.DOOR_OPEN)
                        && DoorCourtesy.key(pathX[j - 1], pathY[j - 1], pathX[j], pathY[j], pathZ[j]) == key;
            }
            if (needed) {
                continue;
            }
            closedKeys[closedCount++] = key;
            toggleDoor(obj, player);
            doorsClosed++;
            telemetry.event(frame, "door_auto_close", "at " + ax + "," + ay + "->" + bx + "," + by + (exterior ? " (house door)" : " (inner door)")
                    + " " + round2f(past) + " tiles past it" + (escapeClose ? ", retreat" : ""));
            return;
        }
    }

    private static float round2f(float v) {
        return Math.round(v * 100f) / 100f;
    }

    /** A flight within the next three waypoints: walked, not run (the mouth is a turn and the sides are walls). */
    private boolean stairsAhead() {
        for (int k = Math.max(0, idx - 1); k < Math.min(pathLen, idx + 3); k++) {
            if (pathKind[k] == Edges.STAIRS) {
                return true;
            }
        }
        return false;
    }

    /** Running only while the next legs are nearly straight: the body turns slowly and overshoots corners at full speed. */
    private boolean straightAhead(float px, float py) {
        if (idx >= pathLen) {
            return false;
        }
        float ax = pathX[idx] + 0.5f - px;
        float ay = pathY[idx] + 0.5f - py;
        float la = (float) Math.sqrt(ax * ax + ay * ay);
        if (pathLen - idx <= 1 && la < 2.0f) {
            return false;
        }
        for (int k = idx; k < Math.min(pathLen - 1, idx + 2); k++) {
            float bx = pathX[k + 1] - pathX[k];
            float by = pathY[k + 1] - pathY[k];
            float lb = (float) Math.sqrt(bx * bx + by * by);
            if (la < 1e-3f || lb < 1e-3f) {
                continue;
            }
            if ((ax * bx + ay * by) / (la * lb) < 0.92f) {
                return false;
            }
            ax = bx;
            ay = by;
            la = lb;
        }
        return true;
    }

    private float remaining(float px, float py) {
        float total = 0f;
        float cx = px;
        float cy = py;
        for (int i = idx; i < pathLen; i++) {
            float wx = pathX[i] + 0.5f;
            float wy = pathY[i] + 0.5f;
            total += (float) Math.hypot(wx - cx, wy - cy);
            cx = wx;
            cy = wy;
        }
        return total;
    }

    private static boolean doorOpen(IsoObject obj) {
        if (obj instanceof IsoDoor d) {
            return d.IsOpen();
        }
        return obj instanceof IsoThumpable t && t.IsOpen();
    }

    private static void toggleDoor(IsoObject obj, IsoPlayer player) {
        if (obj instanceof IsoDoor d) {
            d.ToggleDoor(player);
        } else if (obj instanceof IsoThumpable t) {
            t.ToggleDoor(player);
        }
    }

    private void startClimb(IsoPlayer player, int kind, IsoObject obj, int ax, int ay, int bx, int by, long nowNs,
                            Telemetry telemetry, long frame) {
        float dx = bx - ax;
        float dy = by - ay;
        player.setTargetAndCurrentDirection(dx, dy);
        if (obj instanceof IsoWindow closed && !closed.IsOpen() && !closed.isSmashed()) {
            closed.ToggleWindow(player);
            telemetry.event(frame, "window_open", ax + "," + ay + "->" + bx + "," + by);
        }
        if (kind == Edges.HOP_LOW) {
            IsoDirections dir = dx > 0 ? IsoDirections.E : dx < 0 ? IsoDirections.W : dy > 0 ? IsoDirections.S : IsoDirections.N;
            player.climbOverFence(dir);
        } else if (obj instanceof IsoWindow w) {
            player.climbThroughWindow(w);
        } else if (obj instanceof IsoThumpable t) {
            player.climbThroughWindow(t);
        } else if (obj instanceof IsoWindowFrame f) {
            player.climbThroughWindowFrame(f);
        }
        climbUntilNs = nowNs + 2_500_000_000L;
        telemetry.event(frame, "climb", Edges.name(kind) + " " + ax + "," + ay + "->" + bx + "," + by);
    }

    /**
     * The stuck / stall windows start over from here: used while the navigator itself holds the body (a door swinging open, a window
     * climb) so that the wait is never read as a body that cannot walk once the walk resumes.
     */
    private void holdStuckWindow(IsoPlayer player, long nowNs) {
        watch.restart(nowNs, player.getX(), player.getY());
        idxSinceNs = nowNs;
    }

    /** True while the engine itself refuses movement input (IsoPlayer.updateMovementFromInput returns at once): not a wall, not an edge. */
    private static boolean engineRefusesMovement(IsoPlayer player) {
        return player.getIgnoreMovement() || player.isBlockMovement() || player.isAsleep() || player.isSitOnGround()
                || player.isSittingOnFurniture() || player.isClimbing();
    }

    /** What the engine says about the body at the moment a stuck window ends (collision flags, movement lock, state), for the telemetry text. */
    private static String engineNote(IsoPlayer player) {
        IsoGridSquare cur = player.getCurrentSquare();
        StringBuilder text = new StringBuilder(" | engine: state=").append(player.getCurrentStateName())
                .append(" ignoreMove=").append(player.getIgnoreMovement()).append(" blockMove=").append(player.isBlockMovement())
                .append(" collided=").append(player.isCollidedN() ? "N" : "").append(player.isCollidedS() ? "S" : "")
                .append(player.isCollidedE() ? "E" : "").append(player.isCollidedW() ? "W" : "")
                .append(" actions=").append(player.getCharacterActions().size()).append(" square=")
                .append(cur == null ? "null" : cur.getX() + "," + cur.getY() + "," + cur.getZ());
        if (player.getCollidedObject() != null) {
            text.append(" collidedObj=").append(player.getCollidedObject().getClass().getSimpleName());
        }
        return text.toString();
    }

    /**
     * Blacklists what a stuck body was really attempting: the reported leg path[idx-1] -> path[idx], and the steps from the square the
     * body actually stands on to those two waypoints (the capture radius grows while the body waits, so the waypoint index can run
     * ahead of a body that never left its first square; blacklisting only the reported leg would let the replan pick the same first
     * step again).
     */
    private void blacklistStuck(IsoPlayer player, long nowNs) {
        if (idx <= 0 || idx >= pathLen) {
            return;
        }
        blacklistLeg(idx, nowNs);
        int bx = (int) Math.floor(player.getX());
        int by = (int) Math.floor(player.getY());
        for (int k = idx - 1; k <= idx; k++) {
            int ddx = Math.abs(pathX[k] - bx);
            int ddy = Math.abs(pathY[k] - by);
            if (pathKind[k] == Edges.STAIRS || pathZ[k] != pathZ[idx] || ddx > 1 || ddy > 1 || ddx + ddy == 0) {
                continue;
            }
            blacklist(bx, by, pathZ[k], pathX[k], pathY[k], pathZ[k], nowNs);
        }
    }

    private void stuckCheck(IsoPlayer player, long nowNs, long frame, Telemetry telemetry) {
        boolean onLeg = idx > 0 && idx < pathLen;
        StuckWatch.Verdict verdict = watch.check(nowNs, onLeg ? idxSinceNs : nowNs, player.getX(), player.getY(), engineRefusesMovement(player));
        switch (verdict) {
            case OK:
                return;
            case HOLD:
                // the engine is not taking the input (hit reaction, getting up, a window worked): wait it out for a moment
                idxSinceNs = nowNs;
                return;
            case STALL:
            case GIVE_UP_STALL:
                // moving, but not getting any closer to the waypoint (orbiting): treat it as stuck
                idxSinceNs = nowNs;
                blacklistStuck(player, nowNs);
                telemetry.event(frame, "nav_stall", "waypoint " + pathX[idx] + "," + pathY[idx] + " not reached for 2.5 s" + engineNote(player));
                if (verdict == StuckWatch.Verdict.GIVE_UP_STALL) {
                    finish(FAILED, "stalled");
                    return;
                }
                replanOrFail(player, nowNs, frame, telemetry, "stall");
                return;
            default:
                break;
        }
        if (onLeg) {
            blacklistStuck(player, nowNs);
            telemetry.event(frame, "nav_stuck_at", "player " + Math.round(player.getX() * 100) / 100.0 + "," + Math.round(player.getY() * 100) / 100.0
                    + " leg " + pathX[idx - 1] + "," + pathY[idx - 1] + "->" + pathX[idx] + "," + pathY[idx] + " kind=" + Edges.name(pathKind[idx])
                    + " strike " + watch.strikes() + " target square: " + describeSquare(IsoWorld.instance.currentCell.getGridSquare(pathX[idx], pathY[idx], pathZ[idx]))
                    + engineNote(player));
        }
        if (verdict == StuckWatch.Verdict.GIVE_UP_STUCK) {
            finish(FAILED, "stuck");
            telemetry.event(frame, "nav_stuck", "no progress for 2.1 s");
            return;
        }
        replanOrFail(player, nowNs, frame, telemetry, "stuck");
    }

    private static String describeSquare(IsoGridSquare s) {
        if (s == null) {
            return "null";
        }
        StringBuilder text = new StringBuilder();
        text.append("free=").append(s.isFree(false)).append(" solid=").append(s.isSolid()).append(" solidTrans=").append(s.isSolidTrans())
                .append(" movers=").append(s.getMovingObjects().size()).append(" objs=[");
        List<IsoObject> objects = s.getObjects();
        for (int i = 0; i < Math.min(8, objects.size()); i++) {
            IsoObject o = objects.get(i);
            text.append(i > 0 ? "; " : "").append(o.getClass().getSimpleName()).append(":").append(o.getSpriteName());
        }
        return text.append("]").toString();
    }

    private void replanOrFail(IsoPlayer player, long nowNs, long frame, Telemetry telemetry, String why) {
        replans++;
        if (replans > 6) {
            finish(FAILED, why);
            return;
        }
        telemetry.event(frame, "nav_replan", why + " #" + replans);
        if (!replan(player, nowNs, why)) {
            finish(FAILED, reason.isEmpty() ? why : reason);
        }
    }

    private void arrive(IsoPlayer player, long nowNs, long frame, Telemetry telemetry) {
        if (goalKind == GOAL_BUILDING && !phase2) {
            // inside the door; walk on to the middle of the room we stepped into
            IsoGridSquare own = player.getCurrentSquare();
            RoomDef room = own == null ? null : own.getRoomDef();
            if (room != null) {
                float rx = room.getX() + room.getW() * 0.5f;
                float ry = room.getY() + room.getH() * 0.5f;
                if (Math.hypot(rx - player.getX(), ry - player.getY()) > 1.8) {
                    phase2 = true;
                    goalKind = GOAL_ROOM;
                    goalRoomId = room.getID();
                    goalZ = own.getZ();
                    goalX = rx;
                    goalY = ry;
                    // a room-centre goal: aim for the free square nearest the centre of the room
                    int cx = (int) Math.floor(rx);
                    int cy = (int) Math.floor(ry);
                    goalKind = GOAL_POINT;
                    goalX = cx + 0.5f;
                    goalY = cy + 0.5f;
                    if (!replan(player, nowNs, "into_room")) {
                        finish(ARRIVED, "entered_building");
                    }
                    return;
                }
            }
            finish(ARRIVED, "entered_building");
            return;
        }
        if (goalKind == GOAL_HEAD) {
            if (headShortfall > 1.5f) {
                headBlockedBy = "obstacle";
                finish(ARRIVED, "blocked_short");
            } else {
                finish(ARRIVED, "reached");
            }
            return;
        }
        finish(ARRIVED, phase2 ? "entered_building" : "reached");
    }

    private void finish(String newStatus, String why) {
        status = newStatus;
        reason = why;
        pathLen = 0;
        doorPeekFrames = 0;
    }

    // ------------------------------------------------------------------------------------------------------
    // reporting
    // ------------------------------------------------------------------------------------------------------

    Map<String, Object> describe() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("moveId", moveId);
        out.put("verb", verb);
        out.put("status", status);
        out.put("reason", reason);
        out.put("distanceRemaining", Math.round(distanceRemaining * 100.0) / 100.0);
        out.put("replans", replans);
        if (goalAdjusted) {
            out.put("goalAdjustedTo", Json.obj("x", goalX, "y", goalY));
        }
        out.put("planMicros", planNanos / 1000);
        out.put("planNodes", planNodes);
        out.put("planCost", Math.round(planCost * 100.0) / 100.0);
        out.put("pathNodes", pathLen);
        out.put("goalZ", goalZ);
        out.put("waypointIndex", idx);
        if (goalKind == GOAL_HEAD) {
            out.put("headShortfall", Math.round(headShortfall * 100.0) / 100.0);
            out.put("blockedBy", headBlockedBy);
        }
        if (!blockedSeen.isEmpty()) {
            out.put("blockedEdges", new ArrayList<>(blockedSeen));
        }
        return out;
    }

    Map<String, Object> planJson() {
        Map<String, Object> out = describe();
        List<Object> nodes = new ArrayList<>();
        List<Object> edges = new ArrayList<>();
        for (int i = 0; i < pathLen && i < 200; i++) {
            nodes.add(List.of(pathX[i], pathY[i], pathZ[i]));
            if (pathKind[i] != Edges.OPEN) {
                edges.add(Json.obj("at", i, "x", pathX[i], "y", pathY[i], "z", pathZ[i], "kind", Edges.name(pathKind[i])));
            }
        }
        out.put("nodes", nodes);
        out.put("specialEdges", edges);
        return out;
    }

    /** Positions walked since the order began, one every 250 ms: [x, y, z] (z is fractional on a flight of stairs). */
    List<Object> trail() {
        List<Object> out = new ArrayList<>();
        for (int i = 0; i < trailLen; i++) {
            out.add(List.of(Math.round(trailX[i] * 100.0) / 100.0, Math.round(trailY[i] * 100.0) / 100.0, Math.round(trailZ[i] * 100.0) / 100.0));
        }
        return out;
    }
}
