package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import pzagent.world.VehicleAccess;
import pzagent.world.WorldContainers;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.iso.IsoGridSquare;
import zombie.iso.objects.IsoWorldInventoryObject;
import zombie.network.GameClient;

import java.util.List;
import java.util.Map;

/**
 * transfer_item: moves one item between carried containers and nearby world containers via ISInventoryTransferAction;
 * picks loose items up from a {@code floor:x,y,z} pile; opens a vehicle door when a {@code vehicle:} container needs it.
 */
public final class TransferAction {
    private TransferAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        String fromKey = request.requireString("from");
        String toKey = request.requireString("to");
        if (WorldContainers.isFloorKey(toKey)) {
            throw ApiException.conflict("unsupported", "putting items on the floor is not supported; floor keys are pick-up sources only");
        }
        if (WorldContainers.isFloorKey(fromKey)) {
            return pickUpFromFloor(player, itemId, fromKey, toKey);
        }
        requireVehicleUnlocked(player, fromKey);
        requireVehicleUnlocked(player, toKey);
        ItemContainer source = WorldContainers.resolve(player, fromKey);
        ItemContainer destination = WorldContainers.resolve(player, toKey);
        InventoryItem item = source.getItemWithID(itemId);
        if (item == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not in container " + fromKey);
        }
        requireDestinationAccepts(player, destination, item, toKey);
        requireReachable(player, source, fromKey);
        requireReachable(player, destination, toKey);
        openVehicleDoorIfNeeded(player, fromKey);
        openVehicleDoorIfNeeded(player, toKey);
        KahluaTable action = TimedActions.newAction("ISInventoryTransferAction", player, item, source, destination);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("accepted", accepted,
                "queued", List.of(Json.obj("type", "ISInventoryTransferAction", "itemId", itemId,
                        "name", item.getName(), "from", fromKey, "to", toKey)));
    }

    /**
     * Same two code paths the vanilla world context menu uses (ISWorldObjectContextMenu.onGrabWItem): in multiplayer the
     * item is moved with ISInventoryTransferAction out of the item's own floor container; offline ISGrabItemAction does it.
     * Both walk next to the tile first (luautils.walkAdj, keeping the queue) and refuse to reach through walls.
     */
    private static Map<String, Object> pickUpFromFloor(IsoPlayer player, int itemId, String fromKey, String toKey) {
        IsoWorldInventoryObject world = WorldContainers.findFloorItem(fromKey, itemId);
        if (world == null || world.getItem() == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not on the floor at " + fromKey);
        }
        if (!Inventories.isCarriedKey(toKey)) {
            throw ApiException.conflict("unsupported", "floor items can only be picked up into carried containers (inventory or a bag)");
        }
        InventoryItem item = world.getItem();
        ItemContainer destination = WorldContainers.resolve(player, toKey);
        requireDestinationAccepts(player, destination, item, toKey);
        IsoGridSquare square = world.getSquare();
        if (square == null) {
            throw ApiException.notFound("item_not_found", "the floor item is no longer on a tile");
        }
        if (!Lua.truthy(Lua.call("luautils", "walkAdj", player, square, true))) {
            throw ApiException.conflict("unreachable", "no free tile next to " + fromKey);
        }
        KahluaTable action;
        String type;
        if (GameClient.client) {
            type = "ISInventoryTransferAction";
            action = (KahluaTable) Lua.call("ISInventoryTransferUtil", "newInventoryTransferAction",
                    player, item, item.getContainer(), destination);
        } else {
            if (!Inventories.MAIN.equals(toKey)) {
                throw ApiException.conflict("unsupported", "offline pick-up always lands in the main inventory");
            }
            type = "ISGrabItemAction";
            Object time = Lua.call("ISWorldObjectContextMenu", "grabItemTime", player, world);
            action = TimedActions.newAction("ISGrabItemAction", player, world, time);
        }
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("accepted", accepted,
                "queued", List.of(Json.obj("type", type, "itemId", itemId, "name", item.getName(),
                        "from", fromKey, "to", toKey)));
    }

    /** A locked vehicle is a structured refusal, never a forced entry. */
    private static void requireVehicleUnlocked(IsoPlayer player, String key) {
        if (!WorldContainers.isVehicleKey(key)) {
            return;
        }
        WorldContainers.ResolvedPart resolved = WorldContainers.resolveVehiclePart(key)
                .orElseThrow(() -> ApiException.notFound("container_not_found", "no vehicle container for key " + key + " (moved or not loaded)"));
        VehicleAccess.Info access = VehicleAccess.of(player, resolved.vehicle(), resolved.part());
        if (access.locked()) {
            throw new ApiException(409, "vehicle_locked", "the " + resolved.vehicle().getScriptName() + " " + resolved.part().getId()
                    + " is locked; the bridge never breaks into vehicles",
                    Json.obj("containerKey", key, "vehicleName", resolved.vehicle().getScriptName(),
                            "partId", resolved.part().getId()));
        }
    }

    /** After the walk to the vehicle, opens the trunk/seat door the way the game does (ISOpenVehicleDoor). */
    private static void openVehicleDoorIfNeeded(IsoPlayer player, String key) {
        if (!WorldContainers.isVehicleKey(key)) {
            return;
        }
        WorldContainers.resolveVehiclePart(key).ifPresent(resolved -> {
            VehicleAccess.Info access = VehicleAccess.of(player, resolved.vehicle(), resolved.part());
            if (!access.doorOpen() && access.doorPart() != null) {
                TimedActions.enqueue(TimedActions.newAction("ISOpenVehicleDoor", player, resolved.vehicle(), access.doorPart()));
            }
        });
    }

    private static void requireDestinationAccepts(IsoPlayer player, ItemContainer destination, InventoryItem item, String key) {
        if (!destination.isItemAllowed(item)) {
            throw ApiException.conflict("not_allowed", "container " + key + " does not accept " + item.getName());
        }
        if (!destination.hasRoomFor(player, item)) {
            throw ApiException.conflict("no_room", "container " + key + " has no room for " + item.getName());
        }
    }

    /** Queues a walk next to world containers when needed, exactly like the loot window does. */
    private static void requireReachable(IsoPlayer player, ItemContainer container, String key) {
        if (Inventories.isCarriedKey(key)) {
            return;
        }
        if (!Lua.truthy(Lua.call("luautils", "walkToContainer", container, player.getIndex()))) {
            throw ApiException.conflict("unreachable", "no free tile next to container " + key);
        }
    }
}
