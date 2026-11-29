package pzagent.perception;

import pzagent.json.Json;
import pzagent.world.ItemJson;
import pzagent.world.Round;
import pzagent.world.WorldContainers;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.iso.objects.IsoWorldInventoryObject;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/** Builds the GET /containers document (main thread only). */
public final class ContainersReport {
    /** Vanilla's loot panel only lists containers within roughly this many tiles; unexplored ones are synced then. */
    private static final double SYNC_REACH = 2.0;

    private ContainersReport() { }

    public static Map<String, Object> build(IsoPlayer player, int radius, boolean includeFloor, boolean includeVehicles) {
        return build(player, radius, includeFloor, includeVehicles, false);
    }

    public static Map<String, Object> build(IsoPlayer player, int radius, boolean includeFloor, boolean includeVehicles,
                                            boolean includeCorpses) {
        List<WorldContainers.Found> found = WorldContainers.near(player, radius, includeFloor, includeVehicles, includeCorpses);
        found.sort(Comparator.comparingDouble(WorldContainers.Found::distance));
        List<Map<String, Object>> containers = new ArrayList<>();
        for (WorldContainers.Found entry : found) {
            containers.add(entry.floorItems() != null ? describeFloor(entry) : describe(entry));
        }
        return Json.obj("radius", radius, "includeFloor", includeFloor, "includeVehicles", includeVehicles,
                "includeCorpses", includeCorpses, "count", containers.size(), "containers", containers);
    }

    private static Map<String, Object> describe(WorldContainers.Found entry) {
        ItemContainer container = entry.container();
        boolean pendingSync = requestContentsIfNeeded(entry);
        List<Map<String, Object>> items = new ArrayList<>();
        for (InventoryItem item : container.getItems()) {
            items.add(ItemJson.of(item, entry.key()));
        }
        Map<String, Object> json = Json.obj(
                "containerKey", entry.key(),
                "type", entry.kind(),
                "object", entry.objectName(),
                "sprite", entry.sprite(),
                "x", Round.two(entry.x()),
                "y", Round.two(entry.y()),
                "z", Round.two(entry.z()),
                "distance", Round.two(entry.distance()),
                "explored", container.isExplored(),
                "itemsPending", pendingSync,
                "capacity", container.getCapacity(),
                "itemCount", items.size(),
                "items", items);
        json.putAll(entry.extra());
        return json;
    }

    /** Loose items on one tile: no container object exists, so there is nothing to sync or to fill. */
    private static Map<String, Object> describeFloor(WorldContainers.Found entry) {
        List<Map<String, Object>> items = new ArrayList<>();
        for (IsoWorldInventoryObject object : entry.floorItems()) {
            if (object.getItem() != null) {
                items.add(ItemJson.of(object.getItem(), entry.key()));
            }
        }
        return Json.obj(
                "containerKey", entry.key(),
                "type", "floor",
                "object", entry.objectName(),
                "sprite", entry.sprite(),
                "x", Round.two(entry.x()),
                "y", Round.two(entry.y()),
                "z", Round.two(entry.z()),
                "distance", Round.two(entry.distance()),
                "explored", true,
                "itemsPending", false,
                "capacity", 0,
                "itemCount", items.size(),
                "items", items);
    }

    /** Same request the vanilla loot window sends when a container is first selected in multiplayer. */
    private static boolean requestContentsIfNeeded(WorldContainers.Found entry) {
        ItemContainer container = entry.container();
        if (container.isExplored() || entry.distance() > SYNC_REACH || !zombie.network.GameClient.client) {
            return false;
        }
        container.requestServerItemsForContainer();
        container.setExplored(true);
        return true;
    }
}
