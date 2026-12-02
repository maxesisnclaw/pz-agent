package pzagent.world;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.iso.BuildingDef;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.areas.IsoBuilding;
import zombie.iso.objects.IsoCurtain;
import zombie.iso.objects.IsoDoor;
import zombie.iso.objects.IsoThumpable;
import zombie.iso.objects.IsoWindow;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Doors and windows, addressed by "door:x,y,z:index" / "window:x,y,z:index" keys, plus the two tiles on either side of the
 * wall an opening sits in.
 *
 * Every wall in the map is drawn on the north or the west edge of the square that carries it (the only two wall flags the
 * game has, {@code collideN}/{@code collideW}), so the two tiles of one opening are always the carrying square and the
 * square one step north (north flag) or west (west flag) of it — in that order for a north or west wall, the other way
 * round for a south or east wall, which B42 stores on the square just outside the footprint.
 */
public final class WorldDoors {
    public static final String DOOR = "door";
    public static final String WINDOW = "window";
    /** Tiles searched around the player when the cell's building list does not know a building id (see resolveBuilding). */
    private static final int BUILDING_SCAN_RADIUS = 40;

    public record Found(String key, String type, IsoObject object, IsoGridSquare square) { }

    /** The two tiles around the wall an opening sits in; `inside` is the one with a room/building behind it. */
    public record Sides(IsoGridSquare inside, IsoGridSquare outside, boolean bothInterior) { }

    /**
     * A building asked for by id: the IsoBuilding id from /state when it is loaded, the BuildingDef id otherwise.
     * `via` names the lookup that answered ("cellBuildingList", "buildingDef", "loadedSquare"), which is the only way to
     * tell a stale building list from an id that never belonged to a building. `buildingId` is null when only the
     * definition is known (a building looked up by `buildingDefId` that has no loaded IsoBuilding).
     */
    public record Building(BuildingDef def, Integer buildingId, String via) { }

    private WorldDoors() { }

    public static List<Found> near(IsoPlayer player, int radius) {
        List<Found> found = new ArrayList<>();
        for (IsoGridSquare square : Squares.around(player, radius)) {
            collect(square, found);
        }
        return found;
    }

    /**
     * Every door and window that belongs to one building on the player's floor: the footprint, one tile around it, and
     * the openings stored on the outer square (a south or east wall opening lives outside the footprint and is matched
     * through the interior tile behind it, which carries the BuildingDef).
     */
    public static List<Found> inBuilding(IsoPlayer player, BuildingDef def) {
        IsoCell cell = IsoWorld.instance.currentCell;
        int z = (int) Math.floor(player.getZ());
        List<Found> found = new ArrayList<>();
        for (int x = def.getX() - 1; x <= def.getX2() + 1; x++) {
            for (int y = def.getY() - 1; y <= def.getY2() + 1; y++) {
                IsoGridSquare square = cell.getGridSquare(x, y, z);
                if (square == null) {
                    continue;
                }
                for (int index = 0; index < square.getObjects().size(); index++) {
                    IsoObject object = square.getObjects().get(index);
                    String type = typeOf(object);
                    if (type != null && belongsTo(object, square, def)) {
                        found.add(new Found(key(type, square, index), type, object, square));
                    }
                }
            }
        }
        return found;
    }

    /**
     * Resolves the id a caller passes to /nearby/doors: a loaded IsoBuilding first (that is what /state reports), then a
     * BuildingDef id, and finally — because the cell's building list does not hold every building whose squares are
     * loaded (live B42.22.2: it answered `building_not_found` for every building /nearby/buildings had just reported,
     * including the safehouse) — the IsoBuilding behind the loaded squares around the player.
     */
    public static Building resolveBuilding(int id, IsoPlayer player) {
        IsoCell cell = IsoWorld.instance.currentCell;
        if (cell == null) {
            return null;
        }
        if (cell.getBuildingList() != null) {
            for (IsoBuilding building : cell.getBuildingList()) {
                if (building != null && building.getID() == id) {
                    BuildingDef def = building.getDef();
                    if (def != null) {
                        return new Building(def, building.getID(), "cellBuildingList");
                    }
                }
            }
        }
        for (BuildingDef def : IsoWorld.instance.getMetaGrid().getBuildings()) {
            if (def.getID() == id) {
                return new Building(def, id, "buildingDef");
            }
        }
        BuildingDef loaded = defFromLoadedSquares(cell, id, player);
        return loaded == null ? null : new Building(loaded, id, "loadedSquare");
    }

    /** The BuildingDef of the building with this IsoBuilding id, read off the loaded squares around the player. */
    private static BuildingDef defFromLoadedSquares(IsoCell cell, int id, IsoPlayer player) {
        int z = (int) Math.floor(player.getZ());
        int px = (int) Math.floor(player.getX());
        int py = (int) Math.floor(player.getY());
        for (int x = px - BUILDING_SCAN_RADIUS; x <= px + BUILDING_SCAN_RADIUS; x++) {
            for (int y = py - BUILDING_SCAN_RADIUS; y <= py + BUILDING_SCAN_RADIUS; y++) {
                IsoGridSquare square = cell.getGridSquare(x, y, z);
                if (square == null || square.getBuilding() == null || square.getBuilding().getID() != id) {
                    continue;
                }
                BuildingDef def = defOf(square);
                if (def != null) {
                    return def;
                }
            }
        }
        return null;
    }

    /**
     * Resolves a building by its map-stable definition id (`BuildingDef.getID()`, the id `/state.buildingDefId` and
     * `/nearby/buildings.buildingDefId` report). The IsoBuilding id that comes with it is only known while the building
     * is loaded, so `buildingId` may be null; that is the whole point of this lookup — the definition id survives a
     * client restart, the IsoBuilding id does not.
     */
    public static Building resolveDef(long defId, IsoPlayer player) {
        IsoCell cell = IsoWorld.instance.currentCell;
        if (cell == null) {
            return null;
        }
        if (cell.getBuildingList() != null) {
            for (IsoBuilding building : cell.getBuildingList()) {
                if (building != null && building.getDef() != null && building.getDef().getID() == defId) {
                    return new Building(building.getDef(), building.getID(), "cellBuildingList");
                }
            }
        }
        IsoBuilding loaded = buildingFromLoadedSquares(cell, defId, player);
        if (loaded != null) {
            return new Building(loaded.getDef(), loaded.getID(), "loadedSquare");
        }
        for (BuildingDef def : IsoWorld.instance.getMetaGrid().getBuildings()) {
            if (def.getID() == defId) {
                return new Building(def, null, "buildingDef");
            }
        }
        return null;
    }

    /** The loaded IsoBuilding with this definition id, read off the squares around the player. */
    private static IsoBuilding buildingFromLoadedSquares(IsoCell cell, long defId, IsoPlayer player) {
        int z = (int) Math.floor(player.getZ());
        int px = (int) Math.floor(player.getX());
        int py = (int) Math.floor(player.getY());
        for (int x = px - BUILDING_SCAN_RADIUS; x <= px + BUILDING_SCAN_RADIUS; x++) {
            for (int y = py - BUILDING_SCAN_RADIUS; y <= py + BUILDING_SCAN_RADIUS; y++) {
                IsoGridSquare square = cell.getGridSquare(x, y, z);
                if (square == null || square.getBuilding() == null) {
                    continue;
                }
                IsoBuilding building = square.getBuilding();
                if (building.getDef() != null && building.getDef().getID() == defId) {
                    return building;
                }
            }
        }
        return null;
    }

    /** The definition id of the building an opening belongs to, or null when it belongs to none. */
    public static Long defIdOf(IsoObject object, IsoGridSquare square) {
        BuildingDef def = defOf(square);
        if (def == null) {
            def = defOf(sides(object, square).inside());
        }
        return def == null ? null : def.getID();
    }

    /**
     * The two tiles on either side of the wall opening: the object's own square and the square north/west of it. Which of
     * them is inside comes from the game's own room/building data, so a front door is recognised whichever side of the
     * footprint its square is stored on.
     */
    public static Sides sides(IsoObject object, IsoGridSquare square) {
        if (square == null) {
            return new Sides(null, null, false);
        }
        boolean north = isNorth(object);
        IsoGridSquare neighbour = IsoWorld.instance.currentCell.getGridSquare(
                square.getX() - (north ? 0 : 1), square.getY() - (north ? 1 : 0), square.getZ());
        boolean here = isInterior(square);
        boolean there = isInterior(neighbour);
        if (here == there) {
            return new Sides(null, null, here);
        }
        return here ? new Sides(square, neighbour, false) : new Sides(neighbour, square, false);
    }

    /** The interior tile of an opening, or null when both sides are on the same side of a wall (a partition, a garden gate). */
    public static IsoGridSquare insideSquare(IsoObject object, IsoGridSquare square) {
        return sides(object, square).inside();
    }

    public static boolean isInterior(IsoGridSquare square) {
        return square != null && (square.getRoom() != null || square.getBuilding() != null || square.getBuildingDef() != null);
    }

    public static BuildingDef defOf(IsoGridSquare square) {
        if (square == null) {
            return null;
        }
        if (square.getBuildingDef() != null) {
            return square.getBuildingDef();
        }
        return square.getBuilding() == null ? null : square.getBuilding().getDef();
    }

    public static Found resolve(String key) {
        String[] parts = key.split(":");
        if (parts.length != 3 || !(parts[0].equals(DOOR) || parts[0].equals(WINDOW))) {
            throw ApiException.badRequest("malformed objectKey: " + key);
        }
        String[] xyz = parts[1].split(",");
        IsoGridSquare square = IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0]), Integer.parseInt(xyz[1]), Integer.parseInt(xyz[2]));
        int index = Integer.parseInt(parts[2]);
        if (square != null && index < square.getObjects().size()) {
            IsoObject object = square.getObjects().get(index);
            if (parts[0].equals(typeOf(object))) {
                return new Found(key, parts[0], object, square);
            }
        }
        throw ApiException.notFound("object_not_found", "no " + parts[0] + " at " + key + " (changed or not loaded)");
    }

    public static Map<String, Object> describe(IsoPlayer player, Found found, Integer buildingId) {
        return describe(player, found, buildingId, defIdOf(found.object(), found.square()));
    }

    public static Map<String, Object> describe(IsoPlayer player, Found found, Integer buildingId, Long defId) {
        IsoObject object = found.object();
        IsoCurtain curtain = curtainOf(object);
        Sides sides = sides(object, found.square());
        Map<String, Object> json = new LinkedHashMap<>();
        json.put("objectKey", found.key());
        json.put("type", found.type());
        json.put("class", object.getClass().getSimpleName());
        json.put("x", found.square().getX());
        json.put("y", found.square().getY());
        json.put("z", found.square().getZ());
        json.put("buildingId", buildingId);
        json.put("buildingDefId", defId == null ? null : Long.toString(defId));
        json.put("north", isNorth(object));
        json.put("open", isOpen(object));
        json.put("locked", isLocked(object));
        json.put("barricaded", isBarricaded(object));
        json.put("climbable", isClimbable(object));
        // 0.7.4: a smashed window whose glass is still in the frame is no way through (climbing it cuts the body open):
        // the runtime refuses a `climb_window` order on it and asks for the glass to be cleared first.
        if (object instanceof IsoWindow window) {
            json.put("smashed", window.isSmashed());
            json.put("glassRemoved", window.isGlassRemoved());
        }
        json.put("exterior", exteriorOf(object, sides));
        json.put("insideSquare", sides.inside() == null ? null : xyz(sides.inside()));
        json.put("hasCurtain", curtain != null || doorHasCurtain(object));
        json.put("curtainOpen", curtain != null ? curtain.IsOpen() : doorCurtainOpen(object));
        json.put("distance", Round.two(Squares.distanceToSquare(player, found.square())));
        return json;
    }

    /**
     * A wall opening between an interior and an exterior tile. Both tiles inside (a partition door) is not exterior; both
     * outside (a yard gate) cannot be decided from the geometry, so the game's own flag answers.
     */
    private static Boolean exteriorOf(IsoObject object, Sides sides) {
        if (sides.inside() != null) {
            return Boolean.TRUE;
        }
        if (sides.bothInterior()) {
            return Boolean.FALSE;
        }
        if (object instanceof IsoDoor door) {
            return door.isExterior();
        }
        if (object instanceof IsoWindow window) {
            return window.isExterior();
        }
        return object instanceof IsoThumpable;
    }

    private static Map<String, Object> xyz(IsoGridSquare square) {
        return Json.obj("x", square.getX(), "y", square.getY(), "z", square.getZ());
    }

    private static void collect(IsoGridSquare square, List<Found> found) {
        List<IsoObject> objects = square.getObjects();
        for (int index = 0; index < objects.size(); index++) {
            String type = typeOf(objects.get(index));
            if (type != null) {
                found.add(new Found(key(type, square, index), type, objects.get(index), square));
            }
        }
    }

    private static boolean belongsTo(IsoObject object, IsoGridSquare square, BuildingDef def) {
        if (defOf(square) == def) {
            return true;
        }
        Sides sides = sides(object, square);
        return sides.inside() != null && defOf(sides.inside()) == def;
    }

    /** "door", "window" or null when the object is neither. */
    public static String kindOf(IsoObject object) {
        return typeOf(object);
    }

    public static String keyOf(String type, IsoGridSquare square, int index) {
        return key(type, square, index);
    }

    /** Doors and windows that open to the outside; player-built thumpables are always counted. */
    public static boolean isExteriorOpening(IsoObject object) {
        if (object instanceof IsoDoor door) {
            return door.isExterior();
        }
        if (object instanceof IsoWindow window) {
            return window.isExterior();
        }
        return object instanceof IsoThumpable;
    }

    /** A window the bridge may climb through: neither locked nor barricaded nor smashed (never broken into). */
    public static boolean isClimbable(IsoObject object) {
        return object instanceof IsoWindow window && !isLocked(window) && !window.isBarricaded()
                && !window.isSmashed() && !window.isDestroyed();
    }

    /** One-line description of an opening for building summaries. */
    public static Map<String, Object> brief(Found found) {
        IsoObject object = found.object();
        Map<String, Object> json = new LinkedHashMap<>();
        json.put("objectKey", found.key());
        json.put("type", found.type());
        json.put("x", found.square().getX());
        json.put("y", found.square().getY());
        json.put("z", found.square().getZ());
        json.put("open", isOpen(object));
        json.put("locked", isLocked(object));
        json.put("barricaded", isBarricaded(object));
        json.put("climbable", isClimbable(object));
        return json;
    }

    public static boolean hasCurtain(IsoObject object) {
        return curtainOf(object) != null || doorHasCurtain(object);
    }

    public static boolean isOpen(IsoObject object) {
        if (object instanceof IsoDoor door) {
            return door.IsOpen();
        }
        if (object instanceof IsoWindow window) {
            return window.IsOpen();
        }
        return object instanceof IsoThumpable thumpable && thumpable.IsOpen();
    }

    public static boolean isLocked(IsoObject object) {
        if (object instanceof IsoDoor door) {
            return door.isLocked() || door.isLockedByKey();
        }
        if (object instanceof IsoWindow window) {
            return window.isLocked() || window.isPermaLocked();
        }
        return object instanceof IsoThumpable thumpable && (thumpable.isLocked() || thumpable.isLockedByKey());
    }

    private static boolean isBarricaded(IsoObject object) {
        if (object instanceof IsoDoor door) {
            return door.isBarricaded();
        }
        if (object instanceof IsoWindow window) {
            return window.isBarricaded();
        }
        return object instanceof IsoThumpable thumpable && thumpable.isBarricaded();
    }

    private static boolean isNorth(IsoObject object) {
        if (object instanceof IsoDoor door) {
            return door.isNorth();
        }
        if (object instanceof IsoWindow window) {
            return window.isNorth();
        }
        if (object instanceof IsoCurtain curtain) {
            return curtain.isNorth();
        }
        return object instanceof IsoThumpable thumpable && (thumpable.isDoor() ? thumpable.isNorth() : thumpable.isWindowN());
    }

    /**
     * The square on the inner side of a wall opening that is stored on the outer square. A door/window in a south or east
     * wall belongs to the square just outside the footprint (its north/west edge); the interior square is one step back
     * along the wall normal (north: y-1, west: x-1). Kept for the building entrance scan; {@link #sides} answers the same
     * question for both storage conventions.
     */
    public static IsoGridSquare innerNeighbour(IsoObject object, IsoGridSquare square) {
        boolean north = isNorth(object);
        return zombie.iso.IsoWorld.instance.currentCell.getGridSquare(square.getX() - (north ? 0 : 1), square.getY() - (north ? 1 : 0), square.getZ());
    }

    private static IsoCurtain curtainOf(IsoObject object) {
        return object instanceof IsoWindow window ? window.HasCurtains() : null;
    }

    private static boolean doorHasCurtain(IsoObject object) {
        return object instanceof IsoDoor door && door.HasCurtains() != null;
    }

    private static boolean doorCurtainOpen(IsoObject object) {
        return object instanceof IsoDoor door && door.HasCurtains() != null && door.isCurtainOpen();
    }

    private static String typeOf(IsoObject object) {
        if (object instanceof IsoDoor) {
            return DOOR;
        }
        if (object instanceof IsoWindow) {
            return WINDOW;
        }
        if (object instanceof IsoThumpable thumpable) {
            if (thumpable.isDoor()) {
                return DOOR;
            }
            if (thumpable.isWindowN() || thumpable.isWindowW()) {
                return WINDOW;
            }
        }
        return null;
    }

    private static String key(String type, IsoGridSquare square, int index) {
        return type + ":" + square.getX() + "," + square.getY() + "," + square.getZ() + ":" + index;
    }
}
