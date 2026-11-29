package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.json.Json;
import pzagent.world.Inventories;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.BodyDamage.BodyPart;
import zombie.characters.IsoPlayer;
import zombie.inventory.InventoryItem;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/** Bandages every unbandaged wound (bleeding ones first) with clean bandages the player already carries. */
public final class BandageAction {
    private BandageAction() { }

    public static Map<String, Object> run(IsoPlayer player) {
        List<BodyPart> wounds = unbandagedWounds(player);
        if (wounds.isEmpty()) {
            throw ApiException.conflict("no_wounds", "no unbandaged wound to treat");
        }
        List<Inventories.Located> bandages = cleanBandages(player);
        if (bandages.isEmpty()) {
            throw new ApiException(409, "missing_supplies", "no clean bandage or clean rag is carried",
                    Json.obj("needs", "bandage, alcohol bandage or clean ripped sheet",
                            "woundCount", wounds.size(),
                            "note", "tearing clothes into rags is a crafting recipe in B42 and is not automated in M1"));
        }
        List<Map<String, Object>> queued = new ArrayList<>();
        List<String> untreated = new ArrayList<>();
        for (int i = 0; i < wounds.size(); i++) {
            BodyPart wound = wounds.get(i);
            if (i >= bandages.size()) {
                untreated.add(wound.getType().name());
                continue;
            }
            queued.add(queueBandage(player, bandages.get(i), wound));
        }
        return Json.obj("queued", queued, "untreatedForLackOfBandages", untreated);
    }

    private static Map<String, Object> queueBandage(IsoPlayer player, Inventories.Located bandage, BodyPart wound) {
        if (!Inventories.MAIN.equals(bandage.containerKey())) {
            Lua.call("ISInventoryPaneContextMenu", "transferIfNeeded", player, bandage.item());
        }
        KahluaTable action = TimedActions.newAction("ISApplyBandage", player, player, bandage.item(), wound, true);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("type", "ISApplyBandage", "bodyPart", wound.getType().name(),
                "bandageItemId", bandage.item().getID(), "bandage", bandage.item().getName(), "accepted", accepted);
    }

    private static List<BodyPart> unbandagedWounds(IsoPlayer player) {
        List<BodyPart> wounds = new ArrayList<>();
        for (BodyPart part : player.getBodyDamage().getBodyParts()) {
            boolean wounded = part.bleeding() || part.scratched() || part.isCut() || part.deepWounded()
                    || part.bitten() || part.isBurnt();
            if (wounded && !part.bandaged()) {
                wounds.add(part);
            }
        }
        wounds.sort(Comparator.comparing((BodyPart part) -> !part.bleeding()));
        return wounds;
    }

    private static List<Inventories.Located> cleanBandages(IsoPlayer player) {
        List<Inventories.Located> bandages = new ArrayList<>();
        for (Inventories.Located located : Inventories.allItems(player)) {
            InventoryItem item = located.item();
            if (item.isCanBandage() && !item.getType().contains("Dirty")) {
                bandages.add(located);
            }
        }
        bandages.sort(Comparator.comparingDouble((Inventories.Located located) -> -located.item().getBandagePower()));
        return bandages;
    }
}
