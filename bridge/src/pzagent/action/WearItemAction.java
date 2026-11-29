package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.InventoryContainer;
import zombie.scripting.objects.ItemBodyLocation;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * wear_item: puts a carried piece of clothing, a pair of shoes or a wearable container on the body through the game's own
 * wear action — the same {@code ISWearClothing} the inventory context menu's "Wear" entry queues
 * (media/lua/shared/TimedActions/ISWearClothing.lua: {@code ISWearClothing:new(character, item)}, body location from
 * {@code getBodyLocation()} for clothing and {@code canBeEquipped()} for containers, nothing worn unless
 * {@code character:getInventory():contains(item)}).
 *
 * <p>A bag goes through {@link BagAction}, which first moves the contents of the bag it replaces out, so nothing is lost.
 */
public final class WearItemAction {
    private WearItemAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
        }
        if (located.item() instanceof InventoryContainer) {
            return BagAction.run(player, request);
        }
        InventoryItem item = located.item();
        ItemBodyLocation slot = slotOf(item);
        if (slot == null) {
            throw ApiException.conflict("not_equippable", item.getName() + " cannot be worn (no body location)");
        }
        if (!Inventories.isMain(located.containerKey())) {
            throw ApiException.conflict("not_in_main_inventory",
                    item.getName() + " is inside " + located.containerKey() + "; move it to the main inventory first");
        }
        InventoryItem worn = player.getWornItem(slot);
        if (worn == item) {
            return Json.obj("accepted", true, "alreadyWorn", true, "itemId", itemId, "name", item.getName(),
                    "slot", slot.toString(), "replacing", null);
        }
        boolean accepted = TimedActions.enqueue(TimedActions.newAction("ISWearClothing", player, item));
        List<Map<String, Object>> queued = new ArrayList<>();
        queued.add(Json.obj("type", "ISWearClothing", "itemId", itemId, "name", item.getName(),
                "slot", slot.toString()));
        return Json.obj("accepted", accepted, "itemId", itemId, "name", item.getName(), "slot", slot.toString(),
                "replacing", worn == null ? null : worn.getName(), "queued", queued);
    }

    /** Clothing wears by {@code getBodyLocation()}; a wearable container by {@code canBeEquipped()} (ISWearClothing). */
    private static ItemBodyLocation slotOf(InventoryItem item) {
        if (item.IsClothing()) {
            ItemBodyLocation location = item.getBodyLocation();
            return location == null ? item.canBeEquipped() : location;
        }
        ItemBodyLocation slot = item.canBeEquipped();
        return slot == null ? item.getBodyLocation() : slot;
    }
}
