package pzagent.perception;

import pzagent.json.Json;
import pzagent.world.Inventories;
import pzagent.world.ItemJson;
import pzagent.world.Round;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Builds the GET /inventory document: the main inventory and every carried bag (main thread only). */
public final class InventoryReport {
    private InventoryReport() { }

    public static Map<String, Object> build(IsoPlayer player) {
        List<Map<String, Object>> containers = new ArrayList<>();
        List<Map<String, Object>> items = new ArrayList<>();
        for (Inventories.Carried carried : Inventories.containers(player)) {
            containers.add(Json.obj(
                    "key", carried.key(),
                    "name", carried.bag() == null ? "Main inventory" : carried.bag().getName(),
                    "itemCount", carried.container().getItems().size(),
                    "weight", Round.two(carried.container().getCapacityWeight()),
                    "capacity", carried.container().getMaxWeight()));
            for (InventoryItem item : carried.container().getItems()) {
                items.add(ItemJson.of(item, carried.key()));
            }
        }
        return Json.obj(
                "weight", Round.two(player.getInventoryWeight()),
                "maxWeight", player.getMaxWeight(),
                "containers", containers,
                "itemCount", items.size(),
                "items", items);
    }
}
