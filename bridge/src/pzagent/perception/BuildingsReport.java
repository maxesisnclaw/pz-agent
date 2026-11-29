package pzagent.perception;

import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.WorldDoors;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.BuildingDef;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.RoomDef;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Builds the GET /nearby/buildings document (main thread only). */
public final class BuildingsReport {
    /** Zombies outside the walls but this close to the footprint count as "around the building". */
    public static final int PERIMETER = 6;
    private static final int MAX_BUILDINGS = 60;
    private static final int MAX_ENTRANCES = 16;

    private BuildingsReport() { }

    private record Candidate(BuildingDef def, double distance) { }

    public static Map<String, Object> build(IsoPlayer player, int radius, boolean includeUnloaded) {
        IsoCell cell = IsoWorld.instance.currentCell;
        List<Candidate> candidates = new ArrayList<>();
        for (BuildingDef def : IsoWorld.instance.getMetaGrid().getBuildings()) {
            double distance = distanceToFootprint(player, def);
            if (distance <= radius) {
                candidates.add(new Candidate(def, distance));
            }
        }
        candidates.sort(Comparator.comparingDouble(Candidate::distance));
        List<IsoZombie> zombies = livingZombies(cell);
        List<Map<String, Object>> buildings = new ArrayList<>();
        int skippedUnloaded = 0;
        for (Candidate candidate : candidates) {
            if (buildings.size() >= MAX_BUILDINGS) {
                break;
            }
            Map<String, Object> described = describe(player, cell, candidate, zombies);
            if (!includeUnloaded && !Boolean.TRUE.equals(described.get("loaded"))) {
                skippedUnloaded++;
                continue;
            }
            buildings.add(described);
        }
        return Json.obj("radius", radius, "count", buildings.size(), "skippedUnloaded", skippedUnloaded, "buildings", buildings);
    }

    private static List<IsoZombie> livingZombies(IsoCell cell) {
        List<IsoZombie> list = new ArrayList<>();
        for (Object raw : cell.getZombieList().toArray()) {
            IsoZombie zombie = (IsoZombie) raw;
            if (zombie != null && !zombie.isDead()) {
                list.add(zombie);
            }
        }
        return list;
    }

    /** Distance from the player to the nearest edge of the building's bounding box (0 when inside it). */
    static double distanceToFootprint(IsoPlayer player, BuildingDef def) {
        double dx = Math.max(Math.max(def.getX() - player.getX(), 0), player.getX() - (def.getX2() + 1));
        double dy = Math.max(Math.max(def.getY() - player.getY(), 0), player.getY() - (def.getY2() + 1));
        return Math.hypot(dx, dy);
    }

    private static Map<String, Object> describe(IsoPlayer player, IsoCell cell, Candidate candidate, List<IsoZombie> zombies) {
        BuildingDef def = candidate.def();
        int minX = def.getX();
        int maxX = def.getX2();
        int minY = def.getY();
        int maxY = def.getY2();
        double centerX = (minX + maxX + 1) / 2.0;
        double centerY = (minY + maxY + 1) / 2.0;

        Integer buildingId = null;
        int doors = 0;
        int doorsUnlocked = 0;
        int windows = 0;
        int windowsClimbable = 0;
        List<Map<String, Object>> entrances = new ArrayList<>();
        // ground floor, one tile beyond the footprint: doors and windows sit on the building's edge squares (or just outside it)
        for (int x = minX - 1; x <= maxX + 1; x++) {
            for (int y = minY - 1; y <= maxY + 1; y++) {
                IsoGridSquare square = cell.getGridSquare(x, y, 0);
                if (square == null) {
                    continue;
                }
                // south/east wall openings live on the square just outside the footprint (no BuildingDef): accepted when
                // the interior square behind them belongs to this building
                boolean outerSquare = square.getBuildingDef() == null;
                if (!outerSquare && square.getBuildingDef() != def) {
                    continue;
                }
                if (buildingId == null && !outerSquare && square.getBuilding() != null) {
                    buildingId = square.getBuilding().getID();
                }
                List<IsoObject> objects = square.getObjects();
                for (int index = 0; index < objects.size(); index++) {
                    IsoObject object = objects.get(index);
                    String kind = WorldDoors.kindOf(object);
                    if (kind == null || !WorldDoors.isExteriorOpening(object)) {
                        continue;
                    }
                    if (outerSquare) {
                        IsoGridSquare inner = WorldDoors.innerNeighbour(object, square);
                        if (inner == null || inner.getBuildingDef() != def) {
                            continue;
                        }
                    }
                    WorldDoors.Found found = new WorldDoors.Found(WorldDoors.keyOf(kind, square, index), kind, object, square);
                    if (kind.equals(WorldDoors.DOOR)) {
                        doors++;
                        if (!WorldDoors.isLocked(object)) {
                            doorsUnlocked++;
                        }
                    } else {
                        windows++;
                        if (WorldDoors.isClimbable(object)) {
                            windowsClimbable++;
                        }
                    }
                    if (entrances.size() < MAX_ENTRANCES) {
                        entrances.add(WorldDoors.brief(found));
                    }
                }
            }
        }
        boolean loaded = buildingId != null || cell.getGridSquare((int) centerX, (int) centerY, 0) != null;

        int inside = 0;
        int around = 0;
        for (IsoZombie zombie : zombies) {
            IsoGridSquare square = zombie.getCurrentSquare();
            if (square != null && square.getBuildingDef() == def) {
                inside++;
            } else if (zombie.getX() >= minX - PERIMETER && zombie.getX() <= maxX + 1 + PERIMETER
                    && zombie.getY() >= minY - PERIMETER && zombie.getY() <= maxY + 1 + PERIMETER
                    && (square == null || square.getBuildingDef() == null)) {
                around++;
            }
        }

        Map<String, Object> entrancesJson = Json.obj("doors", doors, "doorsUnlocked", doorsUnlocked,
                "windows", windows, "windowsClimbable", windowsClimbable, "list", entrances);
        IsoGridSquare own = player.getCurrentSquare();
        // `id` and `buildingDefId` are the same map-stable value /state.buildingDefId reports (a decimal string: a
        // BuildingDef id is a long, and a JSON number read back as a double would lose its low digits past 2^53)
        String defIdText = Long.toString(def.getID());
        return Json.obj(
                "id", defIdText,
                "buildingDefId", defIdText,
                "buildingId", buildingId,
                "defId", def.getID(),
                "residential", def.isResidential(),
                "loaded", loaded,
                "playerInside", own != null && own.getBuildingDef() == def,
                "roomTypes", roomTypes(def),
                "minX", minX,
                "maxX", maxX,
                "minY", minY,
                "maxY", maxY,
                "centerX", Round.two(centerX),
                "centerY", Round.two(centerY),
                "distance", Round.two(candidate.distance()),
                "distanceToCenter", Round.two(Math.hypot(player.getX() - centerX, player.getY() - centerY)),
                "zombiesInside", inside,
                "zombiesAround" + PERIMETER, around,
                "entrances", entrancesJson);
    }

    private static Map<String, Integer> roomTypes(BuildingDef def) {
        Map<String, Integer> counts = new TreeMap<>();
        for (RoomDef room : def.getRooms()) {
            counts.merge(room.getName() == null ? "unknown" : room.getName(), 1, Integer::sum);
        }
        return new LinkedHashMap<>(counts);
    }
}
