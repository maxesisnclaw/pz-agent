package pzagent.world;

import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.inventory.types.InventoryContainer;

import java.util.ArrayList;
import java.util.List;

/** Everything the player carries: the main inventory plus the contents of (nested) bags. */
public final class Inventories {
    public static final String MAIN = "inventory";
    private static final String BAG_PREFIX = "inv:";

    public record Located(InventoryItem item, ItemContainer container, String containerKey) { }

    public record Carried(String key, ItemContainer container, InventoryContainer bag) { }

    private Inventories() { }

    public static String bagKey(InventoryContainer bag) {
        return BAG_PREFIX + bag.getID();
    }

    public static List<Carried> containers(IsoPlayer player) {
        List<Carried> found = new ArrayList<>();
        found.add(new Carried(MAIN, player.getInventory(), null));
        collectBags(player.getInventory(), found);
        return found;
    }

    private static void collectBags(ItemContainer container, List<Carried> found) {
        for (InventoryItem item : container.getItems()) {
            if (item instanceof InventoryContainer bag && bag.getInventory() != null) {
                found.add(new Carried(bagKey(bag), bag.getInventory(), bag));
                collectBags(bag.getInventory(), found);
            }
        }
    }

    public static List<Located> allItems(IsoPlayer player) {
        List<Located> items = new ArrayList<>();
        for (Carried carried : containers(player)) {
            for (InventoryItem item : carried.container().getItems()) {
                items.add(new Located(item, carried.container(), carried.key()));
            }
        }
        return items;
    }

    public static Located find(IsoPlayer player, int itemId) {
        for (Located located : allItems(player)) {
            if (located.item().getID() == itemId) {
                return located;
            }
        }
        return null;
    }

    public static ItemContainer carriedContainer(IsoPlayer player, String key) {
        for (Carried carried : containers(player)) {
            if (carried.key().equals(key)) {
                return carried.container();
            }
        }
        return null;
    }

    public static boolean isCarriedKey(String key) {
        return MAIN.equals(key) || key.startsWith(BAG_PREFIX);
    }

    public static boolean isMain(String key) {
        return MAIN.equals(key);
    }
}
