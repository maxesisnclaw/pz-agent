package pzagent.cerebellum;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.BuildingDef;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.RoomDef;
import zombie.iso.SpriteDetails.IsoFlagType;
import zombie.iso.objects.IsoDoor;
import zombie.iso.objects.IsoThumpable;
import zombie.iso.objects.IsoWindow;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** /topology, /sectors and /fences: read-only semantic views built on {@link Edges}. Main thread only. */
final class Reports {
    private static final String[] COMPASS = {"E", "SE", "S", "SW", "W", "NW", "N", "NE"};
    private static final String[] SECTOR_NAMES = {"N", "NE", "E", "SE", "S", "SW", "W", "NW"};
    private static final int[] SECTOR_DX = {0, 1, 1, 1, 0, -1, -1, -1};
    private static final int[] SECTOR_DY = {-1, -1, 0, 1, 1, 1, 0, -1};
    private static final int[] DX4 = {0, 1, 0, -1};
    private static final int[] DY4 = {-1, 0, 1, 0};
    private static final int BFS_RADIUS_MAX = 45;
    private static final int SIDE = BFS_RADIUS_MAX * 2 + 1;

    // BFS scratch (preallocated)
    private static final int[] visitStamp = new int[SIDE * SIDE];
    private static final short[] distance = new short[SIDE * SIDE];
    private static final int[] queue = new int[SIDE * SIDE];
    private static final IsoGridSquare[] squares = new IsoGridSquare[SIDE * SIDE];
    private static final int[] sqStamp = new int[SIDE * SIDE];
    private static final IsoGridSquare[] sqCache = new IsoGridSquare[SIDE * SIDE];
    private static final byte[] standState = new byte[SIDE * SIDE];
    private static int stamp;

    private Reports() { }

    static String compass(double dx, double dy) {
        double deg = Math.toDegrees(Math.atan2(dy, dx));
        if (deg < 0) {
            deg += 360;
        }
        return COMPASS[(int) Math.round(deg / 45.0) % 8];
    }

    private static Long defId(IsoGridSquare sq) {
        if (sq == null) {
            return null;
        }
        RoomDef room = sq.getRoomDef();
        if (room != null && room.getBuilding() != null) {
            return room.getBuilding().getID();
        }
        return null;
    }

    private static Object idText(Long id) {
        return id == null ? null : Long.toString(id);
    }

    private static Map<String, Object> sq(IsoGridSquare s) {
        if (s == null) {
            return null;
        }
        RoomDef room = s.getRoomDef();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("x", s.getX());
        out.put("y", s.getY());
        out.put("roomDefId", room == null ? null : Long.toString(room.getID()));
        out.put("room", room == null ? null : room.getName());
        out.put("outside", s.isOutside());
        return out;
    }

    private static Map<String, Object> state(IsoObject obj, int kind) {
        Map<String, Object> st = new LinkedHashMap<>();
        if (obj instanceof IsoDoor d) {
            st.put("open", d.IsOpen());
            st.put("locked", d.isLocked() || d.isLockedByKey());
            st.put("lockedByKey", d.isLockedByKey());
            st.put("barricaded", d.isBarricaded());
            st.put("obstructed", d.isObstructed());
        } else if (obj instanceof IsoThumpable t) {
            st.put("open", t.IsOpen());
            st.put("locked", t.isLocked() || t.isLockedByKey() || t.isLockedByPadlock());
            st.put("lockedByKey", t.isLockedByKey());
            st.put("barricaded", t.isBarricaded());
            st.put("obstructed", t.isObstructed());
        } else if (obj instanceof IsoWindow w) {
            st.put("open", w.IsOpen());
            st.put("locked", w.isLocked() || w.isPermaLocked());
            st.put("barricaded", w.isBarricaded());
            st.put("smashed", w.isSmashed());
            st.put("glassRemoved", w.isGlassRemoved());
        }
        st.put("edgeKind", Edges.name(kind));
        return st;
    }

    private static String typeOf(int kind, IsoObject obj) {
        switch (kind) {
            case Edges.DOOR_OPEN:
            case Edges.DOOR_OPENABLE:
            case Edges.DOOR_LOCKED:
            case Edges.DOOR_BLOCKED:
                return "door";
            case Edges.WINDOW_CLIMB:
            case Edges.WINDOW_BLOCKED:
                return "window";
            case Edges.HOP_LOW:
                return "fence";
            default:
                return obj == null ? "open_wall" : "other";
        }
    }

    // ------------------------------------------------------------------------------------------------------
    // /topology
    // ------------------------------------------------------------------------------------------------------

    private static String cacheKey;
    private static long cacheNs;
    private static Map<String, Object> cacheValue;
    private static double cacheComputeMs;
    private static final long CACHE_TTL_NS = 1_000_000_000L;

    /**
     * Rooms / openings / fences come from a BFS of {@code radius} squares over passable edges; the nearby buildings list uses
     * the same BFS to decide whether an entrance can be reached (an entrance whose outside square lies beyond the BFS box is
     * reported with reachable=null; ask for {@code bfsRadius=40} to scan that far, at ~4x the cost). Identical queries from
     * the same square within one second are answered from a cache (cached=true), which is what keeps polling cheap.
     */
    static Map<String, Object> topology(IsoPlayer player, int radius, int buildingRadius, boolean withBuildings, int bfsRequest,
                                        boolean fresh) {
        IsoGridSquare here = player.getCurrentSquare();
        long now = System.nanoTime();
        String key = here == null ? "" : here.getX() + "," + here.getY() + "," + here.getZ() + "," + radius + "," + buildingRadius
                + "," + withBuildings + "," + bfsRequest;
        if (!fresh && cacheValue != null && key.equals(cacheKey) && now - cacheNs < CACHE_TTL_NS) {
            Map<String, Object> hit = new LinkedHashMap<>(cacheValue);
            hit.put("cached", true);
            hit.put("computeMs", cacheComputeMs);
            return hit;
        }
        long t0 = System.nanoTime();
        Map<String, Object> fresh1 = computeTopology(player, radius, buildingRadius, withBuildings, bfsRequest);
        cacheComputeMs = Math.round((System.nanoTime() - t0) / 1e3) / 1000.0;
        fresh1.put("cached", false);
        fresh1.put("computeMs", cacheComputeMs);
        cacheKey = key;
        cacheNs = System.nanoTime();
        cacheValue = new LinkedHashMap<>(fresh1);
        return fresh1;
    }

    private static final int[] edgeStamp = new int[SIDE * SIDE];
    private static final byte[] edgeBits = new byte[SIDE * SIDE];
    private static long[] roomIds = new long[96];
    private static int[][] roomAgg = new int[96][3];

    private static Map<String, Object> computeTopology(IsoPlayer player, int radius, int buildingRadius, boolean withBuildings,
                                                       int bfsRequest) {
        long t0 = System.nanoTime();
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare origin = player.getCurrentSquare();
        if (origin == null) {
            throw new ApiException(409, "player_unloaded", "the player's square is not loaded");
        }
        int bfsRadius = Math.min(BFS_RADIUS_MAX, Math.max(radius, bfsRequest));
        int z = origin.getZ();
        int originX = origin.getX();
        int originY = origin.getY();
        int ox = originX - bfsRadius;
        int oy = originY - bfsRadius;
        int side = bfsRadius * 2 + 1;
        stamp++;
        int head = 0;
        int tail = 0;
        int start = (originY - oy) * side + (originX - ox);
        visitStamp[start] = stamp;
        distance[start] = 0;
        squares[start] = origin;
        sqStamp[start] = stamp;
        sqCache[start] = origin;
        standState[start] = 2;
        queue[tail++] = start;

        int roomCount = 0;
        RoomDef[] roomDefs = new RoomDef[96];
        IsoGridSquare[] roomFirst = new IsoGridSquare[96];
        List<Object> openings = new ArrayList<>();
        List<Object> fences = new ArrayList<>();
        long[] seen = new long[512];
        int seenCount = 0;
        int visited = 0;

        while (head < tail) {
            int node = queue[head++];
            visited++;
            IsoGridSquare cur = squares[node];
            int cx = ox + node % side;
            int cy = oy + node / side;
            int d = distance[node];
            boolean inReport = Math.abs(cx - originX) <= radius && Math.abs(cy - originY) <= radius;
            if (inReport) {
                long rid = cur.getRoomID();
                int slot = -1;
                for (int i = 0; i < roomCount; i++) {
                    if (roomIds[i] == rid) {
                        slot = i;
                        break;
                    }
                }
                if (slot < 0 && roomCount < 96) {
                    slot = roomCount++;
                    roomIds[slot] = rid;
                    roomDefs[slot] = rid == -1L ? null : cur.getRoomDef();
                    roomFirst[slot] = cur;
                    roomAgg[slot][0] = 0;
                    roomAgg[slot][1] = Integer.MAX_VALUE;
                    roomAgg[slot][2] = 0;
                }
                if (slot >= 0) {
                    roomAgg[slot][0]++;
                    if (d < roomAgg[slot][1]) {
                        roomAgg[slot][1] = d;
                    }
                }
            }
            for (int k = 0; k < 4; k++) {
                int nx = cx + DX4[k];
                int ny = cy + DY4[k];
                int lx = nx - ox;
                int ly = ny - oy;
                if (lx < 0 || ly < 0 || lx >= side || ly >= side) {
                    continue;
                }
                int ddx = nx - originX;
                int ddy = ny - originY;
                if (ddx * ddx + ddy * ddy > bfsRadius * bfsRadius) {
                    continue;
                }
                int nnode = ly * side + lx;
                IsoGridSquare nb;
                if (sqStamp[nnode] != stamp) {
                    sqStamp[nnode] = stamp;
                    nb = cell.getGridSquare(nx, ny, z);
                    sqCache[nnode] = nb;
                    standState[nnode] = (byte) (nb == null ? 0 : Edges.standable(nb) ? 2 : 1);
                } else {
                    nb = sqCache[nnode];
                }
                if (nb == null) {
                    continue;
                }
                int kind;
                IsoObject obj = null;
                if (standState[nnode] != 2) {
                    kind = Edges.SQUARE_BLOCKED;
                } else {
                    // the edge belongs to the square whose N / W side it is; its flag bits are computed once per square
                    boolean north = k == 0 || k == 2;
                    boolean ownerIsCur = k == 0 || k == 3;
                    int ownerNode = ownerIsCur ? node : nnode;
                    IsoGridSquare owner = ownerIsCur ? cur : nb;
                    int bit = north ? 1 : 4;
                    if (edgeStamp[ownerNode] != stamp) {
                        edgeStamp[ownerNode] = stamp;
                        edgeBits[ownerNode] = 0;
                    }
                    int bits = edgeBits[ownerNode];
                    if ((bits & (bit << 0)) == 0) {
                        bits |= bit;
                        if (Edges.edgeFlagged(owner, north)) {
                            bits |= bit << 1;
                        }
                        edgeBits[ownerNode] = (byte) bits;
                    }
                    if ((bits & (bit << 1)) == 0) {
                        kind = Edges.OPEN;
                    } else {
                        kind = Edges.classifyFlagged(cur, nb, player);
                        obj = Edges.object;
                    }
                }
                if (kind != Edges.OPEN && kind != Edges.WALL && kind != Edges.SQUARE_BLOCKED && kind != Edges.NO_SQUARE && inReport) {
                    long key = edgeKey(cur, nb);
                    boolean dup = false;
                    for (int s = 0; s < seenCount; s++) {
                        if (seen[s] == key) {
                            dup = true;
                            break;
                        }
                    }
                    if (!dup && seenCount < seen.length) {
                        seen[seenCount++] = key;
                        if (kind == Edges.HOP_LOW) {
                            if (fences.size() < 30) {
                                fences.add(opening(cur, nb, kind, obj, true));
                            }
                        } else {
                            openings.add(opening(cur, nb, kind, obj, true));
                        }
                    }
                }
                if (Edges.isPassableKind(kind) && visitStamp[nnode] != stamp) {
                    visitStamp[nnode] = stamp;
                    distance[nnode] = (short) (d + 1);
                    squares[nnode] = nb;
                    queue[tail++] = nnode;
                }
            }
        }

        // zombies per room
        ArrayList<IsoZombie> zlist = cell.getZombieList();
        for (int i = 0; i < zlist.size(); i++) {
            IsoZombie zed = zlist.get(i);
            if (zed == null || zed.isDead() || Math.abs(zed.getZ() - z) > 0.9f) {
                continue;
            }
            IsoGridSquare zs = zed.getCurrentSquare();
            if (zs == null) {
                continue;
            }
            long zr = zs.getRoomID();
            for (int s = 0; s < roomCount; s++) {
                if (roomIds[s] == zr) {
                    roomAgg[s][2]++;
                    break;
                }
            }
        }
        List<Map<String, Object>> rooms = new ArrayList<>();
        for (int s = 0; s < roomCount; s++) {
            Map<String, Object> r = new LinkedHashMap<>();
            RoomDef room = roomDefs[s];
            r.put("roomDefId", room == null ? null : Long.toString(room.getID()));
            r.put("name", room == null ? "outside" : room.getName());
            r.put("buildingDefId", idText(defId(roomFirst[s])));
            r.put("floor", z);
            r.put("z", z);
            r.put("viaStairs", false);
            r.put("areaSquares", roomAgg[s][0]);
            r.put("dist", roomAgg[s][1]);
            r.put("zombies", roomAgg[s][2]);
            rooms.add(r);
        }
        // the rest of the building the character stands in: its other floors, reached along the stairs
        List<Object> stairs = new ArrayList<>();
        long tFloors = System.nanoTime();
        otherFloors(cell, player, origin, rooms, stairs);
        double floorsMs = Math.round((System.nanoTime() - tFloors) / 1e3) / 1000.0;

        Map<String, Object> out = new LinkedHashMap<>();
        RoomDef here = origin.getRoomDef();
        Map<String, Object> originJson = new LinkedHashMap<>();
        originJson.put("x", originX);
        originJson.put("y", originY);
        originJson.put("z", z);
        originJson.put("roomDefId", here == null ? null : Long.toString(here.getID()));
        originJson.put("room", here == null ? null : here.getName());
        originJson.put("buildingDefId", idText(defId(origin)));
        originJson.put("inside", here != null && !origin.isOutside());
        out.put("origin", originJson);
        out.put("radius", radius);
        out.put("bfsRadius", bfsRadius);
        out.put("bfsSquares", visited);
        out.put("reachableRooms", rooms);
        out.put("stairs", stairs);
        out.put("floorsMs", floorsMs);
        out.put("openings", openings);
        out.put("fences", fences);
        long t1 = System.nanoTime();
        out.put("bfsMs", Math.round((t1 - t0) / 1e3) / 1000.0);
        if (withBuildings) {
            out.put("buildings", nearbyBuildings(player, origin, buildingRadius, ox, oy, side, bfsRadius));
            out.put("buildingsMs", Math.round((System.nanoTime() - t1) / 1e3) / 1000.0);
        }
        return out;
    }
    private static final int FLOOR_MIN = -2;
    private static final int FLOOR_LEVELS = 10;

    /**
     * The other floors of the building the character stands in (only then: outdoors nothing above or below is scanned): a
     * second search over the building's own squares, 4-neighbour over the same passable edges as the main one, that also takes
     * the flights of stairs (foot -> landing and back, see {@link Stairs}). Rooms found on a floor other than the character's
     * are appended to {@code rooms} (floor / z, viaStairs=true, dist = steps from the character including the 4 of a flight),
     * and every flight met is listed once in {@code stairsOut} with its foot, landing, axis and the rooms at both ends.
     */
    private static void otherFloors(IsoCell cell, IsoPlayer player, IsoGridSquare origin, List<Map<String, Object>> rooms,
                                    List<Object> stairsOut) {
        RoomDef home = origin.getRoomDef();
        if (home == null || origin.isOutside() || home.getBuilding() == null) {
            return;
        }
        BuildingDef building = home.getBuilding();
        int minX = building.getX() - 1;
        int minY = building.getY() - 1;
        int w = building.getX2() - building.getX() + 3;
        int h = building.getY2() - building.getY() + 3;
        int oz = origin.getZ();
        if (w <= 0 || h <= 0 || w > 90 || h > 90 || oz < FLOOR_MIN || oz >= FLOOR_MIN + FLOOR_LEVELS
                || origin.getX() < minX || origin.getY() < minY || origin.getX() >= minX + w || origin.getY() >= minY + h) {
            return;
        }
        boolean homeBelow = oz < 0;
        int plane = w * h;
        boolean[] seen = new boolean[plane * FLOOR_LEVELS];
        short[] dist = new short[plane * FLOOR_LEVELS];
        int[] queue = new int[plane * FLOOR_LEVELS];
        java.util.HashMap<Long, int[]> agg = new java.util.HashMap<>();
        java.util.HashMap<Long, RoomDef> defs = new java.util.HashMap<>();
        java.util.HashSet<Long> links = new java.util.HashSet<>();
        int head = 0;
        int tail = 0;
        int start = (oz - FLOOR_MIN) * plane + (origin.getY() - minY) * w + (origin.getX() - minX);
        seen[start] = true;
        queue[tail++] = start;
        while (head < tail) {
            int node = queue[head++];
            int cz = FLOOR_MIN + node / plane;
            int rem = node % plane;
            int cx = minX + rem % w;
            int cy = minY + rem / w;
            IsoGridSquare cur = cell.getGridSquare(cx, cy, cz);
            if (cur == null) {
                continue;
            }
            int d = dist[node];
            if (cz != oz) {
                RoomDef rd = cur.getRoomDef();
                if (rd != null) {
                    int[] a = agg.get(rd.getID());
                    if (a == null) {
                        a = new int[] {0, Integer.MAX_VALUE, 0, cz};
                        agg.put(rd.getID(), a);
                        defs.put(rd.getID(), rd);
                    }
                    a[0]++;
                    a[1] = Math.min(a[1], d);
                }
            }
            for (int k = 0; k < 4; k++) {
                int nx = cx + Stairs.DX[k];
                int ny = cy + Stairs.DY[k];
                if (nx >= minX && ny >= minY && nx < minX + w && ny < minY + h) {
                    IsoGridSquare nb = cell.getGridSquare(nx, ny, cz);
                    int nnode = (cz - FLOOR_MIN) * plane + (ny - minY) * w + (nx - minX);
                    if (nb != null && !seen[nnode] && sameComplex(nb, building, homeBelow) && Edges.standable(nb)
                            && Edges.isPassableKind(Edges.classifyEdge(cur, nb, player))) {
                        seen[nnode] = true;
                        dist[nnode] = (short) (d + 1);
                        queue[tail++] = nnode;
                    }
                }
                IsoGridSquare first = Stairs.step(cell, cur, k);
                if (first == null || Stairs.part(first) == Stairs.NONE) {
                    continue;
                }
                IsoGridSquare exit = Stairs.exitOf(cell, first);
                if (exit == null || !sameComplex(exit, building, homeBelow) || exit.getZ() < FLOOR_MIN || exit.getZ() >= FLOOR_MIN + FLOOR_LEVELS
                        || exit.getX() < minX || exit.getY() < minY || exit.getX() >= minX + w || exit.getY() >= minY + h) {
                    continue;
                }
                boolean up = exit.getZ() > cz;
                IsoGridSquare foot = up ? cur : exit;
                IsoGridSquare landing = up ? exit : cur;
                if (links.add(((long) foot.getX() << 24) ^ ((long) foot.getY() << 4) ^ (foot.getZ() - FLOOR_MIN))) {
                    stairsOut.add(stairLink(foot, landing, Stairs.north(Stairs.part(first))));
                }
                int nnode = (exit.getZ() - FLOOR_MIN) * plane + (exit.getY() - minY) * w + (exit.getX() - minX);
                if (!seen[nnode]) {
                    seen[nnode] = true;
                    dist[nnode] = (short) (d + 4);
                    queue[tail++] = nnode;
                }
            }
        }
        if (agg.isEmpty()) {
            return;
        }
        ArrayList<IsoZombie> zlist = cell.getZombieList();
        for (int i = 0; i < zlist.size(); i++) {
            IsoZombie zed = zlist.get(i);
            if (zed == null || zed.isDead()) {
                continue;
            }
            IsoGridSquare zs = zed.getCurrentSquare();
            int[] a = zs == null ? null : agg.get(zs.getRoomID());
            if (a != null && Math.abs(zed.getZ() - a[3]) <= 0.9f) {
                a[2]++;
            }
        }
        List<Map.Entry<Long, int[]>> ordered = new ArrayList<>(agg.entrySet());
        ordered.sort(Comparator.<Map.Entry<Long, int[]>>comparingInt(e -> e.getValue()[1]).thenComparingLong(Map.Entry::getKey));
        for (Map.Entry<Long, int[]> e : ordered) {
            RoomDef room = defs.get(e.getKey());
            int[] a = e.getValue();
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("roomDefId", Long.toString(room.getID()));
            r.put("name", room.getName());
            // a basement is a BuildingDef of its own under the house: it is reported as part of the house (own id on the side)
            r.put("buildingDefId", Long.toString(building.getID()));
            if (room.getBuilding() != null && room.getBuilding() != building) {
                r.put("ownBuildingDefId", Long.toString(room.getBuilding().getID()));
            }
            r.put("floor", a[3]);
            r.put("z", a[3]);
            r.put("viaStairs", true);
            r.put("areaSquares", a[0]);
            r.put("dist", a[1]);
            r.put("zombies", a[2]);
            rooms.add(r);
        }
    }

    private static List<String> flagNames(IsoGridSquare s) {
        List<String> out = new ArrayList<>();
        if (s == null) {
            out.add("null");
            return out;
        }
        if (s.has(IsoFlagType.collideN)) {
            out.add("collideN");
        }
        if (s.has(IsoFlagType.collideW)) {
            out.add("collideW");
        }
        if (s.has(IsoFlagType.WallN)) {
            out.add("WallN");
        }
        if (s.has(IsoFlagType.WallW)) {
            out.add("WallW");
        }
        if (s.has(IsoFlagType.solid)) {
            out.add("solid");
        }
        if (s.has(IsoFlagType.solidtrans)) {
            out.add("solidtrans");
        }
        if (s.TreatAsSolidFloor()) {
            out.add("floor");
        }
        if (s.isFree(false)) {
            out.add("free");
        }
        return out;
    }

    private static Map<String, Object> squareDump(IsoCell cell, int x, int y, int z) {
        IsoGridSquare s = cell.getGridSquare(x, y, z);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("x", x);
        out.put("y", y);
        out.put("z", z);
        int p = Stairs.part(s);
        out.put("stairs", p == Stairs.NONE ? null : Stairs.partName(p));
        out.put("room", s == null || s.getRoomDef() == null ? null : s.getRoomDef().getName());
        out.put("standable", Edges.standable(s));
        out.put("flags", flagNames(s));
        return out;
    }

    /**
     * GET /debug/edges?radius=10 (dev, 0.7.2): every orthogonal step between two standable squares of the character's floor within the
     * radius, the planner's reading against the engine's own collision verdict ({@link Edges#engineBlocks}). {@code flagMiss} = the edge
     * carries none of the flags {@link Edges#edgeFlagged} tests, yet the engine blocks it (what a flag-only planner would have called open,
     * with the objects of both squares); {@code plannerOpenEngineBlocked} = the planner's final kind is passable on foot and the engine
     * blocks (a closed door that can be pushed open is expected there, anything else is a bug); {@code plannerBlockedEngineOpen} = the
     * planner refuses what the engine would let through (a wall kind, not a door / window / low fence).
     */
    static Map<String, Object> edges(IsoPlayer player, int radius) {
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare origin = player.getCurrentSquare();
        if (origin == null) {
            throw new ApiException(409, "player_unloaded", "the player's square is not loaded");
        }
        int z = origin.getZ();
        int pairs = 0;
        int flagMissCount = 0;
        int openBlockedCount = 0;
        int blockedOpenCount = 0;
        int staleMatrixCount = 0;
        List<Object> flagMiss = new ArrayList<>();
        List<Object> openBlocked = new ArrayList<>();
        List<Object> blockedOpen = new ArrayList<>();
        Map<String, Object> kinds = new LinkedHashMap<>();
        int[] dxs = {1, -1, 0, 0};
        int[] dys = {0, 0, 1, -1};
        for (int x = origin.getX() - radius; x <= origin.getX() + radius; x++) {
            for (int y = origin.getY() - radius; y <= origin.getY() + radius; y++) {
                IsoGridSquare a = cell.getGridSquare(x, y, z);
                if (!Edges.standable(a)) {
                    continue;
                }
                for (int d = 0; d < 4; d++) {
                    IsoGridSquare b = cell.getGridSquare(x + dxs[d], y + dys[d], z);
                    if (!Edges.standable(b)) {
                        continue;
                    }
                    pairs++;
                    int kind = Edges.classify(a, b, player);
                    boolean planner = Edges.isPassableKind(kind);
                    boolean engine = Edges.engineBlocks(a, b);
                    boolean matrix = a.getCollideMatrix(dxs[d], dys[d], 0);
                    String name = Edges.name(kind) + (engine ? "/engine_blocked" : "/engine_open");
                    kinds.merge(name, 1, (p, q) -> ((Number) p).intValue() + ((Number) q).intValue());
                    if (matrix != a.CalculateCollide(b, false, false, false)) {
                        staleMatrixCount++;
                    }
                    IsoGridSquare owner = dys[d] < 0 || dxs[d] < 0 ? a : b;
                    boolean north = dys[d] != 0;
                    boolean flagged = Edges.edgeFlagged(owner, north);
                    Map<String, Object> row = Json.obj("from", x + "," + y, "to", (x + dxs[d]) + "," + (y + dys[d]), "kind", Edges.name(kind),
                            "engineBlocked", engine, "matrixBit", matrix, "flagged", flagged);
                    if (!flagged && engine) {
                        flagMissCount++;
                        if (flagMiss.size() < 40) {
                            row.put("objectsFrom", objectNames(a));
                            row.put("objectsTo", objectNames(b));
                            flagMiss.add(row);
                        }
                    }
                    if (planner && engine && kind != Edges.DOOR_OPENABLE) {
                        openBlockedCount++;
                        if (openBlocked.size() < 40) {
                            openBlocked.add(row);
                        }
                    }
                    if (!planner && !engine && kind != Edges.DOOR_LOCKED && kind != Edges.DOOR_BLOCKED && kind != Edges.WINDOW_BLOCKED
                            && kind != Edges.WINDOW_CLIMB && kind != Edges.HOP_LOW && kind != Edges.SQUARE_BLOCKED) {
                        blockedOpenCount++;
                        if (blockedOpen.size() < 40) {
                            blockedOpen.add(row);
                        }
                    }
                }
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("origin", Json.obj("x", origin.getX(), "y", origin.getY(), "z", z));
        out.put("radius", radius);
        out.put("pairs", pairs);
        out.put("kinds", kinds);
        out.put("flagMissCount", flagMissCount);
        out.put("plannerOpenEngineBlockedCount", openBlockedCount);
        out.put("plannerBlockedEngineOpenCount", blockedOpenCount);
        out.put("staleMatrixCount", staleMatrixCount);
        out.put("flagMiss", flagMiss);
        out.put("plannerOpenEngineBlocked", openBlocked);
        out.put("plannerBlockedEngineOpen", blockedOpen);
        return out;
    }

    private static List<Object> objectNames(IsoGridSquare s) {
        List<Object> names = new ArrayList<>();
        List<IsoObject> objects = s.getObjects();
        for (int i = 0; i < Math.min(8, objects.size()); i++) {
            IsoObject o = objects.get(i);
            names.add(o.getClass().getSimpleName() + ":" + o.getSpriteName());
        }
        return names;
    }

    /** GET /debug/stairs?radius=12: every flight within the radius (all floors -2..7), tile by tile, with what the engine says about each square. */
    static Map<String, Object> stairs(IsoPlayer player, int radius) {
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare origin = player.getCurrentSquare();
        if (origin == null) {
            throw new ApiException(409, "player_unloaded", "the player's square is not loaded");
        }
        List<Object> flights = new ArrayList<>();
        for (int z = FLOOR_MIN; z < FLOOR_MIN + FLOOR_LEVELS; z++) {
            for (int x = origin.getX() - radius; x <= origin.getX() + radius; x++) {
                for (int y = origin.getY() - radius; y <= origin.getY() + radius; y++) {
                    IsoGridSquare s = cell.getGridSquare(x, y, z);
                    int p = Stairs.part(s);
                    if (p != Stairs.BN && p != Stairs.BW) {
                        continue;
                    }
                    boolean n = p == Stairs.BN;
                    Map<String, Object> f = new LinkedHashMap<>();
                    f.put("axis", n ? "N" : "W");
                    List<Object> tiles = new ArrayList<>();
                    for (int i = 0; i < 3; i++) {
                        tiles.add(squareDump(cell, n ? x : x - i, n ? y - i : y, z));
                    }
                    f.put("tiles", tiles);
                    f.put("foot", squareDump(cell, n ? x : x + 1, n ? y + 1 : y, z));
                    int lx = n ? x : x - 3;
                    int ly = n ? y - 3 : y;
                    f.put("landing", squareDump(cell, lx, ly, z + 1));
                    List<Object> above = new ArrayList<>();
                    for (int i = 0; i < 3; i++) {
                        above.add(squareDump(cell, n ? x : x - i, n ? y - i : y, z + 1));
                    }
                    f.put("aboveTiles", above);
                    IsoGridSquare exit = Stairs.exitOf(cell, s);
                    f.put("exitUp", exit == null ? null : Json.obj("x", exit.getX(), "y", exit.getY(), "z", exit.getZ()));
                    IsoGridSquare top = cell.getGridSquare(n ? x : x - 2, n ? y - 2 : y, z);
                    IsoGridSquare back = Stairs.exitOf(cell, top);
                    f.put("exitDown", back == null ? null : Json.obj("x", back.getX(), "y", back.getY(), "z", back.getZ()));
                    flights.add(f);
                }
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("origin", Json.obj("x", origin.getX(), "y", origin.getY(), "z", origin.getZ()));
        out.put("playerZ", Math.round(player.getZ() * 1000.0) / 1000.0);
        out.put("flights", flights);
        return out;
    }

    private static boolean sameBuilding(IsoGridSquare sq, BuildingDef building) {
        RoomDef room = sq.getRoomDef();
        return room != null && room.getBuilding() == building;
    }

    /** The building itself, or (see {@code homeBelow}) a basement under it / the house above a basement: B42 makes a basement a BuildingDef of its own. */
    private static boolean sameComplex(IsoGridSquare sq, BuildingDef building, boolean homeBelow) {
        RoomDef room = sq.getRoomDef();
        if (room == null || room.getBuilding() == null) {
            return false;
        }
        BuildingDef other = room.getBuilding();
        // from the house its basements, from a basement the floors of the house above it
        return other == building || (homeBelow ? room.getZ() >= 0 : room.getZ() < 0) && Navigator.footprintsOverlap(other, building);
    }

    private static Map<String, Object> stairLink(IsoGridSquare foot, IsoGridSquare landing, boolean north) {
        Map<String, Object> out = new LinkedHashMap<>();
        // foot = the square behind the bottom tile on the lower floor, landing = the square beyond the top tile on the upper one
        out.put("axis", north ? "N" : "W");
        out.put("foot", Json.obj("x", foot.getX(), "y", foot.getY(), "z", foot.getZ()));
        out.put("landing", Json.obj("x", landing.getX(), "y", landing.getY(), "z", landing.getZ()));
        int tx = north ? foot.getX() : foot.getX() - 1;
        int ty = north ? foot.getY() - 1 : foot.getY();
        out.put("bottomTile", Json.obj("x", tx, "y", ty, "z", foot.getZ()));
        RoomDef lower = foot.getRoomDef();
        RoomDef upper = landing.getRoomDef();
        out.put("lowerRoom", lower == null ? null : lower.getName());
        out.put("upperRoom", upper == null ? null : upper.getName());
        return out;
    }

    private static long edgeKey(IsoGridSquare a, IsoGridSquare b) {
        int minX = Math.min(a.getX(), b.getX());
        int minY = Math.min(a.getY(), b.getY());
        boolean horizontalMove = a.getY() == b.getY();
        return ((long) minX << 33) ^ ((long) minY << 2) ^ (horizontalMove ? 1L : 0L) ^ ((long) a.getZ() << 60);
    }

    private static Map<String, Object> opening(IsoGridSquare from, IsoGridSquare to, int kind, IsoObject obj, Boolean reachable) {
        // the edge belongs to the square whose N / W side it is
        IsoGridSquare owner;
        String side;
        if (from.getX() == to.getX()) {
            owner = from.getY() > to.getY() ? from : to;
            side = "N";
        } else {
            owner = from.getX() > to.getX() ? from : to;
            side = "W";
        }
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("kind", typeOf(kind, obj));
        o.put("x", owner.getX());
        o.put("y", owner.getY());
        o.put("side", side);
        o.put("from", sq(from));
        o.put("to", sq(to));
        o.put("state", state(obj, kind));
        o.put("passableNow", Edges.isPassableKind(kind));
        o.put("reachable", reachable);
        return o;
    }

    private static List<Object> nearbyBuildings(IsoPlayer player, IsoGridSquare origin, int radius, int ox, int oy, int side,
                                                int bfsRadius) {
        IsoCell cell = IsoWorld.instance.currentCell;
        int z = origin.getZ();
        int px = origin.getX();
        int py = origin.getY();
        List<Object> out = new ArrayList<>();
        List<BuildingDef> picked = new ArrayList<>();
        for (BuildingDef def : IsoWorld.instance.getMetaGrid().getBuildings()) {
            int dx = Math.max(Math.max(def.getX() - px, 0), px - def.getX2());
            int dy = Math.max(Math.max(def.getY() - py, 0), py - def.getY2());
            if (Math.max(dx, dy) <= radius && def.getMinLevel() <= z && def.getMaxLevel() >= z) {
                picked.add(def);
            }
        }
        picked.sort(Comparator.comparingDouble(def -> Math.hypot(def.getX() + def.getW() * 0.5 - px, def.getY() + def.getH() * 0.5 - py)));
        for (BuildingDef def : picked) {
            if (out.size() >= 16) {
                break;
            }
            List<Object> entrances = new ArrayList<>();
            int usable = 0;
            int unverified = 0;
            int locked = 0;
            int windows = 0;
            int openWalls = 0;
            // every square of the footprint grown by one: an outside square whose neighbour is interior is an entrance candidate
            for (int x = def.getX() - 1; x <= def.getX2() + 1; x++) {
                for (int y = def.getY() - 1; y <= def.getY2() + 1; y++) {
                    IsoGridSquare outer = cell.getGridSquare(x, y, z);
                    if (outer == null || outer.getRoomID() != -1L) {
                        continue;
                    }
                    for (int k = 0; k < 4; k++) {
                        IsoGridSquare inner = cell.getGridSquare(x + DX4[k], y + DY4[k], z);
                        if (inner == null || inner.getRoomID() == -1L || !insideOf(inner, def)) {
                            continue;
                        }
                        int kind = Edges.classify(outer, inner, player);
                        IsoObject obj = Edges.object;
                        if (kind == Edges.WALL || kind == Edges.SQUARE_BLOCKED || kind == Edges.NO_SQUARE) {
                            continue;
                        }
                        int lx = x - ox;
                        int ly = y - oy;
                        boolean inBox = lx >= 0 && ly >= 0 && lx < side && ly < side;
                        Boolean reachable = !inBox ? null : visitStamp[ly * side + lx] == stamp;
                        Map<String, Object> e = opening(outer, inner, kind, obj, reachable);
                        e.put("bearing", compass(x - px, y - py));
                        e.put("distance", Math.round(Math.hypot(x - px, y - py) * 10.0) / 10.0);
                        entrances.add(e);
                        if (kind == Edges.DOOR_LOCKED || kind == Edges.DOOR_BLOCKED) {
                            locked++;
                        }
                        if (kind == Edges.WINDOW_CLIMB) {
                            windows++;
                        }
                        if (kind == Edges.OPEN) {
                            openWalls++;
                        }
                        if (kind == Edges.DOOR_OPEN || kind == Edges.DOOR_OPENABLE || kind == Edges.OPEN) {
                            if (reachable == null) {
                                unverified++;
                            } else if (reachable) {
                                usable++;
                            }
                        }
                    }
                }
            }
            Map<String, Object> b = new LinkedHashMap<>();
            b.put("buildingDefId", Long.toString(def.getID()));
            b.put("x", def.getX());
            b.put("y", def.getY());
            b.put("w", def.getW());
            b.put("h", def.getH());
            b.put("bearing", compass(def.getX() + def.getW() * 0.5 - px, def.getY() + def.getH() * 0.5 - py));
            b.put("distance", Math.round(Math.hypot(def.getX() + def.getW() * 0.5 - px, def.getY() + def.getH() * 0.5 - py) * 10.0) / 10.0);
            b.put("usableEntrances", usable);
            b.put("usableEntrancesBeyondScan", unverified);
            b.put("lockedOrBlockedDoors", locked);
            b.put("climbableWindows", windows);
            b.put("openWalls", openWalls);
            b.put("residential", def.isResidential());
            b.put("entrances", entrances);
            out.add(b);
        }
        return out;
    }

    private static boolean insideOf(IsoGridSquare s, BuildingDef def) {
        RoomDef room = s.getRoomDef();
        return room != null && room.getBuilding() == def && !s.isOutside();
    }
    // ------------------------------------------------------------------------------------------------------
    // /sectors
    // ------------------------------------------------------------------------------------------------------

    static Map<String, Object> sectors(IsoPlayer player, int range) {
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare origin = player.getCurrentSquare();
        if (origin == null) {
            throw new ApiException(409, "player_unloaded", "the player's square is not loaded");
        }
        int z = origin.getZ();
        float px = player.getX();
        float py = player.getY();
        int[] zombieCount = new int[8];
        double[] nearest = new double[8];
        java.util.Arrays.fill(nearest, Double.NaN);
        ArrayList<IsoZombie> list = cell.getZombieList();
        for (int i = 0; i < list.size(); i++) {
            IsoZombie zed = list.get(i);
            if (zed == null || zed.isDead() || Math.abs(zed.getZ() - z) > 0.9f) {
                continue;
            }
            double dx = zed.getX() - px;
            double dy = zed.getY() - py;
            double dist = Math.hypot(dx, dy);
            if (dist > range) {
                continue;
            }
            // sector 0 = N (centred on -y), clockwise
            double deg = Math.toDegrees(Math.atan2(dx, -dy));
            if (deg < 0) {
                deg += 360;
            }
            int bucket = (int) Math.round(deg / 45.0) % 8;
            zombieCount[bucket]++;
            if (Double.isNaN(nearest[bucket]) || dist < nearest[bucket]) {
                nearest[bucket] = dist;
            }
        }
        List<Object> out = new ArrayList<>();
        for (int s = 0; s < 8; s++) {
            int dx = SECTOR_DX[s];
            int dy = SECTOR_DY[s];
            IsoGridSquare cur = origin;
            int clear = 0;
            String blockedBy = "none";
            int lowFence = -1;
            int doorDist = -1;
            String doorState = null;
            int windowDist = -1;
            int toggleDist = -1;
            for (int k = 1; k <= range; k++) {
                IsoGridSquare next = cell.getGridSquare(cur.getX() + dx, cur.getY() + dy, z);
                if (next == null) {
                    blockedBy = "unloaded";
                    break;
                }
                int kind = dx == 0 || dy == 0 ? Edges.classify(cur, next, player) : diagonalKind(cell, cur, next, dx, dy, player);
                if (kind == Edges.OPEN || kind == Edges.DOOR_OPEN || kind == Edges.DOOR_OPENABLE) {
                    if (kind != Edges.OPEN && doorDist < 0) {
                        doorDist = k;
                        doorState = Edges.name(kind);
                    }
                    if (toggleDist < 0 && (cur.getRoomDef() == null) != (next.getRoomDef() == null)) {
                        toggleDist = k;
                    }
                    clear = k;
                    cur = next;
                    continue;
                }
                switch (kind) {
                    case Edges.DOOR_LOCKED, Edges.DOOR_BLOCKED -> {
                        blockedBy = "door_" + (kind == Edges.DOOR_LOCKED ? "locked" : "blocked");
                        if (doorDist < 0) {
                            doorDist = k;
                            doorState = Edges.name(kind);
                        }
                    }
                    case Edges.WINDOW_CLIMB, Edges.WINDOW_BLOCKED -> {
                        blockedBy = "window";
                        windowDist = k;
                    }
                    case Edges.HOP_LOW -> {
                        blockedBy = "low_fence";
                        lowFence = k;
                    }
                    case Edges.WALL -> blockedBy = "wall";
                    default -> blockedBy = "solid";
                }
                break;
            }
            if (blockedBy.equals("none")) {
                blockedBy = clear >= range ? "none" : "range";
            }
            Map<String, Object> e = new LinkedHashMap<>();
            e.put("dir", SECTOR_NAMES[s]);
            e.put("clearDist", clear);
            e.put("blockedBy", blockedBy);
            e.put("firstWallDist", blockedBy.equals("wall") || blockedBy.equals("solid") || blockedBy.startsWith("door_") ? clear + 1 : null);
            e.put("lowFenceDist", lowFence < 0 ? null : (Object) lowFence);
            e.put("doorDist", doorDist < 0 ? null : (Object) doorDist);
            e.put("doorState", doorState);
            e.put("windowDist", windowDist < 0 ? null : (Object) windowDist);
            e.put("indoorOutdoorToggleDist", toggleDist < 0 ? null : (Object) toggleDist);
            e.put("zombies", zombieCount[s]);
            e.put("nearestZombie", Double.isNaN(nearest[s]) ? null : (Object) (Math.round(nearest[s] * 100.0) / 100.0));
            out.add(e);
        }
        return Json.obj("origin", Json.obj("x", origin.getX(), "y", origin.getY(), "z", z), "range", range, "sectors", out);
    }

    private static int diagonalKind(IsoCell cell, IsoGridSquare a, IsoGridSquare b, int dx, int dy, IsoPlayer p) {
        IsoGridSquare s1 = cell.getGridSquare(a.getX() + dx, a.getY(), a.getZ());
        IsoGridSquare s2 = cell.getGridSquare(a.getX(), a.getY() + dy, a.getZ());
        if (s1 == null || s2 == null || !Edges.standable(b)) {
            return Edges.SQUARE_BLOCKED;
        }
        int[] kinds = {Edges.classify(a, s1, p), Edges.classify(s1, b, p), Edges.classify(a, s2, p), Edges.classify(s2, b, p)};
        for (int kind : kinds) {
            if (kind != Edges.OPEN) {
                return kind == Edges.DOOR_OPEN || kind == Edges.DOOR_OPENABLE ? Edges.WALL : kind;
            }
        }
        return Edges.OPEN;
    }

    // ------------------------------------------------------------------------------------------------------
    // /fences
    // ------------------------------------------------------------------------------------------------------

    private record FenceHit(int x, int y, boolean north, int kind, IsoObject obj, double dist) { }

    static Map<String, Object> fences(IsoPlayer player, int radius) {
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare origin = player.getCurrentSquare();
        if (origin == null) {
            throw new ApiException(409, "player_unloaded", "the player's square is not loaded");
        }
        int z = origin.getZ();
        int px = origin.getX();
        int py = origin.getY();
        List<FenceHit> hits = new ArrayList<>();
        for (int x = px - radius; x <= px + radius; x++) {
            for (int y = py - radius; y <= py + radius; y++) {
                IsoGridSquare owner = cell.getGridSquare(x, y, z);
                if (owner == null) {
                    continue;
                }
                for (int orientation = 0; orientation < 2; orientation++) {
                    boolean north = orientation == 0;
                    boolean flagged = north
                            ? owner.has(IsoFlagType.HoppableN) || owner.has(IsoFlagType.windowN) || owner.has(IsoFlagType.WindowN)
                            : owner.has(IsoFlagType.HoppableW) || owner.has(IsoFlagType.windowW) || owner.has(IsoFlagType.WindowW);
                    if (!flagged) {
                        continue;
                    }
                    IsoGridSquare other = north ? cell.getGridSquare(x, y - 1, z) : cell.getGridSquare(x - 1, y, z);
                    if (other == null) {
                        continue;
                    }
                    int kind = Edges.classify(owner, other, player);
                    IsoObject obj = Edges.object;
                    if (kind != Edges.HOP_LOW && kind != Edges.WINDOW_CLIMB) {
                        int kind2 = Edges.classify(other, owner, player);
                        if (kind2 == Edges.HOP_LOW || kind2 == Edges.WINDOW_CLIMB) {
                            kind = kind2;
                            obj = Edges.object;
                        } else {
                            continue;
                        }
                    }
                    double cx = north ? x + 0.5 : x;
                    double cy = north ? y : y + 0.5;
                    hits.add(new FenceHit(x, y, north, kind, obj, Math.hypot(cx - player.getX(), cy - player.getY())));
                }
            }
        }
        hits.sort(Comparator.comparingDouble(FenceHit::dist));
        int total = hits.size();
        // zombie positions once, not once per fence
        ArrayList<IsoZombie> zombies = cell.getZombieList();
        double[] zx = new double[zombies.size()];
        double[] zy = new double[zombies.size()];
        int zn = 0;
        for (int i = 0; i < zombies.size(); i++) {
            IsoZombie zed = zombies.get(i);
            if (zed == null || zed.isDead() || Math.abs(zed.getZ() - z) > 0.9f) {
                continue;
            }
            zx[zn] = zed.getX();
            zy[zn] = zed.getY();
            zn++;
        }
        List<Object> limited = new ArrayList<>();
        for (int n = 0; n < Math.min(total, 40); n++) {
            FenceHit hit = hits.get(n);
            IsoGridSquare owner = cell.getGridSquare(hit.x(), hit.y(), z);
            IsoGridSquare other = hit.north() ? cell.getGridSquare(hit.x(), hit.y() - 1, z) : cell.getGridSquare(hit.x() - 1, hit.y(), z);
            double cx = hit.north() ? hit.x() + 0.5 : hit.x();
            double cy = hit.north() ? hit.y() : hit.y() + 0.5;
            Map<String, Object> f = new LinkedHashMap<>();
            f.put("kind", hit.kind() == Edges.HOP_LOW ? "fence" : "window");
            f.put("x", hit.x());
            f.put("y", hit.y());
            f.put("side", hit.north() ? "N" : "W");
            f.put("orientation", hit.north() ? "east-west line (crossed north-south)" : "north-south line (crossed east-west)");
            f.put("distance", Math.round(hit.dist() * 10.0) / 10.0);
            f.put("bearing", compass(cx - player.getX(), cy - player.getY()));
            f.put("S1", sideInfo(cell, owner, hit.north(), 1, player));
            f.put("S2", sideInfo(cell, other, hit.north(), -1, player));
            f.put("sideNames", hit.north() ? Json.obj("S1", "south", "S2", "north") : Json.obj("S1", "east", "S2", "west"));
            int s1 = 0;
            int s2 = 0;
            for (int i = 0; i < zn; i++) {
                double zdx = zx[i] - cx;
                double zdy = zy[i] - cy;
                if (zdx * zdx + zdy * zdy > 144) {
                    continue;
                }
                if ((hit.north() ? zdy : zdx) > 0) {
                    s1++;
                } else {
                    s2++;
                }
            }
            f.put("zombiesS1", s1);
            f.put("zombiesS2", s2);
            f.put("suggestedStand", s1 > s2 ? "S2" : s2 > s1 ? "S1" : "auto");
            f.put("state", state(hit.obj(), hit.kind()));
            limited.add(f);
        }
        return Json.obj("origin", Json.obj("x", px, "y", py, "z", z), "radius", radius, "count", total, "fences", limited);
    }
    /** Standable squares one and two tiles from the fence line on one side, three abreast (centre, left, right). */
    private static Map<String, Object> sideInfo(IsoCell cell, IsoGridSquare nearSquare, boolean north, int sign, IsoPlayer player) {
        List<Object> stand = new ArrayList<>();
        int baseX = nearSquare.getX();
        int baseY = nearSquare.getY();
        int z = nearSquare.getZ();
        for (int depth = 0; depth < 2; depth++) {
            for (int lateral = -1; lateral <= 1; lateral++) {
                int x = north ? baseX + lateral : baseX + sign * depth;
                int y = north ? baseY + sign * depth : baseY + lateral;
                IsoGridSquare s = cell.getGridSquare(x, y, z);
                if (Edges.standable(s)) {
                    stand.add(Json.obj("x", x, "y", y, "depth", depth + 1, "lateral", lateral));
                }
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("x", baseX);
        out.put("y", baseY);
        out.put("standable", Edges.standable(nearSquare));
        out.put("room", nearSquare.getRoomDef() == null ? null : nearSquare.getRoomDef().getName());
        out.put("safeStand", stand);
        return out;
    }
}
