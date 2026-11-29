package pzagent.perception;

import pzagent.http.ApiException;
import pzagent.json.Json;
import pzagent.world.Squares;
import pzagent.world.WorldDoors;
import zombie.characters.IsoPlayer;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/** Builds the GET /nearby/doors document (main thread only): by radius, or every opening of one building. */
public final class DoorsReport {
    private DoorsReport() { }

    /**
     * `buildingId` asks by the loaded `IsoBuilding.getID()` (the old query), `buildingDefId` by the map-stable
     * `BuildingDef.getID()`; the definition id is the one that survives a client restart, so it is what the runtime
     * stores and asks for. Both list every opening of that building; the reply names which ids answered.
     */
    public static Map<String, Object> build(IsoPlayer player, int radius, Integer buildingId, Long buildingDefId) {
        if (buildingDefId != null) {
            return buildingByDef(player, radius, buildingDefId);
        }
        if (buildingId != null) {
            return building(player, radius, buildingId);
        }
        List<WorldDoors.Found> found = WorldDoors.near(player, radius);
        found.sort(Comparator.comparingDouble(item -> Squares.distanceToSquare(player, item.square())));
        List<Map<String, Object>> doors = new ArrayList<>();
        for (WorldDoors.Found item : found) {
            doors.add(WorldDoors.describe(player, item, buildingIdOf(item), WorldDoors.defIdOf(item.object(), item.square())));
        }
        return Json.obj("radius", radius, "z", (int) Math.floor(player.getZ()), "count", doors.size(), "doors", doors);
    }

    private static Map<String, Object> building(IsoPlayer player, int radius, int buildingId) {
        WorldDoors.Building building = WorldDoors.resolveBuilding(buildingId, player);
        if (building == null) {
            throw ApiException.notFound("building_not_found", "no building with id " + buildingId + " is loaded here");
        }
        return describeBuilding(player, radius, building, null);
    }

    private static Map<String, Object> buildingByDef(IsoPlayer player, int radius, long defId) {
        WorldDoors.Building building = WorldDoors.resolveDef(defId, player);
        if (building == null) {
            throw ApiException.notFound("building_not_found", "no building definition with buildingDefId " + defId + " is loaded here");
        }
        return describeBuilding(player, radius, building, defId);
    }

    private static Map<String, Object> describeBuilding(IsoPlayer player, int radius, WorldDoors.Building building, Long askedDefId) {
        List<WorldDoors.Found> found = WorldDoors.inBuilding(player, building.def());
        found.sort(Comparator.comparingDouble(item -> Squares.distanceToSquare(player, item.square())));
        Long defId = askedDefId != null ? askedDefId : building.def().getID();
        List<Map<String, Object>> doors = new ArrayList<>();
        for (WorldDoors.Found item : found) {
            doors.add(WorldDoors.describe(player, item, building.buildingId(), defId));
        }
        return Json.obj("radius", radius,
                "buildingId", building.buildingId(),
                "buildingDefId", Long.toString(defId),
                "defId", defId,
                "resolvedVia", building.via(),
                "z", (int) Math.floor(player.getZ()), "count", doors.size(), "doors", doors);
    }

    private static Integer buildingIdOf(WorldDoors.Found found) {
        WorldDoors.Sides sides = WorldDoors.sides(found.object(), found.square());
        if (sides.inside() != null && sides.inside().getBuilding() != null) {
            return sides.inside().getBuilding().getID();
        }
        return found.square().getBuilding() == null ? null : found.square().getBuilding().getID();
    }
}
