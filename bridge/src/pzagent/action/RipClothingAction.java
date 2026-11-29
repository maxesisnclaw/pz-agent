package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import zombie.characters.IsoPlayer;
import zombie.entity.components.crafting.recipe.HandcraftLogic;
import zombie.inventory.InventoryItem;
import zombie.inventory.ItemContainer;
import zombie.inventory.types.Clothing;
import zombie.scripting.ScriptManager;
import zombie.scripting.entity.components.crafting.CraftRecipe;
import zombie.scripting.objects.ItemBodyLocation;
import zombie.scripting.objects.ItemTag;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * rip_clothing: tears a carried, not-worn cotton garment or a sheet into {@code Base.RippedSheets} (a clean rag, the game's
 * own dressing: {@code CanBandage}, {@code BandagePower 2}) through the game's own crafting path.
 *
 * <p>B42.22.2 has no separate "rip" action any more: it is the craft recipe {@code RipClothing} (media/scripts/generated/
 * recipes/recipes.txt: {@code timedAction = RipClothing}, input {@code tags[base:ripclothingcotton]} with flags
 * {@code AllowDestroyedItem;IsNotWorn}, output {@code Base.RippedSheets}, {@code OnCreate = RecipeCodeOnCreate.ripClothing})
 * and its sibling {@code RipSheets} (input {@code tags[base:sheet]}, ten {@code Base.RippedSheets}). The inventory
 * context menu starts such a recipe with {@code ISInventoryPaneContextMenu.OnNewCraft(item, recipe, playerNum, all,
 * eatPercentage)}: a {@code HandcraftLogic} is built, {@code setRecipeFromContextClick(recipe, item)} fixes the input, the
 * items are pulled into the main inventory when they sit in a bag, and {@code ISEntityUI.HandcraftStart} queues an
 * {@code ISHandcraftAction}. This class calls that exact Lua function after the same {@code canPerformCurrentRecipe()} test.
 *
 * <p>How many rags come out is the game's own {@code RecipeCodeOnCreate.ripClothing} (covered body parts, holes, patches,
 * the Tailoring level, and how dirty or bloody the garment is - a dirty one yields {@code RippedSheetsDirty}, which a
 * bandage will not use), so the reply only reports the facts that decide it.
 */
public final class RipClothingAction {
    static final String RECIPE_CLOTHING = "RipClothing";
    static final String RECIPE_SHEETS = "RipSheets";
    private static final String RAGS = "Base.RippedSheets";
    private static final int SHEET_RAGS = 10;
    /** Body locations that are never stripped for rags: footwear, headwear, masks, gloves, bags and belts. */
    private static final Pattern NEVER_STRIP = Pattern.compile("shoe|boot|foot|hat|helmet|mask|glove|bag|back|belt|holster|neck|jewel|watch|bandage|wound|zed_|tail");

    private RipClothingAction() { }

    /** A carried item the game would let the player tear up, and why we like it. */
    public record Candidate(Inventories.Located located, String recipe, double score) { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        boolean allowEquipped = request.flag("allowEquipped", false);
        List<Candidate> candidates = candidates(player);
        Candidate chosen;
        if (request.has("itemId")) {
            int itemId = (int) request.requireNumber("itemId");
            Inventories.Located located = Inventories.find(player, itemId);
            if (located == null) {
                throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
            }
            chosen = describe(player, located, true);
            if (chosen == null) {
                Candidate worn = describeWorn(player, located, true);
                if (worn != null && allowEquipped) {
                    return takeOffFirst(player, worn);
                }
                throw new ApiException(409, "not_rippable", located.item().getName()
                        + " cannot be torn into rags (needs to be a cotton garment or a sheet, and not worn)",
                        Json.obj("itemId", itemId, "worn", isWorn(located.item()),
                                "wornButRippable", worn != null,
                                "hint", worn != null
                                        ? "it is worn: pass allowEquipped=true (or call unequip_item first), the bridge takes it off and the next call tears it"
                                        : "not a cotton garment or sheet"));
            }
        } else if (candidates.isEmpty()) {
            List<Candidate> wornCandidates = allowEquipped ? wornCandidates(player) : List.of();
            if (!wornCandidates.isEmpty()) {
                return takeOffFirst(player, wornCandidates.get(0));
            }
            throw new ApiException(409, "no_rippable_cloth", "nothing carried can be torn into rags",
                    Json.obj("note", "only a cotton garment or a sheet that is carried and NOT worn can be ripped; "
                            + "pass allowEquipped=true to let the bridge take a worn garment off first, or pick one from a wardrobe / corpse",
                            "wornRippable", wornCandidates(player).size()));
        } else {
            chosen = candidates.get(0);
        }
        InventoryItem item = chosen.located().item();
        CraftRecipe recipe = recipe(chosen.recipe());
        ArrayList<ItemContainer> containers = containers(player);
        HandcraftLogic logic = new HandcraftLogic(player, null, null);
        logic.setContainers(containers);
        logic.setRecipeFromContextClick(recipe, item);
        if (!logic.canPerformCurrentRecipe()) {
            throw new ApiException(409, "cannot_rip", "the game says " + item.getName() + " cannot be torn right now",
                    Json.obj("itemId", item.getID(), "recipe", chosen.recipe(), "worn", isWorn(item)));
        }

        int queuedBefore = handcraftActionsQueued(player);
        Lua.call("ISInventoryPaneContextMenu", "OnNewCraft", item, recipe, player.getIndex(), Boolean.FALSE, null);
        boolean accepted = handcraftActionsQueued(player) > queuedBefore;

        Map<String, Object> reply = Json.obj(
                "accepted", accepted,
                "itemId", item.getID(),
                "itemName", item.getName(),
                "step", "rip",
                "recipe", chosen.recipe(),
                "expectedOutput", expected(chosen.recipe(), item),
                "queued", TimedActions.describeQueue(player));
        if (!accepted) {
            reply.put("note", "the game's craft entry did not queue the action");
        }
        return reply;
    }

    /** Every carried garment or sheet the game would let the player tear, best first. Main thread. */
    public static List<Candidate> candidates(IsoPlayer player) {
        List<Candidate> found = new ArrayList<>();
        for (Inventories.Located located : Inventories.allItems(player)) {
            Candidate candidate = describe(player, located, false);
            if (candidate != null) {
                found.add(candidate);
            }
        }
        found.sort(Comparator.comparingDouble(Candidate::score).reversed());
        return found;
    }

    /** The recipe name for an item, or null when it is not rippable (worn items never are: the recipe says IsNotWorn). */
    public static String recipeNameFor(InventoryItem item) {
        if (isWorn(item)) {
            return null;
        }
        if (item.hasTag(ItemTag.SHEET)) {
            return RECIPE_SHEETS;
        }
        if (item.IsClothing() && item.hasTag(ItemTag.RIP_CLOTHING_COTTON)) {
            return RECIPE_CLOTHING;
        }
        return null;
    }

    private static Candidate describe(IsoPlayer player, Inventories.Located located, boolean explicit) {
        InventoryItem item = located.item();
        String recipe = recipeNameFor(item);
        if (recipe == null) {
            return null;
        }
        if (!explicit && item.isFavorite()) {
            return null;
        }
        double score = 0;
        if (RECIPE_SHEETS.equals(recipe)) {
            score += 100;
        } else if (item instanceof Clothing clothing) {
            // the garments least worth keeping first: a spare for a slot that is already filled, then the ones that
            // give the most rags (more covered body parts)
            if (item.getBodyLocation() != null && player.getWornItem(item.getBodyLocation()) != null) {
                score += 20;
            }
            score += clothing.getNbrOfCoveredParts();
            score -= clothing.getDirtiness() / 50.0;
        }
        return new Candidate(located, recipe, score);
    }

    /**
     * A worn garment the game would let the player tear once it is off (cotton tag, not shoes / bags / hats), least
     * valuable first. The recipe says {@code IsNotWorn}, so the take-off ({@code ISUnequipAction}) comes first.
     */
    public static List<Candidate> wornCandidates(IsoPlayer player) {
        List<Candidate> found = new ArrayList<>();
        for (Inventories.Located located : Inventories.allItems(player)) {
            Candidate candidate = describeWorn(player, located, false);
            if (candidate != null) {
                found.add(candidate);
            }
        }
        found.sort(Comparator.comparingDouble(Candidate::score).reversed());
        return found;
    }

    /** The recipe a worn garment would be torn with once it is off, or null (shoes, bags, hats, non-cotton, favourites). */
    public static String wornRecipeFor(InventoryItem item) {
        if (!isWorn(item) || !item.IsClothing() || !item.hasTag(ItemTag.RIP_CLOTHING_COTTON)) {
            return null;
        }
        ItemBodyLocation location = item.getBodyLocation();
        String name = location == null ? "" : location.toString().toLowerCase(Locale.ROOT);
        if (NEVER_STRIP.matcher(name).find()) {
            return null;
        }
        return RECIPE_CLOTHING;
    }

    private static Candidate describeWorn(IsoPlayer player, Inventories.Located located, boolean explicit) {
        InventoryItem item = located.item();
        String recipe = wornRecipeFor(item);
        if (recipe == null || (!explicit && item.isFavorite()) || !(item instanceof Clothing clothing)) {
            return null;
        }
        ItemBodyLocation location = item.getBodyLocation();
        String name = location == null ? "" : location.toString().toLowerCase(Locale.ROOT);
        double score = 0;
        // underwear and socks first, then shirts, trousers and skirts last; a coat or sweater is never worth the cold
        if (name.contains("sock") || name.contains("underwear")) {
            score += 60;
        } else if (name.contains("tank") || name.contains("tshirt") || name.contains("t_shirt")) {
            score += 50;
        } else if (name.contains("shirt")) {
            score += 40;
        } else if (name.contains("pants") || name.contains("skirt") || name.contains("dress") || name.contains("trouser")) {
            score += 25;
        } else {
            score += 10;
        }
        // every rag RecipeCodeOnCreate.ripClothing makes is dirty with the odds min(dirtiness + blood, 100) %, and a dirty rag
        // is no dressing: what counts is how many clean ones the garment is expected to give
        double dirtyShare = Math.min(100.0, clothing.getDirtiness() + clothing.getBloodlevel()) / 100.0;
        score += clothing.getNbrOfCoveredParts() * (1.0 - dirtyShare) * 2.0 - dirtyShare * 20.0;        return new Candidate(located, recipe, score);
    }

    /** The garment is on the body: queue the game's own take-off; the next rip_clothing call tears it (the recipe needs it off). */
    private static Map<String, Object> takeOffFirst(IsoPlayer player, Candidate worn) {
        InventoryItem item = worn.located().item();
        Map<String, Object> reply = UnequipItemAction.queue(player, item);
        reply.put("step", "unequip");
        reply.put("ripAfterUnequip", true);
        reply.put("itemName", item.getName());
        reply.put("recipe", worn.recipe());
        reply.put("note", "the garment was worn: the take-off is queued; call rip_clothing again when the queue is idle");
        return reply;
    }

    private static Map<String, Object> expected(String recipe, InventoryItem item) {
        if (RECIPE_SHEETS.equals(recipe)) {
            return Json.obj("fullType", RAGS, "count", SHEET_RAGS);
        }
        Map<String, Object> expected = Json.obj("fullType", RAGS, "count", null,
                "note", "the count and the dirty share are decided by RecipeCodeOnCreate.ripClothing");
        if (item instanceof Clothing clothing) {
            expected.put("coveredParts", clothing.getNbrOfCoveredParts());
            expected.put("holes", clothing.getHolesNumber());
            expected.put("patches", clothing.getPatchesNumber());
            expected.put("dirtiness", Math.round(clothing.getDirtiness() * 10.0) / 10.0);
        }
        return expected;
    }

    private static boolean isWorn(InventoryItem item) {
        return item.isEquipped() || item.isWorn();
    }

    private static CraftRecipe recipe(String name) {
        ScriptManager scripts = ScriptManager.instance;
        CraftRecipe recipe = scripts.getCraftRecipe("Base." + name);
        if (recipe == null) {
            recipe = scripts.getCraftRecipe(name);
        }
        if (recipe == null) {
            throw new ApiException(500, "recipe_missing", "craft recipe " + name + " is not defined in this build");
        }
        return recipe;
    }

    /** What the inventory context menu hands to HandcraftLogic: every container the player may craft from. */
    @SuppressWarnings("unchecked")
    private static ArrayList<ItemContainer> containers(IsoPlayer player) {
        Object value = Lua.call("ISInventoryPaneContextMenu", "getContainers", player);
        return (ArrayList<ItemContainer>) value;
    }

    private static int handcraftActionsQueued(IsoPlayer player) {
        int count = 0;
        for (Map<String, Object> entry : TimedActions.describeQueue(player)) {
            if ("ISHandcraftAction".equals(entry.get("type"))) {
                count++;
            }
        }
        return count;
    }
}
