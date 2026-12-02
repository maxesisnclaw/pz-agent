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

/**
 * The first-aid run of {@code POST /action/bandage}. Two modes (bridge 0.7.3):
 *
 * <ul>
 *   <li>{@code emergency: true} — the 4 Hz reflex stopping a bleed: only the unbandaged wounds are dressed (bleeding ones
 *       first). No bandage is ever pulled off and no glass is touched, so a zombie on top of the character is never shown
 *       an open wound it opened itself.</li>
 *   <li>{@code emergency: false} — the thinking layer's own full treatment: the unbandaged wounds first, then, part by
 *       part, the glass still embedded in a part (unbind, {@code ISRemoveGlass}, re-dress with a clean bandage when one is
 *       left), a bandage that has gone dirty or dead (swapped for a clean one only when the part still needs covering —
 *       never stripped bare while a clean bandage is missing, which would bleed the character out), and a bandage left over
 *       a part that has healed. One part's steps are queued in order, so an unbind always runs before the action that needs
 *       the part bare.</li>
 * </ul>
 *
 * The reply keeps {@code queued} and {@code untreatedForLackOfBandages} as they were; every queued entry names its game
 * class, its body part and what it does ({@code doIt}).
 */
public final class BandageAction {
    private BandageAction() { }

    /** The wounds the game itself dresses: bleeding, scratched, cut, deep, bitten or burnt. */
    private static boolean wounded(BodyPart part) {
        return part.bleeding() || part.scratched() || part.isCut() || part.deepWounded()
                || part.bitten() || part.isBurnt();
    }

    /**
     * Nothing left to cover: no wound at all, the part back to full health, and the wound itself run out — 0.7.4: a deep wound
     * that is still closing ({@code getDeepWoundTime() > 0}) or a part still bleeding on the game's own clock keeps its bandage
     * (0.7.3 read a part whose surface had scabbed over as healed and stripped a still-deep wound bare).
     */
    private static boolean sound(BodyPart part) {
        return !wounded(part) && part.getHealth() >= 99f && part.getDeepWoundTime() <= 0f && part.getBleedingTime() <= 0f;
    }

    public static Map<String, Object> run(IsoPlayer player, boolean emergency) {
        List<BodyPart> parts = player.getBodyDamage().getBodyParts();
        List<Inventories.Located> bandages = cleanBandages(player);
        int[] spare = {0};
        List<Map<String, Object>> queued = new ArrayList<>();
        List<String> untreated = new ArrayList<>();

        // 1. the unbandaged wounds (bleeding ones first). A part with glass left in it is treated by step 2 in full mode,
        //    which re-dresses it at the end; the emergency path has no glass procedure, so it dresses it like any wound.
        List<BodyPart> wounds = new ArrayList<>();
        for (BodyPart part : parts) {
            if (wounded(part) && !part.bandaged() && (emergency || !part.haveGlass())) {
                wounds.add(part);
            }
        }
        wounds.sort(Comparator.comparing((BodyPart part) -> !part.bleeding()));
        for (BodyPart wound : wounds) {
            Inventories.Located bandage = next(bandages, spare);
            if (bandage == null) {
                untreated.add(wound.getType().name());
                continue;
            }
            queued.add(dress(player, bandage, wound));
        }
        if (emergency) {
            if (wounds.isEmpty()) {
                throw ApiException.conflict("no_wounds", "no unbandaged wound to treat");
            }
            return reply(queued, untreated, true);
        }

        // 2. glass still in a part: the bandage over it goes first, the shard comes out with tweezers when they are
        //    carried, and the part is dressed again when a clean bandage is left. Without one, a wounded part keeps the
        //    bandage it has (stripping it would bleed it out) and is reported as untreated.
        Inventories.Located tool = removeGlassTool(player);
        boolean toolHandled = false;
        for (BodyPart part : parts) {
            if (!part.haveGlass()) {
                continue;
            }
            boolean openWound = wounded(part);
            boolean reDress = spare[0] < bandages.size();
            // a bleeding part with nothing to dress it with keeps whatever covers it: the shard comes out on the next
            // pass, once a rag exists (the reply then asks for one)
            if (openWound && !reDress) {
                untreated.add(part.getType().name());
                continue;
            }
            if (tool != null && !toolHandled) {
                // the game's own transfer of a tool out of a bag, ahead of the shard work
                if (!Inventories.MAIN.equals(tool.containerKey())) {
                    Lua.call("ISInventoryPaneContextMenu", "transferIfNeeded", player, tool.item());
                }
                toolHandled = true;
            }
            if (part.bandaged()) {
                queued.add(unbind(player, part, "remove_bandage_glass"));
            }
            queued.add(removeGlass(player, part, tool == null));
            if (reDress) {
                queued.add(dress(player, bandages.get(spare[0]++), part));
            }
        }

        // 3. a bandage gone dirty or dead: the part still needs covering, so it is swapped for a clean bandage only when
        //    one is left; a part that has healed just loses the old one.
        for (BodyPart part : parts) {
            if (part.haveGlass() || !part.bandaged()) {
                continue;
            }
            boolean dirty = part.isBandageDirty() || part.getBandageLife() <= 0f;
            if (!dirty) {
                continue;
            }
            if (sound(part)) {
                queued.add(unbind(player, part, "remove_bandage_healed"));
                continue;
            }
            if (spare[0] >= bandages.size()) {
                untreated.add(part.getType().name());
                continue;
            }
            queued.add(unbind(player, part, "remove_bandage_dirty"));
            queued.add(dress(player, bandages.get(spare[0]++), part));
        }

        // 4. a clean bandage left over a part that has completely healed: taken off, nothing else to do for it
        for (BodyPart part : parts) {
            if (part.haveGlass() || !part.bandaged()) {
                continue;
            }
            if (part.isBandageDirty() || part.getBandageLife() <= 0f) {
                continue;
            }
            if (sound(part)) {
                queued.add(unbind(player, part, "remove_bandage_healed"));
            }
        }

        if (queued.isEmpty()) {
            // 0.7.4: a part whose dressing has gone dirty and needs a clean one, with none left in the pack, is a missing
            // supply — whatever earlier steps may have used up. It used to fall through to `no_action`/`no_wounds`, which told
            // the thinking layer there was nothing to dress while a soiled dressing sat on an open wound.
            if (!untreated.isEmpty()) {
                throw new ApiException(409, "missing_supplies", "no clean bandage or clean rag is carried",
                        Json.obj("needs", "bandage, alcohol bandage or clean ripped sheet",
                                "woundCount", untreated.size(),
                                "note", "tearing clothes into rags is a crafting recipe in B42 and is not automated in M1"));
            }
            throw ApiException.conflict("no_wounds", "no wound, dirty bandage or embedded glass to treat");
        }
        return reply(queued, untreated, false);
    }

    private static Map<String, Object> reply(List<Map<String, Object>> queued, List<String> untreated, boolean emergency) {
        return Json.obj("queued", queued, "untreatedForLackOfBandages", untreated, "emergency", emergency);
    }

    private static Inventories.Located next(List<Inventories.Located> bandages, int[] spare) {
        return spare[0] < bandages.size() ? bandages.get(spare[0]++) : null;
    }

    private static Map<String, Object> dress(IsoPlayer player, Inventories.Located bandage, BodyPart part) {
        if (!Inventories.MAIN.equals(bandage.containerKey())) {
            Lua.call("ISInventoryPaneContextMenu", "transferIfNeeded", player, bandage.item());
        }
        KahluaTable action = TimedActions.newAction("ISApplyBandage", player, player, bandage.item(), part, true);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("type", "ISApplyBandage", "action", "bandage", "doIt", true,
                "bodyPart", part.getType().name(),
                "bandageItemId", bandage.item().getID(), "bandage", bandage.item().getName(), "accepted", accepted);
    }

    /** Takes the bandage off a part: the game's own {@code ISApplyBandage} with no item and {@code doIt = false}. */
    private static Map<String, Object> unbind(IsoPlayer player, BodyPart part, String why) {
        KahluaTable action = TimedActions.newAction("ISApplyBandage", player, player, (Object) null, part, false);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("type", "ISApplyBandage", "action", why, "doIt", false,
                "bodyPart", part.getType().name(), "accepted", accepted);
    }

    /** Pulls the shard out: {@code handPain} is false when a tweezers or a suture needle holder is carried. */
    private static Map<String, Object> removeGlass(IsoPlayer player, BodyPart part, boolean handPain) {
        KahluaTable action = TimedActions.newAction("ISRemoveGlass", player, player, part, handPain);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("type", "ISRemoveGlass", "action", "remove_glass", "doIt", true,
                "bodyPart", part.getType().name(), "handPain", handPain, "accepted", accepted);
    }

    /** The tweezers or suture needle holder the glass comes out with, wherever it is carried; null = bare hands. */
    private static Inventories.Located removeGlassTool(IsoPlayer player) {
        for (Inventories.Located located : Inventories.allItems(player)) {
            String type = located.item().getType();
            if ("Tweezers".equals(type) || "SutureNeedleHolder".equals(type)) {
                return located;
            }
        }
        return null;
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
