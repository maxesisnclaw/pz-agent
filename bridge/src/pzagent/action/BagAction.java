package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.inventory.types.InventoryContainer;
import zombie.scripting.objects.ItemBodyLocation;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * equip_bag: puts a carried backpack on the body through the game's own wear action (ISWearClothing), which is what makes
 * the bag visible to other players in multiplayer (it goes through setWornItem + the clothing sync).
 *
 * A bag already worn in that slot is replaced. Before that happens, everything inside the old bag is moved out into the
 * new bag (when it fits) or into the main inventory, each move as a normal ISInventoryTransferAction queued in front of
 * the wear action — the bridge never lets a bag's contents disappear with the bag.
 */
public final class BagAction {
    private BagAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
        }
        if (!(located.item() instanceof InventoryContainer bag)) {
            throw ApiException.conflict("not_a_bag", located.item().getName() + " is not an InventoryContainer");
        }
        if (!Inventories.isMain(located.containerKey())) {
            throw ApiException.conflict("not_in_main_inventory",
                    bag.getName() + " is inside " + located.containerKey() + "; move it to the main inventory first");
        }
        ItemBodyLocation slot = bag.canBeEquipped();
        if (slot == null) {
            throw ApiException.conflict("not_equippable", bag.getName() + " cannot be worn (no body location)");
        }
        InventoryItem worn = player.getWornItem(slot);
        if (worn == bag) {
            return Json.obj("accepted", true, "alreadyWorn", true, "slot", slot.toString(),
                    "queued", List.of());
        }

        int movedOut = 0;
        List<Map<String, Object>> queued = new ArrayList<>();
        if (worn instanceof InventoryContainer old && old.getInventory() != null && !old.getInventory().getItems().isEmpty()) {
            ItemContainer oldContainer = old.getInventory();
            for (InventoryItem content : new ArrayList<>(oldContainer.getItems())) {
                ItemContainer target = bag.getInventory() != null && bag.getInventory().hasRoomFor(player, content)
                        ? bag.getInventory()
                        : player.getInventory();
                if (target == oldContainer) {
                    throw ApiException.conflict("old_bag_not_empty",
                            "no room for " + content.getName() + " outside " + old.getName() + "; the old bag stays");
                }
                boolean accepted = TimedActions.enqueue(TimedActions.newAction("ISInventoryTransferAction",
                        player, content, oldContainer, target));
                if (!accepted) {
                    throw ApiException.conflict("old_bag_not_empty",
                            "could not move " + content.getName() + " out of " + old.getName() + "; the old bag stays");
                }
                movedOut++;
            }
        }

        boolean accepted = TimedActions.enqueue(TimedActions.newAction("ISWearClothing", player, bag));
        queued.add(Json.obj("type", "ISWearClothing", "itemId", itemId, "name", bag.getName(), "slot", slot.toString()));
        return Json.obj("accepted", accepted, "slot", slot.toString(), "movedOut", movedOut,
                "replacing", worn == null ? null : worn.getName(), "queued", queued);
    }
}
