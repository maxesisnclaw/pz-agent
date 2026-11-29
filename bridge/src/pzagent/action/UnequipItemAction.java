package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * unequip_item: takes a worn garment (or a held item) off through the game's own {@code ISUnequipAction} - the very action
 * the inventory context menu's "Take off" entry queues (media/lua/client/ISUI/ISInventoryPaneContextMenu.lua:
 * {@code ISInventoryPaneContextMenu.unequipItem}: {@code ISTimedActionQueue.add(ISUnequipAction:new(playerObj, item, 50))};
 * media/lua/shared/TimedActions/ISUnequipAction.lua: {@code complete()} calls {@code character:removeWornItem(item)} and
 * the item stays in the main inventory).
 *
 * <p>This is the first half of tearing a worn shirt into rags: the {@code RipClothing} recipe says {@code IsNotWorn}, so the
 * garment has to be off before {@code rip_clothing} can queue the craft.
 */
public final class UnequipItemAction {
    private UnequipItemAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
        }
        InventoryItem item = located.item();
        if (!player.isEquipped(item) && !item.isWorn()) {
            return Json.obj("accepted", true, "alreadyOff", true, "itemId", itemId, "name", item.getName(), "queued", List.of());
        }
        return queue(player, item);
    }

    /** Queues the take-off of a worn / held item (main thread). */
    public static Map<String, Object> queue(IsoPlayer player, InventoryItem item) {
        boolean accepted = TimedActions.enqueue(TimedActions.newAction("ISUnequipAction", player, item, 50));
        List<Map<String, Object>> queued = new ArrayList<>();
        queued.add(Json.obj("type", "ISUnequipAction", "itemId", item.getID(), "name", item.getName()));
        return Json.obj("accepted", accepted, "alreadyOff", false, "itemId", item.getID(), "name", item.getName(),
                "queued", queued);
    }
}
