package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.HandWeapon;

import java.util.List;
import java.util.Map;

/**
 * POST /action/equip_weapon: put a carried weapon in the hands with the game's own equip action
 * ({@code ISEquipWeaponAction:new(character, item, 50, primary, twoHands)}), the one every "Equip" entry of the
 * inventory context menu and the hotbar use. Two-handed weapons (and items that require both hands) go to both hands,
 * exactly as the action itself forces via {@code isRequiresEquippedBothHands}.
 */
public final class EquipWeaponAction {
    private static final int EQUIP_TIME = 50;

    private EquipWeaponAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
        }
        InventoryItem item = located.item();
        if (!(item instanceof HandWeapon weapon)) {
            throw ApiException.conflict("not_a_weapon", item.getName() + " is not a HandWeapon");
        }
        boolean twoHands = weapon.isTwoHandWeapon() || weapon.isRequiresEquippedBothHands();
        boolean accepted = TimedActions.enqueue(
                TimedActions.newAction("ISEquipWeaponAction", player, weapon, EQUIP_TIME, Boolean.TRUE, twoHands, Boolean.FALSE));
        return Json.obj("accepted", accepted, "itemId", itemId, "name", weapon.getName(),
                "fullType", weapon.getFullType(), "twoHanded", twoHands, "ranged", weapon.isRanged(),
                "from", located.containerKey());
    }
}
