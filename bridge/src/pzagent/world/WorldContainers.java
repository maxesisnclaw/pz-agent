package pzagent.world;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoMovingObject;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.objects.IsoDeadBody;
import zombie.iso.objects.IsoWorldInventoryObject;
import zombie.vehicles.BaseVehicle;
import zombie.vehicles.VehiclePart;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** World containers (furniture, floor piles, vehicle trunks) with keys that survive between HTTP calls. */
public final class WorldContainers {
    private static final String OBJECT_PREFIX = "obj:";
    public static final String CORPSE_PREFIX = "corpse:";
    /** Pre-M2.5 vehicle key; still accepted by resolve(). */
    private static final String LEGACY_VEHICLE_PREFIX = "veh:";
    public static final String VEHICLE_PREFIX = "vehicle:";
    public static final String FLOOR_PREFIX = "floor:";

    /**
     * One listed container. Furniture and vehicle parts carry a real {@code container}; a floor pile has none, its
     * {@code floorItems} are the {@code IsoWorldInventoryObject}s lying on the tile. {@code extra} holds fields that
     * only some kinds have (vehicle name, lock state, interaction tile ...).
     */
    public record Found(String key, ItemContainer container, String kind, String objectName, String sprite,
                        double x, double y, double z, double distance,
                        Map<String, Object> extra, List<IsoWorldInventoryObject> floorItems) { }

    private WorldContainers() { }

    public static List<Found> near(IsoPlayer player, int radius, boolean includeFloor, boolean includeVehicles) {
        return near(player, radius, includeFloor, includeVehicles, false);
    }

    public static List<Found> near(IsoPlayer player, int radius, boolean includeFloor, boolean includeVehicles,
                                   boolean includeCorpses) {
        List<Found> found = new ArrayList<>();
        for (IsoGridSquare square : Squares.around(player, radius)) {
            collectFromSquare(player, square, found);
            if (includeFloor) {
                collectFloor(player, square, found);
            }
            if (includeCorpses) {
                collectCorpses(player, square, found);
            }
        }
        if (includeVehicles) {
            collectFromVehicles(player, radius, found);
        }
        return found;
    }

    private static void collectFromSquare(IsoPlayer player, IsoGridSquare square, List<Found> found) {
        List<IsoObject> objects = square.getObjects();
        for (int index = 0; index < objects.size(); index++) {
            IsoObject object = objects.get(index);
            for (int slot = 0; slot < object.getContainerCount(); slot++) {
                ItemContainer container = object.getContainerByIndex(slot);
                if (container == null) {
                    continue;
                }
                found.add(new Found(objectKey(square, index, slot), container, container.getType(),
                        object.getObjectName(), object.getSpriteName(),
                        square.getX() + 0.5, square.getY() + 0.5, square.getZ(),
                        Squares.distanceToSquare(player, square), Map.of(), null));
            }
        }
    }

    /**
     * A dead body is a container too: the game's loot panel lists {@code IsoDeadBody.getContainer()} for every corpse on
     * a nearby tile (ISInventoryPage.refreshBackpacks), and {@code luautils.walkToContainer} special-cases a
     * {@code IsoDeadBody} parent, so {@code ISInventoryTransferAction} takes from it like from a wardrobe.
     */
    private static void collectCorpses(IsoPlayer player, IsoGridSquare square, List<Found> found) {
        List<IsoMovingObject> bodies = square.getStaticMovingObjects();
        if (bodies == null) {
            return;
        }
        for (int index = 0; index < bodies.size(); index++) {
            if (!(bodies.get(index) instanceof IsoDeadBody body) || body.getContainer() == null) {
                continue;
            }
            found.add(new Found(corpseKey(square, index), body.getContainer(), "corpse", "IsoDeadBody", "",
                    body.getX(), body.getY(), square.getZ(), Squares.distance(player, body.getX(), body.getY()),
                    Map.of("zombie", body.isZombie()), null));
        }
    }

    /** Loose items on a tile, aggregated into one pseudo container keyed floor:x,y,z. */
    private static void collectFloor(IsoPlayer player, IsoGridSquare square, List<Found> found) {
        List<IsoWorldInventoryObject> loose = square.getWorldObjects();
        if (loose == null || loose.isEmpty()) {
            return;
        }
        found.add(new Found(floorKey(square), null, "floor", "IsoWorldInventoryObject", "",
                square.getX() + 0.5, square.getY() + 0.5, square.getZ(),
                Squares.distanceToSquare(player, square), Map.of(), new ArrayList<>(loose)));
    }

    private static void collectFromVehicles(IsoPlayer player, int radius, List<Found> found) {
        for (BaseVehicle vehicle : IsoWorld.instance.currentCell.getVehicles()) {
            if (Squares.distance(player, vehicle.getX(), vehicle.getY()) > radius + 2
                    || Math.abs(vehicle.getZ() - player.getZ()) >= 1) {
                continue;
            }
            for (int i = 0; i < vehicle.getParts().getPartCount(); i++) {
                VehiclePart part = vehicle.getParts().getPartByIndex(i);
                if (part.getItemContainer() == null) {
                    continue;
                }
                VehicleAccess.Info access = VehicleAccess.of(player, vehicle, part);
                IsoGridSquare stand = VehicleAccess.interactionSquare(vehicle, part);
                found.add(new Found(vehicleKey(vehicle, part), part.getItemContainer(), part.getItemContainer().getType(),
                        vehicle.getScriptName(), part.getId(), vehicle.getX(), vehicle.getY(), vehicle.getZ(),
                        Squares.distance(player, vehicle.getX(), vehicle.getY()),
                        Json.obj("vehicleId", (int) vehicle.getId(),
                                "partId", part.getId(),
                                "vehicleName", vehicle.getScriptName(),
                                "locked", access.locked(),
                                "doorOpen", access.doorOpen(),
                                "accessibleNow", access.accessibleNow(),
                                "interactX", stand == null ? null : stand.getX() + 0.5,
                                "interactY", stand == null ? null : stand.getY() + 0.5),
                        null));
            }
        }
    }

    public static boolean isFloorKey(String key) {
        return key.startsWith(FLOOR_PREFIX);
    }

    public static boolean isVehicleKey(String key) {
        return key.startsWith(VEHICLE_PREFIX) || key.startsWith(LEGACY_VEHICLE_PREFIX);
    }

    public static ItemContainer resolve(IsoPlayer player, String key) {
        if (Inventories.isCarriedKey(key)) {
            ItemContainer carried = Inventories.carriedContainer(player, key);
            return orStale(carried, key);
        }
        if (key.startsWith(OBJECT_PREFIX)) {
            return orStale(resolveObjectKey(key), key);
        }
        if (key.startsWith(CORPSE_PREFIX)) {
            return orStale(resolveCorpseKey(key), key);
        }
        if (isVehicleKey(key)) {
            return orStale(resolveVehicleKey(key).map(VehiclePart::getItemContainer), key);
        }
        if (isFloorKey(key)) {
            throw ApiException.badRequest("floor piles are not containers: pick items up with transfer_item from=" + key + " to=inventory");
        }
        throw ApiException.badRequest("unrecognised container key: " + key);
    }

    private static ItemContainer orStale(ItemContainer container, String key) {
        if (container == null) {
            throw ApiException.notFound("container_not_found", "no container for key " + key + " (moved or not loaded)");
        }
        return container;
    }

    private static ItemContainer orStale(java.util.Optional<ItemContainer> container, String key) {
        return orStale(container.orElse(null), key);
    }

    private static ItemContainer resolveCorpseKey(String key) {
        String[] parts = key.substring(CORPSE_PREFIX.length()).split(":");
        if (parts.length != 2) {
            throw ApiException.badRequest("malformed container key: " + key);
        }
        String[] xyz = parts[0].split(",");
        IsoGridSquare square = IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0]), Integer.parseInt(xyz[1]), Integer.parseInt(xyz[2]));
        int index = Integer.parseInt(parts[1]);
        if (square == null || square.getStaticMovingObjects() == null || index >= square.getStaticMovingObjects().size()
                || !(square.getStaticMovingObjects().get(index) instanceof IsoDeadBody body)) {
            return null;
        }
        return body.getContainer();
    }

    private static ItemContainer resolveObjectKey(String key) {
        String[] parts = key.substring(OBJECT_PREFIX.length()).split(":");
        if (parts.length != 3) {
            throw ApiException.badRequest("malformed container key: " + key);
        }
        String[] xyz = parts[0].split(",");
        IsoGridSquare square = IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0]), Integer.parseInt(xyz[1]), Integer.parseInt(xyz[2]));
        int objectIndex = Integer.parseInt(parts[1]);
        if (square == null || objectIndex >= square.getObjects().size()) {
            return null;
        }
        return square.getObjects().get(objectIndex).getContainerByIndex(Integer.parseInt(parts[2]));
    }

    /** A vehicle part together with its vehicle, from a vehicle:/veh: key. */
    public record ResolvedPart(BaseVehicle vehicle, VehiclePart part) { }

    public static java.util.Optional<VehiclePart> resolveVehicleKey(String key) {
        return resolveVehiclePart(key).map(ResolvedPart::part);
    }

    public static java.util.Optional<ResolvedPart> resolveVehiclePart(String key) {
        String body = key.startsWith(VEHICLE_PREFIX) ? key.substring(VEHICLE_PREFIX.length()) : key.substring(LEGACY_VEHICLE_PREFIX.length());
        String[] parts = body.split(":", 2);
        if (parts.length != 2) {
            throw ApiException.badRequest("malformed container key: " + key);
        }
        short vehicleId = Short.parseShort(parts[0]);
        for (BaseVehicle vehicle : IsoWorld.instance.currentCell.getVehicles()) {
            if (vehicle.getId() == vehicleId) {
                VehiclePart part = vehicle.getParts().getPartById(parts[1]);
                return part == null || part.getItemContainer() == null ? java.util.Optional.empty() : java.util.Optional.of(new ResolvedPart(vehicle, part));
            }
        }
        return java.util.Optional.empty();
    }

    /** The loose item with this id on the tile named by a floor:x,y,z key, or null. */
    public static IsoWorldInventoryObject findFloorItem(String key, int itemId) {
        IsoGridSquare square = floorSquare(key);
        if (square == null) {
            return null;
        }
        for (IsoWorldInventoryObject object : square.getWorldObjects()) {
            InventoryItem item = object.getItem();
            if (item != null && item.getID() == itemId) {
                return object;
            }
        }
        return null;
    }

    public static IsoGridSquare floorSquare(String key) {
        String[] xyz = key.substring(FLOOR_PREFIX.length()).split(",");
        if (xyz.length != 3) {
            throw ApiException.badRequest("malformed floor key: " + key);
        }
        return IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0].trim()), Integer.parseInt(xyz[1].trim()), Integer.parseInt(xyz[2].trim()));
    }

    public static String objectKey(IsoGridSquare square, int objectIndex, int containerSlot) {
        return OBJECT_PREFIX + square.getX() + "," + square.getY() + "," + square.getZ()
                + ":" + objectIndex + ":" + containerSlot;
    }

    public static String corpseKey(IsoGridSquare square, int bodyIndex) {
        return CORPSE_PREFIX + square.getX() + "," + square.getY() + "," + square.getZ() + ":" + bodyIndex;
    }

    public static String floorKey(IsoGridSquare square) {
        return FLOOR_PREFIX + square.getX() + "," + square.getY() + "," + square.getZ();
    }

    public static String vehicleKey(BaseVehicle vehicle, VehiclePart part) {
        return VEHICLE_PREFIX + vehicle.getId() + ":" + part.getId();
    }
}
