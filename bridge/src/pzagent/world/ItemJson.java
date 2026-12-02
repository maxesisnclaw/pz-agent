package pzagent.world;

import pzagent.action.RipClothingAction;
import pzagent.json.Json;
import zombie.entity.components.fluids.FluidContainer;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.DrainableComboItem;
import zombie.inventory.types.Food;
import zombie.inventory.types.HandWeapon;
import zombie.inventory.types.InventoryContainer;
import zombie.inventory.types.Literature;
import zombie.scripting.objects.ItemBodyLocation;

import java.util.LinkedHashMap;
import java.util.Map;

/** Serialises an inventory item with the properties an agent needs to decide what to do with it. */
public final class ItemJson {
    private ItemJson() { }

    public static Map<String, Object> of(InventoryItem item, String containerKey) {
        Map<String, Object> json = Json.obj(
                "id", item.getID(),
                "fullType", item.getFullType(),
                "name", item.getName(),
                "category", item.getCategory(),
                "weight", Round.two(item.getActualWeight()),
                "container", containerKey,
                "equipped", item.isEquipped(),
                "favorite", item.isFavorite());
        putIfPresent(json, "food", food(item));
        putIfPresent(json, "fluid", fluid(item));
        putIfPresent(json, "drainable", drainable(item));
        putIfPresent(json, "medical", medical(item));
        putIfPresent(json, "book", book(item));
        putIfPresent(json, "bag", bag(item));
        putIfPresent(json, "weapon", weapon(item));
        putIfPresent(json, "clothing", clothing(item));
        String rip = RipClothingAction.recipeNameFor(item);
        if (rip != null) {
            json.put("rippable", rip);
        }
        String ripWorn = RipClothingAction.wornRecipeFor(item);
        if (ripWorn != null) {
            // on the body right now: rip_clothing{allowEquipped:true} takes it off first (0.5.3)
            json.put("rippableWorn", ripWorn);
        }
        return json;
    }

    private static void putIfPresent(Map<String, Object> json, String key, Map<String, Object> value) {
        if (value != null) {
            json.put(key, value);
        }
    }

    private static Map<String, Object> food(InventoryItem item) {
        if (!(item instanceof Food food)) {
            return null;
        }
        return Json.obj(
                "hungerChange", Round.two(food.getHungerChange()),
                "thirstChange", Round.two(food.getThirstChange()),
                "calories", Round.two(food.getCalories()),
                "cooked", food.isCooked(),
                "burnt", food.isBurnt(),
                "rotten", food.isRotten(),
                "dangerousUncooked", food.isbDangerousUncooked(),
                "poison", food.isPoison(),
                "tainted", food.isTainted(),
                "frozen", food.isFrozen(),
                "sealed", food.isSealed(),
                "ageDays", Round.two(food.getAge()));
    }

    private static Map<String, Object> fluid(InventoryItem item) {
        FluidContainer fluid = item.getFluidContainer();
        if (fluid == null) {
            return null;
        }
        Map<String, Object> json = new LinkedHashMap<>();
        json.put("amount", Round.two(fluid.getAmount()));
        json.put("capacity", Round.two(fluid.getCapacity()));
        json.put("primary", fluid.getPrimaryFluid() == null ? null : fluid.getPrimaryFluid().getFluidTypeString());
        json.put("waterSource", fluid.isWaterSource());
        json.put("cleanWater", fluid.isFilledWithCleanWater());
        json.put("tainted", fluid.isTainted());
        json.put("poisonous", fluid.isPoisonous());
        return json;
    }

    private static Map<String, Object> drainable(InventoryItem item) {
        if (!(item instanceof DrainableComboItem drainable)) {
            return null;
        }
        return Json.obj("usesLeft", Round.two(drainable.getCurrentUsesFloat()));
    }

    private static Map<String, Object> medical(InventoryItem item) {
        if (!item.isCanBandage()) {
            return null;
        }
        return Json.obj("canBandage", true, "bandagePower", Round.two(item.getBandagePower()),
                "alcoholic", item.isAlcoholic());
    }

    private static Map<String, Object> book(InventoryItem item) {
        if (!(item instanceof Literature literature)) {
            return null;
        }
        return Json.obj(
                "pages", literature.getNumberOfPages(),
                "pagesRead", literature.getAlreadyReadPages(),
                "alreadyRead", literature.alreadyRead,
                "skill", literature.getSkillTrained(),
                "skillLevel", literature.getLvlSkillTrained());
    }

    private static Map<String, Object> weapon(InventoryItem item) {
        if (!(item instanceof HandWeapon weapon)) {
            return null;
        }
        return Json.obj(
                "maxDamage", Round.two(weapon.getMaxDamage()),
                "minDamage", Round.two(weapon.getMinDamage()),
                "maxRange", Round.two(weapon.getMaxRange()),
                "condition", weapon.getCondition(),
                "conditionMax", weapon.getConditionMax(),
                "twoHanded", weapon.isTwoHandWeapon(),
                "ranged", weapon.isRanged());
    }

    private static Map<String, Object> bag(InventoryItem item) {
        if (!(item instanceof InventoryContainer bag)) {
            return null;
        }
        return Json.obj("capacity", bag.getCapacity(), "weightReduction", bag.getWeightReduction(),
                "canBeEquipped", bag.canBeEquipped() == null ? null : bag.canBeEquipped().toString(),
                "key", Inventories.bagKey(bag));
    }

    /**
     * A piece of clothing with the body slot it is worn in ({@code ISWearClothing} wears clothing by
     * {@code getBodyLocation()}), so a caller can tell a coat from a pair of shoes before queueing {@code wear_item}.
     */
    private static Map<String, Object> clothing(InventoryItem item) {
        if (!item.IsClothing()) {
            return null;
        }
        ItemBodyLocation location = item.getBodyLocation();
        Map<String, Object> json = Json.obj("bodyLocation", location == null ? null : location.toString());
        if (item instanceof zombie.inventory.types.Clothing clothing) {
            // a dirty or bloody garment tears into dirty rags, which a bandage will not take
            json.put("dirtiness", Round.two(clothing.getDirtiness()));
            json.put("bloodLevel", Round.two(clothing.getBloodlevel()));
            // 0..100: a wet garment can be wrung out (generic interact) and chills the body until it dries
            json.put("wetness", Round.two(clothing.getWetness()));
            // 0.7.4: wear and holes. Shoes at condition 0 are bare feet to the engine (`IsoPlayer.updateFootInjuries`), so a
            // worn-through pair read off the inventory is the same as no shoes at all on broken glass.
            json.put("condition", clothing.getCondition());
            json.put("conditionMax", clothing.getConditionMax());
            json.put("holes", clothing.getHolesNumber());
        }
        return json;
    }
}
