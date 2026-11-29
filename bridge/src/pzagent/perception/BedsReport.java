package pzagent.perception;

import pzagent.http.ApiException;
import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import pzagent.world.WorldDoors;
import zombie.characters.IsoPlayer;
import zombie.core.properties.PropertyContainer;
import zombie.iso.BuildingDef;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/**
 * The beds and sofas around the character, addressed by "bed:x,y,z:index" keys. A square is sleepable when one of its
 * objects carries the map's own {@code BedType} tile property — the very check
 * {@code ISWorldObjectContextMenu.getBedQuality} makes for the bed it was handed ({@code bed:getProperties():get("BedType")
 * or "averageBed"}), and what {@code onSleepWalkToComplete} then applies as the sleep quality.
 */
public final class BedsReport {
    private static final String PREFIX = "bed:";
    private static final String DEFAULT_BED_TYPE = "averageBed";

    public record Found(String key, IsoObject bed, IsoGridSquare square, String bedType) { }

    private BedsReport() { }

    public static List<Found> near(IsoPlayer player, int radius, Long buildingDefId) {
        List<Found> found = new ArrayList<>();
        for (IsoGridSquare square : Squares.around(player, radius)) {
            List<IsoObject> objects = square.getObjects();
            for (int index = 0; index < objects.size(); index++) {
                IsoObject object = objects.get(index);
                PropertyContainer properties = object.getProperties();
                if (properties == null || !properties.has("BedType")) {
                    continue;
                }
                if (buildingDefId != null && !buildingDefId.equals(defIdOf(square))) {
                    continue;
                }
                String property = properties.get("BedType");
                found.add(new Found(key(square, index), object, square,
                        property == null || property.isBlank() ? DEFAULT_BED_TYPE : property));
            }
        }
        found.sort(Comparator.comparingDouble((Found bed) -> Squares.distanceToSquare(player, bed.square()))
                .thenComparing(Found::key));
        return found;
    }

    public static Map<String, Object> build(IsoPlayer player, int radius, Long buildingDefId) {
        List<Map<String, Object>> beds = new ArrayList<>();
        for (Found found : near(player, radius, buildingDefId)) {
            beds.add(describe(player, found));
        }
        return Json.obj("radius", radius, "count", beds.size(), "beds", beds);
    }

    public static Found resolve(String key) {
        String[] parts = key.split(":");
        if (parts.length != 3 || !key.startsWith(PREFIX)) {
            throw ApiException.badRequest("malformed objectKey: " + key);
        }
        String[] xyz = parts[1].split(",");
        if (xyz.length != 3) {
            throw ApiException.badRequest("malformed objectKey: " + key);
        }
        IsoGridSquare square = IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0]), Integer.parseInt(xyz[1]), Integer.parseInt(xyz[2]));
        int index = Integer.parseInt(parts[2]);
        if (square != null && index < square.getObjects().size()) {
            IsoObject object = square.getObjects().get(index);
            PropertyContainer properties = object.getProperties();
            if (properties != null && properties.has("BedType")) {
                String property = properties.get("BedType");
                return new Found(key, object, square,
                        property == null || property.isBlank() ? DEFAULT_BED_TYPE : property);
            }
        }
        throw ApiException.notFound("object_not_found", "no bed at " + key + " (moved or not loaded)");
    }

    public static Map<String, Object> describe(IsoPlayer player, Found found) {
        BuildingDef def = WorldDoors.defOf(found.square());
        String name = found.bed().getName();
        if (name == null || name.isBlank()) {
            name = found.bed().getObjectName();
        }
        return Json.obj(
                "objectKey", found.key(),
                "name", name,
                "x", found.square().getX(),
                "y", found.square().getY(),
                "z", found.square().getZ(),
                "bedType", found.bedType(),
                "inside", found.square().getBuilding() != null,
                "buildingDefId", def == null ? null : Long.toString(def.getID()),
                "distance", Round.two(Squares.distanceToSquare(player, found.square())));
    }

    public static String key(IsoGridSquare square, int index) {
        return PREFIX + square.getX() + "," + square.getY() + "," + square.getZ() + ":" + index;
    }

    private static Long defIdOf(IsoGridSquare square) {
        BuildingDef def = WorldDoors.defOf(square);
        return def == null ? null : def.getID();
    }
}
